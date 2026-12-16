/** @jest-environment node */
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { queryMarketFiles } from '../chdb';
import {
  coverage,
  loadDataset,
  syncMarket,
  monthWindows,
  fileFor,
  storageUsage,
} from '../dataset';
import { main } from '../../../scripts/marketResearch';
import { M15, DAY } from '../features';
import { parseRules, developmentEnd, defaults } from '../screen';
import { scanMarket } from '../scan';
import { combinations, discoverMarket, rankCombinations } from '../discover';
import { missingIntervals, paginate, validatePage } from '../gaps';
import { combinePages } from '../fill';
import { createFold, measureFold, measurePeriod } from '../walkMeasure';
import { sweepMarket } from '../sweep';
import { walkMarket } from '../walk';
import { perRegime } from '../walkGrid';

const start = Date.UTC(2025, 0, 31),
  end = start + 3 * DAY;
const cutoff = start + 172 * M15;
const snapshot: BybitMarketSnapshot = {
  version: 1,
  category: 'linear',
  status: 'Trading',
  contractType: 'LinearPerpetual',
  settleCoin: 'USDT',
  startedAt: end,
  observedAt: end,
  source: 'bybit:/v5/market/instruments-info',
  instruments: [
    'BTCUSDT',
    'AAAUSDT',
    'BBBUSDT',
    'CCCUSDT',
    'GAPUSDT',
    'NEWUSDT',
  ].map((symbol) => ({
    symbol,
    listedAt: symbol === 'NEWUSDT' ? end : start - 5 * DAY,
    symbolType: '',
    marketRegion: '',
    deliveryAt: null,
    fundingIntervalMinutes: null,
    priceFilter: {},
    lotSizeFilter: {},
    leverageFilter: {},
  })),
};
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'market-test-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('aligns the split on an M15 boundary and partitions only completed UTC days', () => {
  expect(monthWindows(start, end)).toEqual([
    { start, end: start + DAY },
    { start: start + DAY, end },
  ]);
  expect(developmentEnd(start, end)).toBe(cutoff);
  expect(() => monthWindows(start + 1, end)).toThrow('UTC');
  expect(() => monthWindows(end, start)).toThrow('UTC');
  expect(parseRules(defaults)).toEqual(defaults);
});
it('rejects invalid clauses before execution', async () => {
  const spec = defaults[0];
  for (const input of [
    [],
    [spec, spec],
    [{ ...spec, name: "x'" }],
    [{ ...spec, where: [{ field: 'futurePrice', op: '>', value: 0 }] }],
    [{ ...spec, where: [{ field: 'ret1hBps', op: ';select', value: 1 }] }],
    [{ ...spec, where: [{ field: 'ret1hBps', op: '>', value: Infinity }] }],
  ]) {
    expect(() => parseRules(input)).toThrow();
  }
  await expect(scanMarket(dir, dir, undefined, defaults, -1)).rejects.toThrow(
    'cost',
  );
  await expect(loadDataset(dir, '../latest')).rejects.toThrow('snapshot');
});
it('rejects mixed command options and ambiguous dates before any export', async () => {
  for (const options of [
    ['status', '--rules', 'missing.json'],
    ['sync', '--snapshot', 'latest'],
    ['scan', '--rebuild'],
    ['scan', '--costBps', ' '],
    ['scan', '--files'],
    ['sync', '--coverage'],
    ['status', '--start', '2025-01-01'],
    ['sync', 'scan'],
    ['discover', '--rules', 'missing.json'],
    ['fill', '--snapshot', 'latest'],
    ['discover', '--end', '2025-01-01'],
    ['walk', '--rules', 'untrusted.json'],
    ['walk', '--end', '2025-01-01'],
  ])
    await expect(main(options)).rejects.toThrow('research:market');
  const saved = process.env.TRADEJS_TIMESCALE_READ_ONLY;
  try {
    await expect(main(['sync', '--end', '2025-02-29'])).rejects.toThrow(
      'UTC day',
    );
  } finally {
    if (saved === undefined) delete process.env.TRADEJS_TIMESCALE_READ_ONLY;
    else process.env.TRADEJS_TIMESCALE_READ_ONLY = saved;
  }
});
it('enumerates distinct two and three clause rules in both directions', () => {
  const grid = combinations();
  // Two breakouts, two relative swings, two turnover spikes and two breadth events.
  expect(grid).toHaveLength((2 * 10 + 2 * 10 + 2 * 11 + 2 * 10) * 2);
  expect(new Set(grid.map((r) => r.name)).size).toBe(grid.length);
  const keys = grid.map((r) =>
    [r.side, ...r.where.map((f) => JSON.stringify(f)).sort()].join('/'),
  );
  expect(new Set(keys).size).toBe(grid.length);
  for (let i = 0; i < grid.length; i += 2) {
    expect(grid[i].side).toBe('LONG');
    expect(grid[i + 1]).toMatchObject({ side: 'SHORT', where: grid[i].where });
    const fields = grid[i].where.map((f) => f.field);
    expect(new Set(fields).size).toBe(fields.length);
    if (fields.includes('fromHighBps'))
      expect(grid[i].name).not.toContain('_down');
  }
});
it('requires a positive result net of costs and above peers in every supported block', () => {
  const block = {
    signals: 600,
    labeled: 600,
    pairsCount: 500,
    moments: 160,
    aligned: 35,
    wins: 120,
    meanBps: 20,
    afterCostBps: 5,
    controlBps: 17,
    excessBps: 3,
    beatControlPct: 75,
  };
  const row = {
    ...block,
    horizon: 4,
    rule: 'winner',
    blocks: [block, block, block],
  };
  const ranks = rankCombinations([
    row,
    { ...row, rule: 'low', blocks: [block, block, { ...block, aligned: 29 }] },
    {
      ...row,
      rule: 'gross',
      blocks: [{ ...block, afterCostBps: -1 }, block, block],
    },
    {
      ...row,
      rule: 'peers',
      blocks: [block, { ...block, excessBps: 0 }, block],
    },
    { ...row, rule: 'wrong-horizon', horizon: 16 },
  ]);
  expect(ranks).toEqual([
    { rule: 'winner', floorBps: 3, pass: true },
    { rule: 'peers', floorBps: 0, pass: false },
    { rule: 'gross', floorBps: -1, pass: false },
    { rule: 'low', floorBps: null, pass: false },
  ]);
});
it('requests only missing M15 spans and rejects duplicates or invalid public bars', () => {
  const symbol = 'AAAUSDT',
    span = { symbol, from: start, until: start + M15 };
  expect(paginate([{ ...span, until: start + 3 * M15 }], start + M15)).toEqual([
    span,
    { symbol, from: start + M15, until: start + 3 * M15 },
  ]);
  expect(
    paginate([{ symbol, from: start + M15, until: start + 1001 * M15 }, span]),
  ).toEqual([
    { ...span, until: start + 1000 * M15 },
    { symbol, from: start + 1000 * M15, until: start + 1001 * M15 },
  ]);
  const row = [start, 2, 3, 1, 2, 1, 1];
  expect(validatePage(span, [row])).toEqual([row]);
  for (const rows of [
    [row, row],
    [[start + M15, 1, 1, 1, 1, 1, 1]],
    [[start, 2, 1, 1, 2, 1, 1]],
    [[start, 1, 1, 1, 1, 0, Infinity]],
  ])
    expect(() => validatePage(span, rows)).toThrow();
});
it('does not publish an invalid universe or a failed month', async () => {
  const invalid = {
    ...snapshot,
    instruments: [...snapshot.instruments, snapshot.instruments[0]],
  };
  await expect(syncMarket(dir, invalid, start, end)).rejects.toThrow(
    'duplicate',
  );
  await expect(
    syncMarket(dir, snapshot, start, end, {
      load: async function* () {
        yield [];
      },
    }),
  ).rejects.toThrow('No cached');
  const row = {
    timestamp: start,
    symbol: 'AAAUSDT',
    open: 50,
    high: 51,
    low: 49,
    close: 50,
    volume: 2,
    turnover: null,
  };
  await expect(
    syncMarket(dir, snapshot, start, end, {
      load: async function* () {
        yield [row, row];
      },
    }),
  ).rejects.toThrow('Invalid candle key');
  await expect(
    syncMarket(dir, snapshot, start, end, {
      load: async function* () {
        yield [{ ...row, low: 100 }];
      },
    }),
  ).rejects.toThrow('OHLCV');
  expect(await readdir(dir)).toEqual(
    expect.arrayContaining(['parts', 'snapshots']),
  );
  expect(await readdir(join(dir, 'snapshots'))).toEqual([]);
  await expect(readFile(join(dir, 'latest'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
});

// Opt in where the research-only Python engine is available. The only test
// double here is the cached exchange feed. Both SQL stages use real Parquet.
const native = process.env.TRADEJS_CHDB_TEST === '1' ? it : it.skip;
native(
  'fills a real missing bar without changing the prior snapshot, then freezes before reading the holdout',
  async () => {
    const hole = start + 120 * M15;
    const first = await syncMarket(dir, snapshot, start, end, {
      load: async function* (_provider, symbols, _step, from, until) {
        for (const symbol of symbols) {
          const bars = [];
          for (let timestamp = from; timestamp < until; timestamp += M15) {
            if (symbol === 'AAAUSDT' && timestamp === hole) continue;
            bars.push({
              symbol,
              timestamp,
              open: 100,
              high: 100,
              low: 100,
              close: 100,
              volume: 2,
              turnover: 100,
            });
          }
          yield bars;
        }
      },
    });
    const { dataset } = await loadDataset(dir);
    const gaps = missingIntervals(dir, dataset);
    expect(gaps).toEqual([
      { symbol: 'AAAUSDT', from: hole, until: hole + M15 },
    ]);
    const file = join(dir, 'gap.json');
    await writeFile(file, JSON.stringify([[hole, 100, 100, 100, 100, 2, 100]]));
    const result = await combinePages(
      dir,
      first.id,
      dataset,
      [{ ...gaps[0], file, rows: 1 }],
      () => undefined,
    );
    expect(result.rows).toBe(first.rows + 1);
    expect(result.reused).toBe(1);
    expect((await loadDataset(dir, first.id)).dataset).toEqual(dataset);
    const fresh = (await loadDataset(dir)).dataset;
    expect(missingIntervals(dir, fresh)).toEqual([]);
    expect(coverage(fresh).find((r) => r.symbol === 'AAAUSDT')?.usable).toBe(
      288,
    );
    const phases: string[] = [];
    const report = await discoverMarket(
      dir,
      join(dir, 'reports'),
      result.id,
      15,
      (phase) => phases.push(phase),
    );
    expect(phases).toEqual([
      'plan',
      'development',
      'development',
      'frozen',
      'holdout',
      'full',
      'full',
    ]);
    expect(report.attempts).toBe(combinations().length);
    expect(report.finalists).toEqual([]);
    expect(JSON.parse(await readFile(report.file, 'utf8'))).toMatchObject({
      snapshot: result.id,
      developmentEndExclusive: cutoff,
      costBps: 15,
    });
  },
  90000,
);
native(
  'preserves warmup across months, counts matched moves and seals future closes',
  async () => {
    const load = jest.fn(async function* (
      _provider: string,
      symbols: readonly string[],
      _step: number,
      from: number,
      until: number,
    ) {
      for (const symbol of symbols) {
        const rows = [];
        for (let timestamp = from; timestamp < until; timestamp += M15) {
          const i = (timestamp - start) / M15;
          if (symbol === 'GAPUSDT' && i === -1) continue;
          const impulse = symbol === 'AAAUSDT' && [95, 171, 200].includes(i);
          const close =
            symbol !== 'AAAUSDT' ? 100 : i === 96 ? 101 : i === 99 ? 102 : 100;
          rows.push({
            symbol,
            timestamp,
            open: 100,
            high: close,
            low: 100,
            close,
            volume: 1,
            turnover: impulse ? 80000 : symbol === 'GAPUSDT' ? null : 20000,
          });
        }
        yield rows;
      }
    });
    const first = await syncMarket(dir, snapshot, start, start + DAY, { load });
    const result = await syncMarket(dir, snapshot, start, end, { load });
    expect(result.reused).toBe(1);
    expect((await syncMarket(dir, snapshot, start, end, { load })).id).toBe(
      result.id,
    );
    expect(load).toHaveBeenCalledTimes(2);
    expect(result.byStatus).toEqual({ full: 5, 'listed-later': 1 });
    expect((await storageUsage(dir)).storedParquetBytes).toBe(result.bytes);
    expect((await loadDataset(dir, first.id)).dataset.end).toBe(start + DAY);
    const { dataset } = await loadDataset(dir);
    expect(coverage(dataset).find((x) => x.symbol === 'NEWUSDT')?.status).toBe(
      'listed-later',
    );
    expect(coverage(dataset).find((x) => x.symbol === 'GAPUSDT')?.usable).toBe(
      192,
    );
    const p = fileFor(dir, dataset.parts[1].sha256);
    expect(
      queryMarketFiles(join(dir, 'parts'), [
        `SELECT closeTime,ready,round(ret1hBps) AS relative,previousHigh24h FROM file('${dataset.parts[1].sha256}.parquet',Parquet) WHERE symbol='AAAUSDT' ORDER BY openTime LIMIT 1`,
      ]),
    ).toEqual([
      {
        closeTime: start + 97 * M15,
        ready: 1,
        relative: 100,
        previousHigh24h: 100,
      },
    ]);
    const rule = {
      name: 'jump',
      side: 'LONG',
      where: [{ field: 'turnoverRatio', op: '>=', value: 3 }],
    };
    const scan = await scanMarket(
      dir,
      join(dir, 'reports'),
      result.id,
      [rule, { ...rule, name: 'inverse', side: 'SHORT' }],
      15,
    );
    expect(scan.developmentEndExclusive).toBe(cutoff);
    expect(scan.results[0]).toMatchObject({
      signals: 1,
      labeled: 1,
      pairsCount: 1,
      moments: 1,
      controlBps: 0,
    });
    expect(scan.results[0].meanBps).toBeCloseTo(100);
    expect(scan.results[0].afterCostBps).toBeCloseTo(85);
    expect(scan.results[3].excessBps).toBeCloseTo(-100);
    await expect(walkMarket(dir, dir, result.id, 15)).rejects.toThrow(
      '1095-day',
    );
    await expect(sweepMarket(dir, dir, result.id, 15)).rejects.toThrow(
      '1095-day',
    );
    const fold = await measureFold(dir, dataset, start, cutoff);
    const original = createFold(start, cutoff),
      context = createFold(start, cutoff);
    await measurePeriod(
      dir,
      dataset,
      start,
      cutoff,
      [
        { group: 'base', horizon: 4, fold: original },
        { group: 'context', horizon: 4, fold: context },
      ],
      true,
    );
    expect(original.rows).toBe(fold.rows);
    expect(original.slots).toEqual(fold.slots);
    expect(original.counts.filter((c) => c.signals)).toEqual(
      fold.counts.filter((c) => c.signals),
    );
    // The first and fourth candles of month two use the previous month's
    // turnover spike. The flat peers have no bodyStrength to compare against.
    expect(context.counts[2 * perRegime + 3993]).toMatchObject({
      signals: 2,
      labeled: 2,
      paired: 0,
    });
    // At 23:45 the turnover ratio is 4, volatility is 0 and the market is flat.
    // The following bar opens in a new month. The later impulses are out of scope.
    const event = fold.counts[2 * perRegime + 580];
    expect(event).toMatchObject({
      signals: 1,
      labeled: 1,
      paired: 1,
      moments: 1,
      aligned: 1,
      control: 0,
      placebo: 0,
    });
    expect(event.sum).toBeCloseTo(-200);
    expect(event.sum).toBeCloseTo(scan.results[4].meanBps ?? NaN);
    const empty = await scanMarket(
      dir,
      join(dir, 'reports'),
      result.id,
      [{ ...rule, where: [{ field: 'turnoverRatio', op: '>', value: 1000 }] }],
      0,
    );
    expect(empty.results).toHaveLength(3);
    for (const r of empty.results)
      expect(r).toMatchObject({
        signals: 0,
        moments: 0,
        meanBps: null,
        excessBps: null,
      });
    await writeFile(p, 'broken');
    await expect(loadDataset(dir)).rejects.toThrow('checksum');
  },
  90000,
);
