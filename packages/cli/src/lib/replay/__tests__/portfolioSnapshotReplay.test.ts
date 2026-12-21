import { sizePortfolioOrder } from '../../marketResearch/strategies/portfolioCombination';
import { RiskReplay } from '../../marketResearch/strategies/riskReplay';
import type { Observation } from '../../marketResearch/strategies/features';
import { missedAdmission } from '../../marketResearch/strategies/missedAdmission';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { PortfolioStrategyEntry, StrategyConfig } from '@tradejs/types';
import {
  openPortfolioSnapshot,
  visiblePortfolioHistory,
} from '../portfolioSnapshot';
import { runPortfolioDeployment } from '../runPortfolioDeployment';
import { replayPortfolioStrategy } from '../portfolioStrategyReplay';
import { createPortfolioResearchSelection } from '../portfolioResearchSelection';
import {
  summarizePortfolioRisk,
  comparePortfolioRisk,
  matchPortfolioRejectedEntries,
} from '../portfolioRiskComparison';

jest.mock(
  '../../../../../node/src/strategyHelpers/marketContextStages',
  () => ({
    enrichSignalWithMarketContextStages: async () => [],
  }),
);

const step = 15 * 60_000;
const first = Date.UTC(2025, 0, 1);
const start = first + 4 * step;
const end = first + 12 * step;
const symbols = ['BTCUSDT', 'ETHUSDT'];
const window = {
  symbols,
  activeFrom: { BTCUSDT: start, ETHUSDT: start },
  warmupBars: 4,
  start,
  end,
};
let projectRoot: string;
const folder = 'snapshot';

beforeEach(async () => {
  projectRoot = await mkdtemp(path.join(os.tmpdir(), 'portfolio-snapshot-'));
  const directory = path.join(projectRoot, folder);
  const funding = path.join(directory, 'funding');
  await mkdir(funding, { recursive: true });
  await writeFile(path.join(directory, 'window.json'), JSON.stringify(window));
  for (const [minutes, length] of [
    [15, 12],
    [60, 3],
  ]) {
    const candles = path.join(directory, 'candles', String(minutes));
    await mkdir(candles, { recursive: true });
    await writeFile(
      path.join(candles, 'index.json'),
      JSON.stringify({
        BTCUSDT: { first, n: length },
        ETHUSDT: { first, n: length },
      }),
    );
    for (const symbol of symbols) {
      const data = Buffer.alloc(length * 80);
      for (let row = 0; row < length; row++) {
        const high = minutes === 15 && row === 10 ? 125 : 105;
        const open = minutes === 15 && row === 9 ? 101 : 100;
        const values = [open, high, 99, 100, 1, 100, NaN, 20, NaN, NaN];
        values.forEach((value, field) =>
          data.writeDoubleLE(value, row * 80 + field * 8),
        );
      }
      await writeFile(path.join(candles, `${symbol}.bin`), data);
    }
  }
  for (const symbol of symbols) {
    await writeFile(
      path.join(funding, `${symbol}.json.gz`),
      gzipSync(
        JSON.stringify({
          symbol,
          rates: [
            [first, 0.001],
            [start, 0.002],
            [end, 0.003],
          ],
        }),
      ),
    );
  }
});

afterEach(async () => {
  jest.restoreAllMocks();
  await rm(projectRoot, { recursive: true, force: true });
});

