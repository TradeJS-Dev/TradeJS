import type {
  ClosedMarketSelector,
  InstrumentDescriptor,
  RuntimeTradeRecord,
} from '@tradejs/types';
import {
  isPartialMarket,
  prepareClosedMarkets,
} from '../lib/signals/closedMarket';

const intervalMs = 900000;
const closedAt = intervalMs * 120;
const bar = (ago: number) => ({
  dt: '',
  timestamp: closedAt - ago * intervalMs,
  open: 10,
  close: 10,
  low: 10,
  high: 10,
  volume: 1,
  turnover: 10,
});
const instrument = (symbol: string): InstrumentDescriptor => ({
  provider: 'bybit',
  universe: 'crypto',
  assetClass: 'crypto',
  symbol,
  status: 'trading',
  kind: 'perpetual',
});
const active: RuntimeTradeRecord = {
  orderId: '1',
  strategy: 'Rotation',
  accountId: 'one',
  deploymentId: 'test',
  interval: '15',
  status: 'active',
  direction: 'LONG',
  symbol: 'BUSDT',
  entryPrice: 10,
  qty: 1,
  entryTimestamp: closedAt - intervalMs * 6,
  signalTimestamp: closedAt - intervalMs * 7,
};

function fixture() {
  const selector: ClosedMarketSelector = {
    includes: (i) => i.symbol.endsWith('USDT'),
    lookbackBars: 2,
    everyBars: 4,
    select: async ({ rows }) => ({
      symbol: rows[0].instrument.symbol,
      features: {
        bars: rows[0].candles.length,
        latest: rows[0].candles.at(-1)!.timestamp,
        total: rows.length,
      },
    }),
  };
  const strategy = {
    strategyName: 'Rotation',
    enabled: true,
    controlState: 'active' as const,
    closedMarket: selector,
  };
  const load = jest.fn(async () => [bar(3), bar(2), bar(1), bar(0), bar(-1)]);
  return {
    selector,
    load,
    strategy,
    cycle: {
      strategies: [strategy],
      deploymentId: 'test',
      accountId: 'one',
      trades: [],
      interval: '15' as const,
      intervalMs,
      closedAt,
      universe: 'crypto' as const,
      partial: false,
      concurrency: 2,
      instruments: new Map(
        ['BUSDT', 'AUSDT', 'AUSDC'].map((s) => [s, instrument(s)]),
      ),
      load,
      onError: jest.fn(),
    },
  };
}

it('delivers only one current selection from a bounded, sorted, closed snapshot', async () => {
  const { cycle, load } = fixture();
  const result = await prepareClosedMarkets({
    ...cycle,
    trades: [
      { ...active, accountId: 'two' },
      { ...active, deploymentId: 'elsewhere' },
      { ...active, strategy: 'Unrelated' },
    ],
  });
  expect(load).toHaveBeenCalledTimes(2);
  expect(load).toHaveBeenCalledWith({
    interval: '15',
    symbol: 'AUSDT',
    start: closedAt - 2 * intervalMs,
    end: closedAt - 1,
    cacheOnly: true,
    silent: true,
  });
  expect([...result.get('Rotation')!.values()]).toEqual([
    {
      kind: 'selected',
      symbol: 'AUSDT',
      closedAt,
      features: { bars: 2, latest: closedAt - intervalMs, total: 2 },
    },
  ]);
});
it('keeps owned exits during pause and bypasses new entries on a busy account for this strategy', async () => {
  const { cycle, strategy, load } = fixture();
  for (const controlState of ['entries_paused', 'active'] as const) {
    const markets = await prepareClosedMarkets({
      ...cycle,
      strategies: [{ ...strategy, controlState }],
      trades: [active],
    });
    expect([...markets.get('Rotation')!.values()]).toEqual([
      {
        kind: 'active',
        symbol: 'BUSDT',
        closedAt,
        direction: 'LONG',
        entryTimestamp: active.entryTimestamp,
        signalTimestamp: active.signalTimestamp,
      },
    ]);
  }
  expect(load).not.toHaveBeenCalled();
});
it('does no extra work for ordinary, partial, off-cycle, paused or disabled runs', async () => {
  const { cycle, strategy, load } = fixture();
  for (const options of [
    { partial: true },
    { closedAt: closedAt - intervalMs },
    { strategies: [{ ...strategy, enabled: false }] },
    { strategies: [{ ...strategy, closedMarket: undefined }] },
    { strategies: [{ ...strategy, controlState: 'entries_paused' as const }] },
    { strategies: [{ ...strategy, selection: { tickers: ['AUSDT'] } }] },
  ]) {
    const markets = await prepareClosedMarkets({ ...cycle, ...options });
    expect(markets.get('Rotation')?.size ?? 0).toBe(0);
  }
  expect(load).not.toHaveBeenCalled();
});
it('isolates malformed, stale and failed screens without suppressing a different selector', async () => {
  const { cycle, selector, strategy } = fixture();
  const changed = (closedMarket: ClosedMarketSelector) => ({
    ...strategy,
    closedMarket,
  });
  const good = { ...strategy, strategyName: 'Other' };
  for (const bad of [
    { ...selector, lookbackBars: 0 },
    {
      ...selector,
      select: async () => ({ symbol: 'AUSDT', features: { x: NaN } }),
    },
    { ...selector, select: async () => ({ symbol: 'ZUSDT', features: {} }) },
    {
      ...selector,
      select: async () => {
        throw new Error('incomplete');
      },
    },
  ]) {
    const markets = await prepareClosedMarkets({
      ...cycle,
      strategies: [changed(bad), good],
    });
    expect(markets.get('Rotation')!.size).toBe(0);
    expect(markets.get('Other')!.size).toBe(1);
  }
  for (const values of [[bar(2)], [bar(1), bar(1)]]) {
    const markets = await prepareClosedMarkets({
      ...cycle,
      load: async () => values,
    });
    expect(markets.get('Rotation')!.size).toBe(0);
  }
  expect(cycle.onError).toHaveBeenCalledTimes(6);
});

it('allows the production daemon full chunk but never ranks a filtered market', () => {
  expect(isPartialMarket({})).toBe(false);
  expect(isPartialMarket({ chunk: '1/1' })).toBe(false);
  for (const opts of [
    { chunk: '1/2' },
    { chunk: '2/2' },
    { chunk: '1/1', tickersLimit: 500 },
    { tickers: 'AUSDT' },
    { exclude: 'AUSDT' },
  ])
    expect(isPartialMarket(opts)).toBe(true);
  expect(isPartialMarket({ chunk: '1/1' }, ['AUSDT'])).toBe(true);
});
