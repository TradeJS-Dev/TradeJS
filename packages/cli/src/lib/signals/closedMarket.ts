import { runWithConcurrency } from '@tradejs/core/async';
import type {
  ClosedMarketDecision,
  ClosedMarketSelector,
  InstrumentDescriptor,
  Interval,
  KlineChartData,
  MarketUniverse,
  RuntimeTradeRecord,
} from '@tradejs/types';
import { isActiveTradeInScope } from './configuredScopes';
import type { StrategyRuntimeConfig } from './runtimeStrategies';

// Production passes --chunk 1/1 explicitly. Only a genuine subset breaks ranks.
export const isPartialMarket = (
  options: Pick<
    import('./runner').SignalsRunnerConfig,
    'tickers' | 'exclude' | 'chunk' | 'tickersLimit'
  >,
  deploymentTickers?: readonly string[],
) =>
  Boolean(
    options.tickers ||
      options.exclude ||
      (options.chunk && options.chunk !== '1/1') ||
      options.tickersLimit ||
      deploymentTickers?.length,
  );

export type ClosedMarkets = Map<string, Map<string, ClosedMarketDecision>>;

interface MarketCycle {
  strategies: readonly Pick<
    StrategyRuntimeConfig,
    'strategyName' | 'enabled' | 'closedMarket' | 'selection' | 'controlState'
  >[];
  instruments: ReadonlyMap<string, InstrumentDescriptor>;
  trades: RuntimeTradeRecord[];
  deploymentId: string;
  accountId?: string;
  universe: MarketUniverse;
  interval: Interval;
  intervalMs: number;
  closedAt: number;
  partial: boolean;
  concurrency: number;
  load(options: {
    symbol: string;
    interval: Interval;
    start: number;
    end: number;
    cacheOnly: true;
    silent: true;
  }): Promise<KlineChartData>;
  onError(name: string, reason: string): void;
}

async function screen(cycle: MarketCycle, selector: ClosedMarketSelector) {
  const { closedAt, intervalMs, interval, instruments, concurrency } = cycle;
  const { lookbackBars, everyBars } = selector;
  if (
    !Number.isSafeInteger(lookbackBars) ||
    lookbackBars < 1 ||
    lookbackBars > 1000 ||
    !Number.isSafeInteger(everyBars) ||
    everyBars < 1
  )
    throw new Error('Invalid closed market window');
  if (closedAt % (intervalMs * everyBars)) return null;
  const start = closedAt - lookbackBars * intervalMs;
  const eligible = [...instruments.values()].filter((instrument) =>
    selector.includes(instrument),
  );
  const rows: Array<
    Parameters<ClosedMarketSelector['select']>[0]['rows'][number]
  > = [];
  await runWithConcurrency(eligible, concurrency, async (instrument) => {
    const { symbol } = instrument;
    const data = await cycle.load({
      symbol,
      interval,
      start,
      end: closedAt - 1,
      cacheOnly: true,
      silent: true,
    });
    const candles = data.filter(
      (bar) => bar.timestamp >= start && bar.timestamp + intervalMs <= closedAt,
    );
    if (
      candles.length > lookbackBars ||
      candles.some(
        (bar, i) =>
          bar.timestamp % intervalMs !== 0 ||
          (i > 0 && bar.timestamp <= candles[i - 1].timestamp),
      )
    )
      throw new Error('Invalid closed candles for ' + symbol);
    rows.push({ instrument, candles });
  });
  rows.sort((a, b) => a.instrument.symbol.localeCompare(b.instrument.symbol));
  const selected = await selector.select({ closedAt, intervalMs, rows });
  if (!selected) return null;
  const { symbol, features } = selected;
  if (
    !Object.values(features).every(Number.isFinite) ||
    rows.find((row) => row.instrument.symbol === symbol)?.candles.at(-1)
      ?.timestamp !==
      closedAt - intervalMs
  )
    throw new Error('Invalid closed market selection');
  return { kind: 'selected', symbol, features, closedAt } as const;
}

// A failed screen only suppresses fresh entries. Owned positions must still
// reach the core, including when paused or outside the screening cadence.
export async function prepareClosedMarkets(
  cycle: MarketCycle,
): Promise<ClosedMarkets> {
  const markets: ClosedMarkets = new Map();
  for (const strategy of cycle.strategies) {
    const { strategyName, closedMarket } = strategy;
    if (!strategy.enabled || !closedMarket) continue;
    const decisions = new Map<string, ClosedMarketDecision>();
    markets.set(strategyName, decisions);
    for (const trade of cycle.trades) {
      if (
        trade.strategy !== strategyName ||
        !isActiveTradeInScope({ ...cycle, trade })
      )
        continue;
      const { symbol, direction, entryTimestamp, signalTimestamp } = trade;
      decisions.set(symbol, {
        kind: 'active',
        closedAt: cycle.closedAt,
        symbol,
        direction,
        entryTimestamp,
        signalTimestamp: signalTimestamp ?? null,
      });
    }
    if (
      decisions.size ||
      cycle.partial ||
      strategy.selection ||
      strategy.controlState !== 'active'
    )
      continue;
    try {
      const selected = await screen(cycle, closedMarket);
      if (selected) decisions.set(selected.symbol, selected);
    } catch (error) {
      cycle.onError(
        strategyName,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return markets;
}