const researchEntry = (
  direction: 'LONG' | 'SHORT',
  interval = '15',
  sharedId = false,
  useGate = false,
): PortfolioStrategyEntry => {
  const config: StrategyConfig = {
    ENV: 'PARITY',
    MAKE_ORDERS: true,
    INTERVAL: interval,
    MAX_LOSS_VALUE: 10,
    AI_ENABLED: useGate,
    AI_MODE: 'gate',
    BACKTEST_ENTRY_DELAY_BARS: 0,
  };
  return {
    kind: 'portfolio',
    manifest: { name: 'ResearchFixture' },
    defaults: config,
    parseConfig: () => config,
    resolveChildren: () => [
      {
        config,
        entry: {
          manifest: {
            name: 'ResearchChild',
            ...(useGate
              ? {
                  aiAdapter: {
                    mapEntryRuntimeFromConfig: () => ({
                      enabled: true,
                      mode: 'gate' as const,
                      minQuality: 4,
                    }),
                    postProcessLocalAnalysis: ({ signal }) => ({
                      direction: null,
                      quality: 2,
                      qualityReason:
                        signal.symbol === 'ETHUSDT'
                          ? 'hard block'
                          : 'soft quality',
                    }),
                  },
                }
              : {}),
          },
          defaults: config,
          parseConfig: () => config,
          createCore:
            ({ strategyApi }) =>
            async (candle) => {
              if (![start, first + 10 * step].includes(candle.timestamp))
                return strategyApi.skip('NO_SIGNAL');
              const position = await strategyApi.getCurrentPosition();
              if (position) return strategyApi.skip('POSITION_EXISTS');
              return strategyApi.entry({
                ...(sharedId ? { signalId: `same:${candle.timestamp}` } : {}),
                direction,
                runtime: {
                  ...(useGate ? {} : { ai: { enabled: false } }),
                  ml: { enabled: false },
                },
                orderPlan: {
                  qty: 1,
                  stopLossPrice: direction === 'SHORT' ? 110 : 50,
                  takeProfits: [
                    { price: direction === 'SHORT' ? 80 : 200, rate: 1 },
                  ],
                },
              });
            },
        },
      },
    ],
    execution: { feeRate: 0.001, slippageBps: 0, maxPositions: 2 },
    selectEntries: ({ candidates }) => ({
      ranked: [...candidates]
        .sort((a, b) => a.symbol.localeCompare(b.symbol))
        .map((c) => c.id),
      pending: [],
    }),
    confirmEntry: () => null,
  };
};

const researchReplay = (
  entry: PortfolioStrategyEntry,
  research: NonNullable<
    Parameters<typeof replayPortfolioStrategy>[0]['research']
  >,
) =>
  replayPortfolioStrategy({
    entry,
    config: entry.defaults,
    userName: 'research-fixture',
    connectorName: 'bybit',
    snapshotDirectory: path.join(projectRoot, folder),
    window,
    research,
  });

it('vetoes SHORT before native fill and releases its exact initial risk after native stop closure', async () => {
  const result = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 10,
  });
  expect(result.trades).toHaveLength(2);
  expect(result.trades.every((t) => t.symbol === 'BTCUSDT')).toBe(true);
  for (const trade of result.trades)
    expect(trade.outcomeKnownAt).toBe(
      trade.forcedClose ? end : trade.exit + step,
    );
  expect(result.research?.maxShortInitialRisk).toBe(10);
  expect(result.research?.admissionEvents.filter((e) => !e.allowed)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        symbol: 'ETHUSDT',
        reason: 'short-risk-limit',
      }),
    ]),
  );
  expect(result.research?.finalOpenPositions).toBe(0);
  expect(result.research?.finalCashUsdt).toBeCloseTo(
    10000 + result.trades.reduce((sum, t) => sum + t.pnl, 0),
    8,
  );
});

it('reports remaining slots after exits and before same-close submissions', async () => {
  const entry = researchEntry('LONG');
  const snapshots: { occupied: readonly string[]; available: number }[] = [];
  const result = await researchReplay(entry, {
    startingCapitalUsdt: 10000,
    selectEntries(batch, _, capacity) {
      snapshots.push(capacity);
      const { ranked } = entry.selectEntries(batch);
      return { ranked: ranked.slice(0, 1), pending: [] };
    },
  });
  expect(snapshots).toEqual([
    { occupied: [], available: 2 },
    { occupied: ['BTCUSDT'], available: 1 },
  ]);
  expect(result.trades).toHaveLength(2);
});

it('enforces shared capital instead of changing native quantities to fit', async () => {
  const result = await researchReplay(researchEntry('LONG'), {
    startingCapitalUsdt: 150,
  });
  expect(result.trades).toHaveLength(1);
  expect(result.trades[0].qty).toBe(1);
  expect(
    result.research?.admissionEvents.some((e) => e.reason === 'capital-limit'),
  ).toBe(true);
});

