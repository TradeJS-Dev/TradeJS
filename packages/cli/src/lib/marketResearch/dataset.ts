import {
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { readMarketCandleBatches } from '@tradejs/infra/timescale/candles';
import { sha256File, sha256Json, sha256Text } from '../coreResearch/io';
import { queryMarketFiles } from './chdb';
import { BTC, coverageSql, DAY, featureSql, M15 } from './features';

type Instrument = { symbol: string; listedAt: number };
type Count = {
  symbol: string;
  rows: number;
  usable: number;
  first: number;
  last: number;
};
type Part = {
  start: number;
  end: number;
  sha256: string;
  bytes: number;
  coverage: Count[];
};
export type MarketDataset = {
  schema: 'tradejs-market-m15/v1';
  source: string;
  observedAt: number;
  instruments: Instrument[];
  start: number;
  end: number;
  parts: Part[];
  featureHash: string;
  filledFrom?: string;
  addedRows?: number;
};
const hashRe = /^[0-9a-f]{64}$/;
export function monthWindows(start: number, end: number) {
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start <= 0 ||
    start % DAY ||
    end % DAY ||
    end <= start ||
    end > Date.now()
  )
    throw new Error('Expected completed UTC days [start,end)');
  const months = [];
  for (let t = start; t < end; ) {
    const d = new Date(t);
    const next = Math.min(
      end,
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
    );
    months.push({ start: t, end: next });
    t = next;
  }
  return months;
}

function universe(input: Instrument[]) {
  const symbols = new Set<string>();
  const result = input.map(({ symbol, listedAt }) => {
    if (
      !/^[A-Z0-9]+USDT$/.test(symbol) ||
      symbols.has(symbol) ||
      !Number.isSafeInteger(listedAt) ||
      listedAt <= 0
    )
      throw new Error('Invalid or duplicate Bybit instrument: ' + symbol);
    symbols.add(symbol);
    return { symbol, listedAt };
  });
  if (!symbols.has(BTC)) throw new Error('BTCUSDT benchmark is missing');
  return result.sort((a, b) => (a.symbol < b.symbol ? -1 : 1));
}

function parseCount(row: unknown): Count {
  if (
    !row ||
    typeof row !== 'object' ||
    !('symbol' in row) ||
    typeof row.symbol !== 'string' ||
    !('rows' in row) ||
    typeof row.rows !== 'number' ||
    !('usable' in row) ||
    typeof row.usable !== 'number' ||
    !('first' in row) ||
    typeof row.first !== 'number' ||
    !('last' in row) ||
    typeof row.last !== 'number' ||
    ![row.rows, row.usable, row.first, row.last].every(Number.isSafeInteger) ||
    row.rows < 1 ||
    row.usable < 0 ||
    row.usable > row.rows
  )
    throw new Error('Invalid Parquet coverage');
  return {
    symbol: row.symbol,
    rows: row.rows,
    usable: row.usable,
    first: row.first,
    last: row.last,
  };
}

export const fileFor = (root: string, sha: string) =>
  join(root, 'parts', sha + '.parquet');

export async function latestSnapshotId(root: string) {
  try {
    return (await readFile(join(root, 'latest'), 'utf8')).trim();
  } catch (e) {
    if (e && typeof e === 'object' && 'code' in e && e.code === 'ENOENT')
      return undefined;
    throw e;
  }
}
export async function publishOnce(source: string, destination: string) {
  try {
    await link(source, destination);
  } catch (e) {
    if (
      !(e && typeof e === 'object' && 'code' in e && e.code === 'EEXIST') ||
      (await sha256File(source)) !== (await sha256File(destination))
    )
      throw e;
  }
}
export async function loadDataset(root: string, requested?: string) {
  const id = requested ?? (await readFile(join(root, 'latest'), 'utf8')).trim();
  if (!hashRe.test(id)) throw new Error('Invalid snapshot ID');
  const raw = await readFile(join(root, 'snapshots', id + '.json'), 'utf8');
  if (sha256Text(raw) !== id) throw new Error('Snapshot checksum mismatch');
  const dataset: MarketDataset = JSON.parse(raw);
  if (
    dataset.schema !== 'tradejs-market-m15/v1' ||
    !Array.isArray(dataset.parts) ||
    !Array.isArray(dataset.instruments)
  )
    throw new Error('Unknown market snapshot');
  universe(dataset.instruments);
  const months = monthWindows(dataset.start, dataset.end);
  if (dataset.parts.length !== months.length)
    throw new Error('Incomplete snapshot');
  for (const [i, p] of dataset.parts.entries()) {
    if (
      !hashRe.test(p.sha256) ||
      p.start !== months[i].start ||
      p.end !== months[i].end ||
      !p.coverage.length
    )
      throw new Error('Invalid monthly partition');
    p.coverage.forEach(parseCount);
    if ((await sha256File(fileFor(root, p.sha256))) !== p.sha256)
      throw new Error('Parquet checksum mismatch: ' + p.sha256);
  }
  return { id, dataset };
}

