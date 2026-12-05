/** @jest-environment node */
import { randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  BybitMarketInstrument,
  BybitMarketSnapshot,
} from '@tradejs/connectors';
import { buildBybitCoverage } from '../bybitCoverage';
import { selectCoveredBybitTickers } from '../bybitCoverageSelection';
import { collectBybitSnapshot, DAY_MS } from '../bybitSnapshotArchive';

const start = Date.UTC(2026, 11, 1);
const day = (offset: number) => start + offset * DAY_MS;
const hour = 3_600_000;

const instrument = (
  symbol: string,
  listedAt = day(-100),
): BybitMarketInstrument => ({
  symbol,
  listedAt,
  symbolType: '',
  marketRegion: '',
  fundingIntervalMinutes: 240,
  deliveryAt: null,
  priceFilter: { tickSize: '0.01' },
  lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.1' },
  leverageFilter: {},
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tradejs-bybit-'));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

const snapshot = (
  observedAt: number,
  instruments: BybitMarketInstrument[],
): BybitMarketSnapshot => ({
  version: 1,
  source: 'bybit:/v5/market/instruments-info',
  category: 'linear',
  contractType: 'LinearPerpetual',
  status: 'Trading',
  settleCoin: 'USDT',
  startedAt: observedAt - 1000,
  observedAt,
  instruments,
});
const save = (at: number, instruments: BybitMarketInstrument[]) =>
  collectBybitSnapshot(
    dir,
    async () => snapshot(at, instruments),
    () => at,
  );

const funding = async (symbol: string, from: number, end: number) => {
  const step = 4 * hour;
  const points = [];
  for (
    let timestamp = Math.ceil(from / step) * step;
    timestamp <= end;
    timestamp += step
  )
    points.push({ symbol, timestamp, rate: 0 });
  return points;
};

test('a concurrent rerun preserves one complete UTC snapshot and a failed fetch leaves no file', async () => {
  await expect(
    collectBybitSnapshot(
      dir,
      async () => {
        throw new Error('Bybit second page failed');
      },
      () => day(0),
    ),
  ).rejects.toThrow('second page');
  expect(await readdir(dir)).toEqual([]);
  const [a, b] = await Promise.all([
    save(day(0), [instrument('BTCUSDT')]),
    save(day(0) + hour, [instrument('ETHUSDT')]),
  ]);
  expect(Number(a.written) + Number(b.written)).toBe(1);
  const unused = jest.fn();
  expect(
    await collectBybitSnapshot(dir, unused, () => day(0) + 2 * hour),
  ).toMatchObject({ written: false });
  expect(unused).not.toHaveBeenCalled();
  expect(await readdir(dir)).toEqual(['2026-12-01.json.gz']);
});

test('does not replace a complete market with an unexplained mass disappearance', async () => {
  const instruments = Array.from({ length: 20 }, (_, i) =>
    instrument(`A${i}USDT`),
  );
  await save(day(0), instruments);
  await expect(save(day(1), instruments.slice(10))).rejects.toThrow(
    'disappeared at once',
  );
  expect(await readdir(dir)).toEqual(['2026-12-01.json.gz']);
});

test('admits a listing after warmup and stops a disappeared contract at the next observed snapshot', async () => {
  const old = instrument('OLDUSDT');
  const recent = instrument('NEWUSDT', day(0) + 6 * hour);
  const stock = {
    ...instrument('SPYUSDT'),
    symbolType: 'ETF',
    marketRegion: 'US',
  };
  await save(day(0), [old, stock]);
  await save(day(1), [recent, stock]);
  await save(day(2), [recent, stock]);
  const report = await buildBybitCoverage({
    dir,
    strategy: 'Example',
    window: { start: day(-1), end: day(3) },
    intervals: [60],
    warmupDays: 1,
    readCandles: async (_provider, symbol) => [
      {
        start: symbol === recent.symbol ? recent.listedAt : day(-3),
        end: day(3),
      },
    ],
    readFunding: funding,
  });
  expect(report.market.historicalReconstruction).toBe('not_reconstructed');
  expect(report.market.unknown).toEqual([
    { start: day(-1), end: day(0), reason: 'before_first_usable_observation' },
  ]);
  expect(report.commonTickers).toEqual(['NEWUSDT', 'OLDUSDT']);
  expect(report.symbols).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        symbol: 'OLDUSDT',
        eligible: [{ start: day(0), end: day(1) }],
      }),
      expect.objectContaining({
        symbol: 'NEWUSDT',
        eligible: [{ start: day(1) + 6 * hour, end: day(3) }],
      }),
      expect.objectContaining({
        symbol: 'SPYUSDT',
        eligible: [],
        exclusions: [expect.objectContaining({ reason: 'not_crypto' })],
      }),
    ]),
  );
  expect(report.fullWindowTickers).toEqual([]);
});