it('collects strategy exits in an empty offer batch and releases their risk before later entries', async () => {
  const original = researchEntry('SHORT');
  const entry: PortfolioStrategyEntry = {
    ...original,
    resolveChildren: (config) =>
      original.resolveChildren(config).map((child) => ({
        ...child,
        entry: {
          ...child.entry,
          createCore: async (params) => {
            const run = await child.entry.createCore(params);
            return async (candle, context) =>
              candle.timestamp === first + 8 * step
                ? params.strategyApi.exit({ direction: 'SHORT' })
                : run(candle, context);
          },
        },
      })),
  };
  const result = await researchReplay(entry, {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 20,
  });
  expect(result.trades).toHaveLength(4);
  expect(result.trades.filter((trade) => !trade.forcedClose)).toHaveLength(2);
  expect(result.research?.finalOpenPositions).toBe(0);
  expect(result.research?.finalCashUsdt).toBeCloseTo(9999.2, 8);
});

it('admits two simultaneous SHORT at 20 USDT and changes the accepted ticker only by same-batch ranking at 10', async () => {
  const both = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 20,
  });
  expect(both.trades).toHaveLength(4);
  expect(both.research?.maxShortInitialRisk).toBe(20);
  const ranked = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 10,
    selectEntries: ({ candidates }) => ({
      ranked: [...candidates]
        .sort((a, b) => b.symbol.localeCompare(a.symbol))
        .map(({ id }) => id),
      pending: [],
    }),
  });
  expect(ranked.trades).toHaveLength(2);
  expect(ranked.trades.every(({ symbol }) => symbol === 'ETHUSDT')).toBe(true);
});

it('reports native risk and excluded unlimited outcomes, removing the same contribution week from both portfolios', async () => {
  const unlimited = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
  });
  const limited = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 10,
  });
  const summary = summarizePortfolioRisk(limited);
  expect(summary.cohorts.ALL.trades).toBe(2);
  expect(summary.cohorts.LONG.trades).toBe(0);
  expect(summary.cohorts.SHORT.pnl).toBe(summary.cohorts.ALL.pnl);
  expect(summary.markedPnl).toBeCloseTo(summary.cohorts.ALL.pnl, 8);
  expect(summary.maximumShortFilledRisk).toBe(10);
  expect(summary.maximumShortReservedRisk).toBe(10);
  expect(summary.skippedEntries).toBe(2);
  const comparison = comparePortfolioRisk(unlimited, limited);
  expect(comparison.incrementWithoutBestWeek).toBeCloseTo(0, 8);
  expect(comparison.pnl).toBeCloseTo(
    summary.cohorts.ALL.pnl -
      unlimited.trades.reduce((value, trade) => value + trade.pnl, 0),
    8,
  );
  const matched = matchPortfolioRejectedEntries(unlimited, limited);
  expect(matched.rejected).toBe(2);
  expect(matched.matched).toBe(2);
  expect(matched.unmatched).toEqual([]);
  expect(matched.matchedNetPnl).toBeCloseTo(
    unlimited.trades
      .filter(({ symbol }) => symbol === 'ETHUSDT')
      .reduce((value, trade) => value + trade.pnl, 0),
    8,
  );
  expect(() =>
    comparePortfolioRisk(unlimited, {
      ...limited,
      research: {
        ...limited.research!,
        execution: { feeRate: 0.5, slippageBps: 0, funding: 'historical' },
      },
    }),
  ).toThrow();
});

it('audits normalized native quantities and actual slipped fill risk before entry', async () => {
  const entry = researchEntry('SHORT');
  const result = await researchReplay(
    { ...entry, execution: { ...entry.execution, slippageBps: 2 } },
    {
      startingCapitalUsdt: 10000,
      shortInitialRiskLimitUsdt: 10,
      instruments: Object.fromEntries(
        symbols.map((symbol) => [
          symbol,
          {
            provider: 'bybit',
            symbol,
            kind: 'perpetual',
            assetClass: 'crypto',
            universe: 'crypto',
            status: 'trading',
            venueMetadata: { qtyStep: '0.3', minOrderQty: '0.3' },
          },
        ]),
      ),
    },
  );
  expect(result.trades.length).toBeGreaterThan(0);
  for (const trade of result.trades) {
    expect(trade.qty).toBeCloseTo(0.9, 8);
    expect(trade.entryPrice).toBeCloseTo(99.98, 8);
    expect(trade.initialStopRisk).toBeCloseTo(9.018, 8);
    expect(trade.nativeTradeResult?.netProfit).toBe(trade.pnl);
  }
  expect(result.research?.maxShortInitialRisk).toBeLessThanOrEqual(10);
});