export function coverage(dataset: MarketDataset) {
  const symbols = new Map(
    dataset.instruments.map((i) => [
      i.symbol,
      { ...i, rows: 0, usable: 0, first: Infinity, last: 0 },
    ]),
  );
  for (const part of dataset.parts)
    for (const r of part.coverage) {
      const item = symbols.get(r.symbol);
      if (!item) throw new Error('Unexpected parquet symbol');
      item.rows += r.rows;
      item.usable += r.usable;
      item.first = Math.min(item.first, r.first);
      item.last = Math.max(item.last, r.last);
    }
  return [...symbols.values()].map((item) => {
    const expected = Math.max(
      0,
      (dataset.end -
        Math.max(dataset.start, Math.ceil(item.listedAt / M15) * M15)) /
        M15,
    );
    return {
      ...item,
      first: item.first === Infinity ? null : item.first,
      last: item.last || null,
      expected,
      missing: expected - item.rows,
      status: !expected
        ? 'listed-later'
        : !item.rows
          ? 'missing'
          : !item.usable
            ? 'no-warmup'
            : item.rows < expected
              ? 'partial'
              : item.listedAt > dataset.start
                ? 'since-listing'
                : 'full',
    };
  });
}

export function describe(dataset: MarketDataset) {
  const counts = coverage(dataset);
  const byStatus: Record<string, number> = {};
  for (const { status } of counts)
    byStatus[status] = (byStatus[status] ?? 0) + 1;
  return {
    start: new Date(dataset.start).toISOString(),
    endExclusive: new Date(dataset.end).toISOString(),
    observedAt: new Date(dataset.observedAt).toISOString(),
    contracts: counts.length,
    withBars: counts.filter((c) => c.rows).length,
    byStatus,
    rows: counts.reduce((n, c) => n + c.rows, 0),
    ready: counts.reduce((n, c) => n + c.usable, 0),
    bytes: dataset.parts.reduce((n, p) => n + p.bytes, 0),
    months: dataset.parts.length,
  };
}

// Parts may be shared between snapshots. Count each stored file just once.
export async function storageUsage(root: string) {
  const available = await statfs(root);
  const dir = join(root, 'parts');
  let storedParquetBytes = 0;
  for (const name of await readdir(dir)) {
    if (/^[0-9a-f]{64}\.parquet$/.test(name))
      storedParquetBytes += (await stat(join(dir, name))).size;
  }
  return { storedParquetBytes, freeBytes: available.bavail * available.bsize };
}