test('reports an interior candle gap and the following warmup even with complete BTC coverage', async () => {
  await save(day(0), [instrument('BTCUSDT'), instrument('ALTUSDT')]);
  await save(day(1), [instrument('BTCUSDT'), instrument('ALTUSDT')]);
  const report = await buildBybitCoverage({
    dir,
    strategy: 'Example',
    window: { start: day(0), end: day(2) },
    intervals: [15, 60],
    warmupDays: 1,
    checkReferences: true,
    readCandles: async (_provider, symbol, interval) =>
      symbol === 'ALTUSDT' && interval === 15
        ? [
            { start: day(-2), end: day(0) + hour },
            { start: day(0) + 2 * hour, end: day(2) },
          ]
        : [{ start: day(-2), end: day(2) }],
    readFunding: funding,
  });
  expect(report.fullWindowTickers).toEqual(['BTCUSDT']);
  expect(
    report.symbols.find(({ symbol }) => symbol === 'ALTUSDT')?.exclusions,
  ).toEqual([
    {
      start: day(0) + hour,
      end: day(0) + 2 * hour,
      reason: 'missing_candles',
      interval: 15,
    },
    {
      start: day(0) + 2 * hour,
      end: day(1) + 2 * hour,
      reason: 'insufficient_warmup',
      interval: 15,
    },
  ]);
  const runnable = { ...report, warmupDays: 60 };
  expect(
    selectCoveredBybitTickers(runnable, 'Example', report.window, [15, 60]),
  ).toEqual(['BTCUSDT']);
  expect(() =>
    selectCoveredBybitTickers(
      runnable,
      'Example',
      report.window,
      [15],
      'ALTUSDT',
    ),
  ).toThrow('incomplete');
});

test('requires a contract’s own funding slots and expires a missed market observation', async () => {
  await save(day(0), [instrument('ALTUSDT')]);
  const report = await buildBybitCoverage({
    dir,
    strategy: 'Example',
    window: { start: day(0), end: day(2) },
    intervals: [60],
    warmupDays: 1,
    readCandles: async () => [{ start: day(-2), end: day(2) }],
    readFunding: async (...args) =>
      (await funding(...args)).filter(
        ({ timestamp }) => timestamp !== day(0) + 4 * hour,
      ),
  });
  expect(report.symbols[0].exclusions).toContainEqual({
    start: day(0) + 4 * hour,
    end: day(0) + 8 * hour,
    reason: 'missing_funding',
  });
  expect(report.market.unknown).toEqual([
    {
      start: day(1) + 12 * hour,
      end: day(2),
      reason: 'stale_market_observation',
    },
  ]);
});

test('rejects a snapshot over its compressed disk budget', async () => {
  const oversized = {
    ...instrument('BTCUSDT'),
    priceFilter: { source: randomBytes(256 * 1024).toString('hex') },
  };
  await expect(save(day(0), [oversized])).rejects.toThrow('exceeds 128 KiB');
  expect(await readdir(dir)).toEqual([]);
});
