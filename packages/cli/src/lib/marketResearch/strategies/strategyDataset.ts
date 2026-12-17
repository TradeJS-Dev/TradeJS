import assert from 'node:assert/strict';
import {
  appendFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statfsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { readMarketCandleBatches } from '@tradejs/infra/timescale/candles';
import { coverage, loadDataset, fileFor } from '../dataset';
import { M15 } from '../features';
import { queryMarketFiles } from '../chdb';
import { sha256File, sha256Json } from '../../coreResearch/io';

// Match openPortfolioSnapshot's ten Float64 fields. Unknown taker volumes stay missing.
type Bounds = { first: number; n: number };
const width = 80;
function put(buffer: Buffer, k: number, fields: number[]) {
  for (let j = 0; j < 10; j++)
    buffer.writeDoubleLE(fields[j] ?? NaN, k * width + j * 8);
}
export function hourly(input: Buffer, first: number) {
  const skip = (4 - ((first / M15) % 4)) % 4;
  const n = Math.floor((input.length / width - skip) / 4);
  assert.ok(n > 0 && (first + (input.length / width) * M15) % (4 * M15) === 0);
  const result = Buffer.allocUnsafe(n * width);
  for (let i = 0; i < n; i++) {
    const read = (k: number, j: number) =>
      input.readDoubleLE((skip + i * 4 + k) * width + j * 8);
    const vals = (j: number) => [0, 1, 2, 3].map((k) => read(k, j));
    const sum = (j: number) => vals(j).reduce((a, b) => a + b, 0);
    put(result, i, [
      read(0, 0),
      Math.max(...vals(1)),
      Math.min(...vals(2)),
      read(3, 3),
      sum(4),
      sum(5),
    ]);
  }
  return { first: first + skip * M15, n, result };
}
export function checkMarket(
  universe: BybitMarketSnapshot,
  instruments: { symbol: string; listedAt: number }[],
) {
  const expected = new Map(instruments.map((i) => [i.symbol, i.listedAt]));
  assert.ok(
    universe.source === 'bybit:/v5/market/instruments-info' &&
      universe.status === 'Trading' &&
      universe.settleCoin === 'USDT' &&
      universe.contractType === 'LinearPerpetual' &&
      universe.category === 'linear',
  );
  assert.equal(universe.instruments.length, expected.size);
  for (const i of universe.instruments) {
    assert.match(i.symbol, /^[A-Z0-9]+USDT$/);
    assert.equal(
      expected.get(i.symbol),
      i.listedAt,
      i.symbol + ' membership changed',
    );
    expected.delete(i.symbol);
  }
}
export async function prepareStrategyDataset(
  root: string,
  dir: string,
  market: BybitMarketSnapshot,
  snapshot?: string,
  warmupBars = 30 * 96,
) {
  const { id, dataset } = await loadDataset(root, snapshot);
  const { start, end } = dataset;
  checkMarket(market, dataset.instruments);
  assert.ok(
    Number.isSafeInteger(warmupBars) &&
      warmupBars >= 96 &&
      warmupBars % 4 === 0,
  );
  const rows = coverage(dataset);
  const bars = rows.reduce((s, c) => s + c.rows, 0);
  const scratch = join(dir, 'tape.pending'),
    dest = join(dir, 'tape');
  const disk = statfsSync(dir);
  assert.ok(
    disk.bsize * disk.bavail > bars * 105 + 4 * 1024 ** 3,
    'Not enough space for replay',
  );
  mkdirSync(scratch);
  const folder = (m: number) => join(scratch, 'candles', String(m));
  for (const m of [15, 60]) mkdirSync(folder(m), { recursive: true });
  const file = (symbol: string, m = 15) => join(folder(m), symbol + '.bin');
  const index: Record<string, Bounds> = {},
    hours: Record<string, Bounds> = {},
    digests: Record<string, string> = {};
  const preload = new Map<string, Buffer>(),
    count = new Map<string, number>();
  const initial = rows.filter((c) => c.first === start).map((c) => c.symbol);
  for await (const batch of readMarketCandleBatches(
    'bybit',
    initial,
    15,
    start - warmupBars * M15,
    start,
  )) {
    for (const c of batch) {
      const k = count.get(c.symbol) ?? 0;
      if (
        k >= warmupBars ||
        c.timestamp !== start + (k - warmupBars) * M15 ||
        !(
          c.low > 0 &&
          c.low <= Math.min(c.open, c.close) &&
          c.high >= Math.max(c.open, c.close)
        )
      )
        continue;
      if (k === 0)
        preload.set(c.symbol, Buffer.allocUnsafe(warmupBars * width));
      put(preload.get(c.symbol)!, k, [
        c.open,
        c.high,
        c.low,
        c.close,
        c.volume ?? 0,
        c.turnover ?? 0,
      ]);
      count.set(c.symbol, k + 1);
    }
  }
  for (const [symbol, n] of count)
    if (n === warmupBars) {
      writeFileSync(file(symbol), preload.get(symbol)!);
      index[symbol] = { first: start - n * M15, n };
    }
  // Only the prefix is absent from the pinned Parquet snapshot. Keep this
  // exact input even if Timescale is refreshed after the study.
  const warmupSymbols = Object.keys(index).sort();
  const warmup = join(scratch, 'warmup.f64.gz');
  writeFileSync(
    warmup,
    gzipSync(Buffer.concat(warmupSymbols.map((s) => preload.get(s)!))),
  );
  preload.clear();
  const breadth = Buffer.alloc(((end - start) / M15) * 8);
  for (let i = 0; i < breadth.length; i += 8) breadth.writeDoubleLE(NaN, i);
  for (const part of dataset.parts) {
    const local = join(scratch, 'month.parquet'),
      raw = join(scratch, 'bars.bin');
    linkSync(fileFor(root, part.sha256), local);
    try {
      queryMarketFiles(scratch, [
        `INSERT INTO FUNCTION file('bars.bin',RowBinary)
 SELECT toFloat64(openTime), toFloat64(open),toFloat64(high),toFloat64(low),toFloat64(close),toFloat64(ifNull(volume,0)),toFloat64(ifNull(turnover,0)),toFloat64(ifNull(breadthPct,nan))
 FROM file('month.parquet',Parquet) ORDER BY symbol,openTime`,
      ]);
      const data = readFileSync(raw);
      let offset = 0;
      for (const c of [...part.coverage].sort((a, b) =>
        a.symbol < b.symbol ? -1 : 1,
      )) {
        const n = c.rows;
        const current = (index[c.symbol] ??= { first: c.first, n: 0 });
        const out = Buffer.allocUnsafe(n * width);
        for (let k = 0; k < n; k++, offset += 64) {
          const ts = data.readDoubleLE(offset);
          assert.equal(
            ts,
            current.first + current.n * M15,
            c.symbol + ' discontinuity',
          );
          assert.ok(ts >= part.start && ts < part.end);
          data.copy(out, k * width, offset + 8, offset + 56);
          for (let j = 6; j < 10; j++)
            out.writeDoubleLE(NaN, k * width + j * 8);
          if (c.symbol === 'BTCUSDT')
            breadth.writeDoubleLE(
              data.readDoubleLE(offset + 56),
              ((ts - start) / M15) * 8,
            );
          current.n++;
        }
        appendFileSync(file(c.symbol), out);
      }
      assert.equal(offset, data.length);
      unlinkSync(raw);
    } finally {
      unlinkSync(local);
    }
    console.error('tape', new Date(part.start).toISOString().slice(0, 7));
  }
  const activeFrom: Record<string, number> = {},
    skipped: Record<string, string> = {},
    unused: Record<string, string> = {};
  for (const c of rows) {
    const bounds = index[c.symbol];
    if (
      !bounds ||
      bounds.first + bounds.n * M15 !== end ||
      bounds.n < warmupBars + 4
    ) {
      skipped[c.symbol] = !bounds
        ? 'no candles'
        : bounds.first + bounds.n * M15 !== end
          ? 'missing end'
          : 'insufficient warmup';
      if (bounds) unused[c.symbol] = await sha256File(file(c.symbol));
      continue;
    }
    const h = hourly(readFileSync(file(c.symbol)), bounds.first);
    hours[c.symbol] = { first: h.first, n: h.n };
    writeFileSync(file(c.symbol, 60), h.result);
    activeFrom[c.symbol] = Math.max(start, h.first + warmupBars * M15);
    for (const m of [15, 60])
      digests[m + '/' + c.symbol] = await sha256File(file(c.symbol, m));
  }
  assert.ok(
    activeFrom.BTCUSDT === start && activeFrom.ETHUSDT === start,
    'Missing reference preload',
  );
  writeFileSync(join(folder(15), 'index.json'), JSON.stringify(index));
  writeFileSync(join(folder(60), 'index.json'), JSON.stringify(hours));
  writeFileSync(join(scratch, 'breadth.bin'), breadth);
  const symbols = Object.keys(activeFrom).sort();
  for (const name of [
    'candles/15/index.json',
    'candles/60/index.json',
    'breadth.bin',
  ])
    digests[name] = await sha256File(join(scratch, name));
  const result = {
    id,
    marketHash: sha256Json(market),
    symbolHash: sha256Json(symbols),
    bars,
    rows,
    skipped,
    window: { start, end, warmupBars, symbols, activeFrom },
    digests,
  };
  writeFileSync(join(scratch, 'dataset.json'), JSON.stringify(result));
  // Keep the execution dataset hash stable for --missedFrom.
  writeFileSync(
    join(scratch, 'cache.json'),
    JSON.stringify({
      study: basename(dir),
      snapshot: id,
      warmupSymbols,
      warmupSha256: await sha256File(warmup),
      unused,
    }),
  );
  renameSync(scratch, dest);
  return result;
}
export type StrategyDataset = Awaited<
  ReturnType<typeof prepareStrategyDataset>
>;