type Load = typeof readMarketCandleBatches;
export async function materialize(
  dir: string,
  instruments: Instrument[],
  start: number,
  end: number,
  load: Load,
  base?: Part,
): Promise<Part> {
  const available = await statfs(dir);
  if (available.bavail * available.bsize < 2 * 1024 ** 3)
    throw new Error(
      'Insufficient free space for the next month (2 GiB reserve)',
    );
  const listing = new Map(instruments.map((i) => [i.symbol, i.listedAt]));
  const last = new Map<string, number>(),
    counts = new Map<string, number>(
      base?.coverage.map((c) => [c.symbol, c.rows]),
    );
  const csv = await open(join(dir, 'input.csv'), 'wx');
  try {
    for await (const batch of load(
      'bybit',
      [...listing.keys()],
      15,
      start - DAY,
      end,
    )) {
      const lines: string[] = [];
      for (const r of batch) {
        const {
          symbol,
          timestamp: t,
          open: o,
          high: h,
          low: l,
          close: c,
          volume: v,
          turnover: q,
        } = r;
        const listedAt = listing.get(symbol);
        if (
          listedAt === undefined ||
          !Number.isSafeInteger(t) ||
          t % M15 ||
          t < start - DAY ||
          t >= end ||
          t <= (last.get(symbol) ?? 0)
        )
          throw new Error('Invalid candle key ' + symbol + ' ' + t);
        if (t < listedAt) continue;
        if (
          ![o, h, l, c].every((x) => Number.isFinite(x) && x > 0) ||
          l > Math.min(o, c) ||
          h < Math.max(o, c) ||
          [v, q].some((x) => x != null && (!Number.isFinite(x) || x < 0))
        )
          throw new Error('Invalid OHLCV ' + symbol + ' ' + t);
        last.set(symbol, t);
        if (t >= start) counts.set(symbol, (counts.get(symbol) ?? 0) + 1);
        lines.push(
          [symbol, t, o, h, l, c, v ?? '\\N', q ?? '\\N'].join(',') + '\n',
        );
      }
      await csv.writeFile(lines.join(''));
    }
  } finally {
    await csv.close();
  }
  if (!counts.size)
    throw new Error(
      'No cached Bybit M15 candles for ' + new Date(start).toISOString(),
    );
  const stats = queryMarketFiles(dir, [
    featureSql(start, !!base),
    coverageSql,
  ]).map(parseCount);
  for (const r of stats) {
    if (r.rows !== counts.get(r.symbol) || r.first < start || r.last >= end)
      throw new Error('Parquet coverage mismatch for ' + r.symbol);
    counts.delete(r.symbol);
  }
  if (counts.size) throw new Error('Missing instruments in Parquet');
  const file = join(dir, 'features.parquet');
  const sha256 = await sha256File(file);
  return {
    start,
    end,
    sha256,
    bytes: (await stat(file)).size,
    coverage: stats,
  };
}

export async function syncMarket(
  root: string,
  snapshot: BybitMarketSnapshot,
  start: number,
  end: number,
  options: {
    rebuild?: boolean;
    load?: Load;
    progress?: (month: string, reused: boolean) => void;
  } = {},
) {
  const months = monthWindows(start, end);
  const instruments = universe(snapshot.instruments);
  const featureHash = sha256Text(featureSql(0));
  await mkdir(join(root, 'parts'), { recursive: true });
  await mkdir(join(root, 'snapshots'), { recursive: true });
  const prior = await latestSnapshotId(root);
  const old =
    !options.rebuild && prior !== undefined
      ? (await loadDataset(root, prior)).dataset
      : undefined;
  const parts: Part[] = [];
  const pending: string[] = [];
  let reused = 0;
  const stage = await mkdtemp(join(root, '.sync-'));
  try {
    for (const month of months) {
      const active = (items: Instrument[]) =>
        items.filter((i) => i.listedAt < month.end);
      const saved =
        old?.featureHash === featureHash &&
        sha256Json(active(old.instruments)) === sha256Json(active(instruments))
          ? old.parts.find(
              (p) => p.start === month.start && p.end === month.end,
            )
          : undefined;
      options.progress?.(
        new Date(month.start).toISOString().slice(0, 7),
        !!saved,
      );
      if (saved) {
        parts.push(saved);
        reused++;
        continue;
      }
      const tmp = await mkdtemp(join(stage, 'month-'));
      try {
        const part = await materialize(
          tmp,
          active(instruments),
          month.start,
          month.end,
          options.load ?? readMarketCandleBatches,
        );
        await rename(join(tmp, 'features.parquet'), join(stage, part.sha256));
        pending.push(part.sha256);
        parts.push(part);
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    }
    const dataset: MarketDataset =
      old &&
      reused === months.length &&
      start === old.start &&
      end === old.end &&
      sha256Json(instruments) === sha256Json(old.instruments)
        ? old
        : {
            schema: 'tradejs-market-m15/v1',
            source: snapshot.source,
            observedAt: snapshot.observedAt,
            instruments,
            start,
            end,
            parts,
            featureHash,
          };
    return await publishSnapshot(root, stage, dataset, pending, reused);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function publishSnapshot(
  root: string,
  stage: string,
  dataset: MarketDataset,
  pending: string[],
  reused: number,
) {
  const text = JSON.stringify(dataset) + '\n',
    id = sha256Text(text);
  for (const sha of pending)
    await publishOnce(join(stage, sha), fileFor(root, sha));
  await writeFile(join(stage, 'snapshot'), text);
  await publishOnce(
    join(stage, 'snapshot'),
    join(root, 'snapshots', id + '.json'),
  );
  await writeFile(join(stage, 'latest'), id + '\n');
  await rename(join(stage, 'latest'), join(root, 'latest'));
  return { id, reused, ...describe(dataset) };
}