it('applies frozen batch rules to closed M15 turnover, fails closed on missing breadth, and ignores future turnover', async () => {
  const candles = path.join(projectRoot, folder, 'candles/15');
  for (const symbol of symbols) {
    const file = path.join(candles, symbol + '.bin');
    const original = await readFile(file);
    for (const row of symbol === 'ETHUSDT' ? [4, 10] : [5])
      original.writeDoubleLE(
        symbol === 'ETHUSDT' ? 200 : 1e6,
        row * 80 + 5 * 8,
      );
    const prefix = Buffer.concat(
      Array.from({ length: 20 }, () => original.subarray(0, 80)),
    );
    await writeFile(file, Buffer.concat([prefix, original]));
  }
  await writeFile(
    path.join(candles, 'index.json'),
    JSON.stringify(
      Object.fromEntries(
        symbols.map((symbol) => [symbol, { first: first - 20 * step, n: 32 }]),
      ),
    ),
  );
  const rules = {
    LONG: null,
    SHORT: [
      {
        path: 'additionalIndicators.portfolioResearch.marketBreadth',
        op: '<=',
        value: 0.74,
      },
      {
        path: 'additionalIndicators.portfolioResearch.relativeTurnoverMedian20',
        op: '>=',
        value: 1.25,
      },
    ],
  } as const;
  const selection = (breadthAt?: (closedAt: number) => number) =>
    createPortfolioResearchSelection({
      order: 'short-relative-turnover',
      rules: { LONG: rules.LONG, SHORT: [...rules.SHORT] },
      breadthAt,
    });
  const missing = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    selectEntries: selection(),
  });
  expect(missing.trades).toHaveLength(0);
  const complete = await researchReplay(researchEntry('SHORT'), {
    startingCapitalUsdt: 10000,
    shortInitialRiskLimitUsdt: 10,
    selectEntries: selection(() => 0.5),
  });
  expect(complete.trades).toHaveLength(2);
  expect(complete.trades.every(({ symbol }) => symbol === 'ETHUSDT')).toBe(
    true,
  );
});

it('marks open losses using observed closes and reconciles final cash including native costs', async () => {
  for (const symbol of symbols) {
    const file = path.join(projectRoot, folder, 'candles/15', symbol + '.bin');
    const bytes = await readFile(file);
    for (const row of [6, 7]) {
      bytes.writeDoubleLE(85, row * 80 + 2 * 8);
      bytes.writeDoubleLE(90, row * 80 + 3 * 8);
    }
    await writeFile(file, bytes);
  }
  const result = await researchReplay(researchEntry('LONG'), {
    startingCapitalUsdt: 10000,
  });
  expect(result.trades).toHaveLength(2);
  expect(
    Math.min(...result.research!.markedEquity.map(([, value]) => value)),
  ).toBeLessThan(9981);
  expect(result.research?.markedEquity.at(-1)?.[1]).toBeCloseTo(
    10000 + result.trades.reduce((sum, t) => sum + t.pnl, 0),
    8,
  );
});

it('opens H1 only after its close and does not receive or pay funding from before entry', async () => {
  for (const symbol of symbols)
    await writeFile(
      path.join(projectRoot, folder, 'funding', symbol + '.json.gz'),
      gzipSync(
        JSON.stringify({
          symbol,
          rates: [
            [first, 0],
            [first + 8 * step, 0.01],
            [end, 0.01],
          ],
        }),
      ),
    );
  const known: number[] = [];
  const result = await researchReplay(researchEntry('LONG', '60'), {
    startingCapitalUsdt: 10000,
    onCapture: async (capture, { knownAt }) => {
      await Promise.resolve();
      expect(knownAt).toBe(capture.signal.timestamp + 4 * step);
      known.push(knownAt);
    },
  });
  expect(known).toEqual([first + 8 * step, first + 8 * step]);
  expect(result.trades).toHaveLength(2);
  expect(
    result.trades.every(
      (trade) =>
        trade.entry === first + 8 * step &&
        trade.exit === end &&
        trade.forcedClose === true &&
        trade.funding === 0,
    ),
  ).toBe(true);
});

