import { connectors } from '@tradejs/connectors';
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { M15 } from './features';
import type { MarketDataset } from './dataset';
import { queryMarketFiles } from './chdb';

type Span = { symbol: string; from: number; until: number };
export function missingIntervals(root: string, dataset: MarketDataset) {
  const gaps: Span[] = [];
  for (const p of dataset.parts) {
    const coverage = new Map(p.coverage.map((c) => [c.symbol, c]));
    let internal = false;
    for (const { symbol, listedAt } of dataset.instruments) {
      const from = Math.max(p.start, Math.ceil(listedAt / M15) * M15);
      const c = coverage.get(symbol);
      const until = c?.first ?? p.end;
      if (from < until) gaps.push({ symbol, from, until });
      if (!c) continue;
      if (c.last + M15 < p.end)
        gaps.push({ symbol, from: c.last + M15, until: p.end });
      if (c.last - c.first !== (c.rows - 1) * M15) internal = true;
    }
    if (!internal) continue;
    const rows = queryMarketFiles(join(root, 'parts'), [
      `SELECT symbol,prev+${M15} AS lo,openTime AS hi FROM
       (SELECT symbol,openTime,lag(openTime) OVER (PARTITION BY symbol ORDER BY openTime) AS prev
       FROM file('${p.sha256}.parquet',Parquet))
       WHERE prev>0 AND openTime>prev+${M15}`,
    ]);
    for (const row of rows) {
      if (
        !row ||
        typeof row !== 'object' ||
        !('symbol' in row) ||
        typeof row.symbol !== 'string' ||
        !coverage.has(row.symbol) ||
        !('lo' in row) ||
        typeof row.lo !== 'number' ||
        !('hi' in row) ||
        typeof row.hi !== 'number'
      )
        throw new Error('Invalid internal gap');
      gaps.push({ symbol: row.symbol, from: row.lo, until: row.hi });
    }
  }
  return gaps;
}

export function paginate(gaps: Span[], boundary?: number) {
  const spans: Span[] = [];
  for (const g of [...gaps].sort(
    (a, b) => a.symbol.localeCompare(b.symbol) || a.from - b.from,
  )) {
    const last = spans.at(-1);
    if (last?.symbol === g.symbol && last.until === g.from)
      last.until = g.until;
    else spans.push({ ...g });
  }
  const pages: Span[] = [];
  for (const { symbol, from, until } of spans) {
    for (let t = from; t < until; ) {
      // Keep requests ending at the historical cache boundary reusable when the window grows.
      const end = Math.min(
        t + 1000 * M15,
        until,
        boundary !== undefined && t < boundary ? boundary : until,
      );
      pages.push({ symbol, from: t, until: end });
      t = end;
    }
  }
  return pages;
}

export type Page = Span & { file: string; rows: number };
export function validatePage(span: Span, rows: unknown): number[][] {
  if (!Array.isArray(rows)) throw new Error('Invalid Bybit page');
  let last = span.from - M15;
  return rows.map((r: unknown) => {
    if (!Array.isArray(r) || r.length !== 7 || !r.every(Number.isFinite))
      throw new Error('Invalid Bybit row');
    const [t, o, h, l, c, v, q]: number[] = r;
    if (
      !Number.isSafeInteger(t) ||
      t % M15 ||
      t <= last ||
      t >= span.until ||
      l <= 0 ||
      l > Math.min(o, c) ||
      h < Math.max(o, c) ||
      v < 0 ||
      q < 0
    )
      throw new Error('Invalid Bybit OHLCV or timestamp');
    last = t;
    return [t, o, h, l, c, v, q];
  });
}

export async function downloadMissing(
  dir: string,
  spans: Span[],
  progress: (text: string) => void,
  boundary?: number,
) {
  let failed = false;
  const client = await connectors.ByBit(
    { userName: 'root' },
    {
      resolveTradingAccount: async () => null,
      createCachedKline: ({ request }) => request,
      logger: {
        log(level) {
          if (level === 'error') failed = true;
        },
        error() {
          failed = true;
        },
        info() {},
        warn() {},
      },
    },
  );
  const pages = paginate(spans, boundary);
  await mkdir(dir, { recursive: true });
  const downloaded: Page[] = [];
  let count = 0;
  for (const [i, p] of pages.entries()) {
    const file = join(dir, [p.symbol, p.from, p.until].join('-') + '.json');
    const raw = await readFile(file, 'utf8').catch(
      (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return undefined;
      },
    );
    let rows: number[][] = [];
    if (raw !== undefined) rows = validatePage(p, JSON.parse(raw));
    else {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt) await delay(500 * attempt);
        failed = false;
        const data = await client.kline({
          symbol: p.symbol,
          interval: '15',
          start: p.from,
          end: p.until - 1,
          silent: true,
        });
        rows = validatePage(
          p,
          data.map((r) => [
            r.timestamp,
            r.open,
            r.high,
            r.low,
            r.close,
            r.volume,
            r.turnover,
          ]),
        );
        if (!failed) break;
      }
      if (failed)
        throw new Error(
          'Bybit download failed for ' +
            p.symbol +
            ' ' +
            p.from +
            '; retry to resume',
        );
      await writeFile(file + '.tmp', JSON.stringify(rows));
      await rename(file + '.tmp', file);
    }
    count += rows.length;
    downloaded.push({ ...p, file, rows: rows.length });
    if (i % 50 === 0 || i === pages.length - 1)
      progress(`${i + 1}/${pages.length} ${p.symbol} ${count} bars`);
  }
  return downloaded;
}