it('settles native historical funding while positions are open and includes it in shared cash', async () => {
  for (const symbol of symbols)
    await writeFile(
      path.join(projectRoot, folder, 'funding', symbol + '.json.gz'),
      gzipSync(
        JSON.stringify({
          symbol,
          rates: [
            [first, 0],
            [first + 7 * step, 0.01],
            [end, 0.01],
          ],
        }),
      ),
    );
  const result = await researchReplay(researchEntry('LONG'), {
    startingCapitalUsdt: 10000,
  });
  expect(
    result.trades.reduce((value, trade) => value + trade.funding, 0),
  ).toBeCloseTo(2, 8);
  expect(result.research?.finalCashUsdt).toBeCloseTo(9997.6, 8);
  const summary = summarizePortfolioRisk(result);
  expect(summary.markedPnl).toBeCloseTo(-2.4, 8);
  expect(summary.markedMaxDrawdown).toBeCloseTo(2.4, 8);
});

it('exposes only revealed candles and slices funding to the replay window', () => {
  const snapshot = openPortfolioSnapshot(
    path.join(projectRoot, folder),
    symbols,
  );
  try {
    const series = snapshot.candles(15).series.get('BTCUSDT')!;
    const history = visiblePortfolioHistory(series, 1, 4);
    expect(history[3]).toBeUndefined();
    expect(3 in history).toBe(false);
    expect(history.at(-1)).toMatchObject({
      timestamp: first + 3 * step,
      takerBuyQuoteVolume: 20,
    });
    expect(history.at(-1)?.takerBuyBaseVolume).toBeUndefined();
    expect(() => {
      history[0] = series.at(4)!;
    }).toThrow('Unexpected write');
    expect(() => history.push(series.at(5)!)).toThrow();
    expect(history.push(series.at(4)!)).toBe(4);
    expect(history.slice(-2).map(({ timestamp }) => timestamp)).toEqual([
      first + 3 * step,
      start,
    ]);
    expect(snapshot.funding('BTCUSDT', start, end)).toEqual([
      { symbol: 'BTCUSDT', timestamp: start, rate: 0.002 },
    ]);
  } finally {
    snapshot.close();
  }
});

it('replays a complete H1 batch and fills a deferred candidate on the next M15 opening', async () => {
  const childConfig: StrategyConfig = { INTERVAL: '60', MAX_LOSS_VALUE: 10 };
  const confirmation = jest.fn(() => ({ qty: 0.5, risk: 5 }));
  const entry: PortfolioStrategyEntry = {
    kind: 'portfolio',
    manifest: { name: 'PortfolioFixture' },
    defaults: {},
    parseConfig: () => ({ MAX_LOSS_VALUE: 10 }),
    resolveChildren: () => [
      {
        config: childConfig,
        entry: {
          manifest: { name: 'HourlyFixture' },
          defaults: childConfig,
          parseConfig: (config) => config as StrategyConfig,
          createCore:
            ({ strategyApi }) =>
            (candle) => {
              if (candle.timestamp !== start)
                return strategyApi.skip('NO_SIGNAL');
              return strategyApi.entry({
                direction: 'LONG',
                runtime: {
                  ai: {
                    enabled: true,
                    minQuality: 4,
                    replayAnalyses: symbols.map((symbol) => ({
                      symbol,
                      direction: 'LONG',
                      timestamp: candle.timestamp,
                      analysis: {
                        direction: 'LONG',
                        quality: symbol === 'BTCUSDT' ? 5 : 3,
                      },
                    })),
                  },
                  ml: { enabled: false },
                },
                orderPlan: {
                  qty: 1,
                  stopLossPrice: 90,
                  takeProfits: [{ price: 120, rate: 1 }],
                },
              });
            },
        },
      },
    ],
    execution: { maxPositions: 2, feeRate: 0.001, slippageBps: 2 },
    selectEntries: ({ candidates, closedAt, market }) => {
      expect(closedAt).toBe(first + 8 * step);
      expect(candidates.map(({ symbol }) => symbol).sort()).toEqual(symbols);
      expect(market.candle('BTCUSDT', 0)?.timestamp).toBe(closedAt - step);
      expect(market.candle('BTCUSDT', -1)).toBeUndefined();
      const regular = candidates.find(({ symbol }) => symbol === 'BTCUSDT')!;
      const delayed = candidates.find(({ symbol }) => symbol === 'ETHUSDT')!;
      expect(regular).toMatchObject({
        id: expect.any(String),
        gate: { approved: true },
      });
      expect(delayed).toMatchObject({
        id: expect.any(String),
        gate: { approved: false, reason: 'AI_QUALITY_BELOW_MIN (3 < 4)' },
      });
      return {
        ranked: [regular.id],
        pending: [{ candidateId: delayed.id, confirmAt: closedAt + step }],
      };
    },
    confirmEntry: confirmation,
  };
  const options = {
    entry,
    config: {},
    userName: 'fixture',
    connectorName: 'bybit',
    snapshotDirectory: folder,
    projectRoot,
    output: 'trades.json',
  };
  jest.spyOn(console, 'log').mockImplementation(() => {});
  await runPortfolioDeployment(options);
  expect(confirmation).toHaveBeenCalledTimes(1);
  expect(confirmation).toHaveBeenCalledWith(
    expect.objectContaining({
      candle: expect.objectContaining({ timestamp: first + 8 * step }),
      openingPrice: 101,
    }),
  );
  const result = JSON.parse(
    await readFile(path.join(projectRoot, options.output), 'utf8'),
  );
  expect(result.stats).toEqual({
    filled: 2,
    delayedFilled: 1,
    maxOpenPositions: 2,
  });
  expect(result.trades).toEqual([
    expect.objectContaining({
      symbol: 'BTCUSDT',
      entry: first + 7 * step,
      exit: first + 10 * step,
      delayed: false,
      requestedRisk: 10,
      fee: expect.any(Number),
    }),
    expect.objectContaining({
      symbol: 'ETHUSDT',
      entry: first + 9 * step,
      exit: first + 10 * step,
      delayed: true,
      requestedRisk: 5,
      fee: expect.any(Number),
    }),
  ]);
  expect(
    result.trades.every(
      ({ fee, slippage }: { fee: number; slippage: number }) =>
        fee > 0 && slippage > 0,
    ),
  ).toBe(true);
});
it('applies a veto and a timed exit through the native connector before evaluating a new entry', async () => {
  const entry = researchEntry('LONG');
  const result = await replayPortfolioStrategy({
    entry,
    config: entry.defaults,
    userName: 'market-test',
    connectorName: 'bybit',
    snapshotDirectory: path.join(projectRoot, folder),
    window,
    marketStudy: {
      funding: 'disabled',
      maxHoldBars: 2,
      selectEntries: (batch) => ({
        ranked: batch.candidates
          .filter((c) => c.symbol === 'ETHUSDT')
          .map((c) => c.id),
        pending: [],
      }),
    },
  });
  expect(result.trades).toHaveLength(2);
  const t = result.trades[0];
  expect(t).toMatchObject({
    symbol: 'ETHUSDT',
    entry: start + step,
    exit: start + 3 * step,
    forcedClose: false,
    funding: 0,
    originalStop: 50,
  });
  expect(t.pnl).toBeCloseTo(-0.2);
  expect(result.trades[1].forcedClose).toBe(true);
});

it('matches fills to their own symbol when independent instruments emit the same signal ID', async () => {
  const entry = researchEntry('LONG', '15', true);
  const selected: string[] = [];
  const result = await replayPortfolioStrategy({
    entry,
    config: entry.defaults,
    userName: 'market-test',
    connectorName: 'bybit',
    snapshotDirectory: path.join(projectRoot, folder),
    window,
    marketStudy: {
      funding: 'disabled',
      scopeIdsBySymbol: true,
      maxHoldBars: 2,
      selectEntries(batch) {
        const chosen = entry.selectEntries(batch);
        selected.push(...chosen.ranked);
        return chosen;
      },
    },
  });
  const ids = result.trades.map((t) => t.signalId);
  expect(ids).toHaveLength(4);
  expect(new Set(ids).size).toBe(4);
  expect(ids.sort()).toEqual(selected.sort());
  for (const trade of result.trades) {
    expect(trade.signalId).toBe(
      JSON.stringify([trade.symbol, `same:${trade.entry - step}`]),
    );
  }
});
it('replays a rejected entry through the native connector only for a matching soft admission', async () => {
  const entry = researchEntry('LONG', '15', true, true);
  entry.selectEntries = ({ candidates }) => ({
    ranked: candidates.filter((c) => c.gate.approved).map((c) => c.id),
    pending: [],
  });
  const run = async (
    mode: 'base' | 'probe' | 'admit',
    scope?: { side: 'LONG' | 'SHORT'; pattern: string },
    pattern?: string,
    risk?: number,
  ) => {
    const admission =
      mode === 'base'
        ? undefined
        : missedAdmission(
            entry,
            mode === 'probe'
              ? { kind: mode }
              : {
                  kind: mode,
                  scope,
                  where: [{ field: 'body', op: '>=', value: 0.2 }],
                },
          );
    return replayPortfolioStrategy({
      entry: admission?.entry ?? entry,
      config: entry.defaults,
      userName: 'market-test',
      connectorName: 'bybit',
      snapshotDirectory: path.join(projectRoot, folder),
      window,
      marketStudy: {
        scopeIdsBySymbol: true,
        funding: 'disabled',
        maxHoldBars: 2,
        selectEntries(batch, captures) {
          if (!admission) return entry.selectEntries(batch);
          const data = new Map(
            batch.candidates.map((c) => [
              c.id,
              {
                move15: null,
                move60: null,
                move240: null,
                moveDay: null,
                btc60: null,
                relative60: null,
                turnover: null,
                volume: null,
                rangeLocation: null,
                closeLocation: null,
                rangeBps: null,
                breadth: null,
                impulse98969: null,
                body: batch.closedAt === start + step ? 0.5 : null,
              },
            ]),
          );
          if (pattern)
            for (const { signal } of captures) {
              signal.additionalIndicators = {
                ...signal.additionalIndicators,
                tradingPatternsContext: { selectedPattern: pattern },
              };
            }
          const { chosen, restored, eligible } = admission.select(
            batch,
            captures,
            data,
          );
          for (const [j, c] of batch.candidates.entries()) {
            if (risk && eligible.has(c.id))
              sizePortfolioOrder(
                { recoveries: [] },
                c,
                captures[j],
                pattern,
                10,
                { risk },
              );
          }
          expect(
            [...restored.values()].every(
              (g) => g.reason === 'AI_QUALITY_BELOW_MIN (0 < 4)',
            ),
          ).toBe(true);
          return chosen;
        },
      },
    });
  };
  expect((await run('base')).trades).toHaveLength(0);
  expect((await run('probe')).trades.map((t) => t.symbol)).toEqual([
    'BTCUSDT',
    'BTCUSDT',
  ]);
  const scoped = { side: 'LONG' as const, pattern: 'Flag' };
  expect((await run('admit', scoped)).trades).toHaveLength(0);
  expect((await run('admit', scoped, 'Diamond')).trades).toHaveLength(0);
  expect(
    (await run('admit', { ...scoped, side: 'SHORT' }, 'Flag')).trades,
  ).toHaveLength(0);
  expect((await run('admit', scoped, 'Flag')).trades).toHaveLength(1);
  const actual = await run('admit');
  const small = await run('admit', undefined, undefined, 3);
  expect(small.trades[0].qty).toBeCloseTo(actual.trades[0].qty * 0.3);
  expect(small.trades[0].entry).toBe(actual.trades[0].entry);
  expect(actual.trades).toHaveLength(1);
  expect(actual.trades[0]).toMatchObject({
    symbol: 'BTCUSDT',
    requestedRisk: 10,
    originalStop: 50,
    entry: start + step,
  });
  expect((await run('base')).trades).toHaveLength(0);
});
it('observes one explicit hook rejection, leaving other reasons and existing approvals intact', async () => {
  const base = researchEntry('LONG', '15', true);
  const children = base.resolveChildren(base.defaults);
  const child = children[0].entry;
  base.manifest = { ...base.manifest, name: child.manifest.name };
  child.manifest = {
    ...child.manifest,
    hooks: {
      beforeEntryGate: ({ ctx, market }) => {
        if (ctx.symbol === 'ETHUSDT')
          return { allow: false, reason: 'INVALID_GEOMETRY' };
        if (market.candle.timestamp === start)
          return { allow: false, reason: 'SETUP_FILTER' };
        return { allow: true };
      },
    },
  };
  base.resolveChildren = () => children;
  base.selectEntries = ({ candidates }) => ({
    ranked: candidates.filter((c) => c.gate.approved).map((c) => c.id),
    pending: [],
  });
  for (const kind of ['control', 'probe'] as const) {
    const trial = missedAdmission(base, { kind }, 'SETUP_FILTER');
    let declines = 0;
    const run = await replayPortfolioStrategy({
      entry: trial.entry,
      config: base.defaults,
      userName: 'market-test',
      connectorName: 'bybit',
      snapshotDirectory: path.join(projectRoot, folder),
      window,
      marketStudy: {
        scopeIdsBySymbol: true,
        funding: 'disabled',
        maxHoldBars: 2,
        selectEntries(batch, captures) {
          const result = trial.select(batch, captures, new Map());
          declines += result.restored.size;
          return result.chosen;
        },
      },
    });
    expect(declines).toBe(1);
    expect(run.trades.map((t) => t.symbol)).toEqual(
      kind === 'control' ? ['BTCUSDT'] : ['BTCUSDT', 'BTCUSDT'],
    );
  }
});
it('replays a smaller raw quantity through exchange rounding only on recovered trades', async () => {
  const entry = researchEntry('LONG', '15', true);
  const recorder = new RiskReplay();
  const result = await replayPortfolioStrategy({
    entry,
    config: entry.defaults,
    userName: 'market-test',
    connectorName: 'bybit',
    snapshotDirectory: path.join(projectRoot, folder),
    window,
    marketStudy: {
      scopeIdsBySymbol: true,
      funding: 'disabled',
      maxHoldBars: 2,
      recordOrders: recorder.record,
      instruments: Object.fromEntries(
        symbols.map((symbol) => [
          symbol,
          {
            provider: 'bybit',
            symbol,
            kind: 'perpetual',
            assetClass: 'crypto',
            universe: 'crypto',
            status: 'trading',
            venueMetadata: { qtyStep: '0.3', minOrderQty: '0.3' },
          },
        ]),
      ),
    },
  });
  const rows = new Map<string, Observation>();
  for (const t of result.trades) {
    const recovered = t.symbol === 'ETHUSDT';
    rows.set(t.signalId!, {
      strategy: 'example',
      symbol: t.symbol,
      side: t.direction,
      time: t.entry,
      approved: !recovered,
      selected: true,
      recovered,
      quality: null,
      stop: 50,
      reason: null,
      features: {
        move15: null,
        move60: null,
        move240: null,
        moveDay: null,
        btc60: null,
        relative60: null,
        turnover: null,
        volume: null,
        rangeLocation: null,
        closeLocation: null,
        rangeBps: null,
        breadth: null,
        impulse98969: null,
        body: null,
      },
      fill: {
        entry: t.entry,
        exit: t.exit,
        known: t.outcomeKnownAt!,
        net: t.pnl,
        price: t.entryPrice,
        qty: t.qty,
        fee: t.fee,
        slippage: t.slippage,
        delayed: false,
        forced: !!t.forcedClose,
        requested: 10,
        planned: null,
      },
    });
  }
  recorder.bind(rows);
  const reference = await recorder.run(10);
  expect(reference).toHaveLength(4);
  const half = await recorder.run(5);
  expect(
    half
      .filter((r) => r.recovered)
      .every((r) => r.fill?.qty === 0.3 && r.fill.requested === 5),
  ).toBe(true);
  expect(half.filter((r) => !r.recovered)).toEqual(
    reference.filter((r) => !r.recovered),
  );
  await expect(recorder.run(2)).rejects.toThrow('Sizing changed admission');
});
