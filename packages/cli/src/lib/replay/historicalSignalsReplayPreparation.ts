import { intervalToMs } from '@tradejs/core/data';
import type {
  Interval,
  KlineChartData,
  KlineChartItem,
  RuntimeLineage,
  RuntimeStrategySelection,
  Signal,
  StrategyConfig,
  StrategyCreator,
} from '@tradejs/types';
import type { PreparedRunEnvironment } from '../runEnvironment';
import { buildReplayStrategyConfig } from './support';
import type { PortfolioReplayConnector } from './portfolioReplayConnector';
import {
  alignSymbolWithBtcReference,
  splitCandlesForReplayWindow,
} from '../marketData/windows';

export type ReplayRuntimeStrategy = {
  dataInputs?: RuntimeLineage['dataInputs'];
  dataSnapshot?: import('@tradejs/types').DataSnapshot | null;
  evidenceRuns?: Map<string, import('@tradejs/types').DataRun>;
  strategyName: string;
  strategyRevision: string;
  deploymentCompositionId: string;
  strategyPackage: string;
  strategyPackageVersion: string;
  strategyDependencyVersions: Record<string, string>;
  runtimePackageVersion: string;
  strategyCreator: StrategyCreator;
  strategyConfig: StrategyConfig;
  selection?: RuntimeStrategySelection;
  strategyResults: Record<
    string,
    { config?: Record<string, unknown> | null } | undefined
  >;
};

export type ReplayRuntimeLineageRecord = {
  strategy: string;
  symbol: string;
  deploymentId?: string;
  accountId?: string;
  lineage: RuntimeLineage;
};

type SymbolPreparedData = {
  prevData: KlineChartData;
  btcPrevData: KlineChartData;
  ethPrevData: KlineChartData;
  replayData: KlineChartData;
  btcReplayData: KlineChartData;
  ethReplayData: KlineChartData;
  btcBinancePrevData: KlineChartData;
  btcCoinbasePrevData: KlineChartData;
};

export type SymbolReplayRuntime = {
  symbol: string;
  timestampOffsetMs?: number;
  advanceMarket?: boolean;
  signalCutoff?: number;
  replayData: KlineChartData;
  btcReplayData: KlineChartData;
  ethReplayData: KlineChartData;
  currentIndex: number;
  strategies: Array<{
    strategyName: string;
    strategyConfig: StrategyConfig;
    runtimeLineage: RuntimeLineage;
    run: (
      candle: KlineChartItem,
      btcCandle: KlineChartItem,
      ethCandle?: KlineChartItem,
    ) => Promise<Signal | string | undefined>;
  }>;
};

export type HistoricalReplayPlan = {
  symbolRuntimes: SymbolReplayRuntime[];
  orderedTimestamps: number[];
  sharedReplayKeyPrefixes: string[];
  runtimeLineages: ReplayRuntimeLineageRecord[];
  delistingsByTime?: ReadonlyMap<number, readonly string[]>;
};

export type HistoricalReplayPreparationContext = {
  userName: string;
  projectRoot: string;
  preparedRun: PreparedRunEnvironment;
  delistings?: ReadonlyMap<string, number>;
  interval: Interval;
  connectorName: string;
  replayConnector: PortfolioReplayConnector;
  strategies: ReplayRuntimeStrategy[];
  references: {
    btcMarketData: KlineChartData;
    ethMarketData: KlineChartData;
    btcBinanceData: KlineChartData;
    btcCoinbaseData: KlineChartData;
  };
};

export type HistoricalReplayCacheAdapters = {
  releaseIndicatorsCache(keyPrefix: string): void;
  releaseReplayCache(keyPrefix: string): void;
};

export type HistoricalReplayPreparationAdapters =
  HistoricalReplayCacheAdapters & {
    sampleMemory?: (phase: string, counts: Record<string, number>) => void;
    progress: {
      tick(tokens: { skipped: string; symbol: string }): void;
    };
    display: {
      skipped(value: number): string;
      symbol(value: string): string;
    };
    buildLineage(params: {
      dataInputs?: RuntimeLineage['dataInputs'];
      projectRoot: string;
      strategyName: string;
      strategyRevision: string;
      deploymentCompositionId: string;
      strategyPackageVersion: string;
      strategyDependencyVersions: Record<string, string>;
      runtimePackageVersion: string;
      config: {
        configId: string;
        strategyConfig: StrategyConfig;
        symbolResultConfig: Record<string, unknown> | null;
      };
      runContext: {
        connectorName: string;
        interval: string;
        universe: string | null;
      };
    }): Promise<RuntimeLineage>;
  };

const buildPreparedData = ({
  data,
  btcData,
  ethData,
  btcBinanceData,
  btcCoinbaseData,
  start,
  preloadStart,
}: {
  data: KlineChartData;
  btcData: KlineChartData;
  ethData: KlineChartData;
  btcBinanceData: KlineChartData;
  btcCoinbaseData: KlineChartData;
  start: number;
  preloadStart: number;
}): SymbolPreparedData => {
  const { prevData: prevDataRaw, replayData: replayDataRaw } =
    splitCandlesForReplayWindow(data, start, preloadStart);
  const { prevData: btcPrevDataRaw, replayData: btcReplayDataRaw } =
    splitCandlesForReplayWindow(btcData, start, preloadStart);
  const { prevData: ethPrevDataRaw, replayData: ethReplayDataRaw } =
    splitCandlesForReplayWindow(ethData, start, preloadStart);
  const { prevData: btcBinancePrevDataRaw } = splitCandlesForReplayWindow(
    btcBinanceData,
    start,
    preloadStart,
  );
  const { prevData: btcCoinbasePrevDataRaw } = splitCandlesForReplayWindow(
    btcCoinbaseData,
    start,
    preloadStart,
  );

  const { alignedCoinCandles: prevData, alignedBtcCandles: btcPrevData } =
    alignSymbolWithBtcReference(prevDataRaw, btcPrevDataRaw);
  const { alignedCoinCandles: replayData, alignedBtcCandles: btcReplayData } =
    alignSymbolWithBtcReference(replayDataRaw, btcReplayDataRaw);
  const { alignedBtcCandles: ethPrevData } = alignSymbolWithBtcReference(
    prevData,
    ethPrevDataRaw,
  );
  const { alignedBtcCandles: ethReplayData } = alignSymbolWithBtcReference(
    replayData,
    ethReplayDataRaw,
  );
  const { alignedBtcCandles: btcBinancePrevData } = alignSymbolWithBtcReference(
    prevDataRaw,
    btcBinancePrevDataRaw,
  );
  const { alignedBtcCandles: btcCoinbasePrevData } =
    alignSymbolWithBtcReference(prevDataRaw, btcCoinbasePrevDataRaw);

  return {
    prevData,
    btcPrevData,
    ethPrevData,
    replayData,
    btcReplayData,
    ethReplayData,
    btcBinancePrevData,
    btcCoinbasePrevData,
  };
};

const strategyIncludesSymbol = (
  strategy: Pick<ReplayRuntimeStrategy, 'selection'>,
  symbol: string,
) => {
  const tickers = strategy.selection?.tickers;
  if (!tickers) return true;
  const normalizedSymbol = symbol.trim().toUpperCase();
  return tickers.some(
    (ticker) => ticker.trim().toUpperCase() === normalizedSymbol,
  );
};

const buildSymbolSharedReplayKey = ({
  userName,
  connectorName,
  interval,
  symbol,
  start,
  end,
}: {
  userName: string;
  connectorName: string;
  interval: Interval;
  symbol: string;
  start: number;
  end: number;
}) =>
  ['replay', userName, connectorName, symbol, interval, start, end].join(':');

export const resolveHistoricalReplayIntervals = (
  baseInterval: Interval,
  strategyIntervals: Array<string | undefined>,
): Interval[] => {
  const intervals = [
    ...new Set(
      strategyIntervals.map((value) => {
        if (
          !value ||
          !Number.isFinite(intervalToMs(value as Interval)) ||
          intervalToMs(value as Interval) <= 0
        )
          throw new Error(`Invalid replay strategy interval: ${value}`);
        return value as Interval;
      }),
    ),
  ].sort((a, b) => intervalToMs(a) - intervalToMs(b));
  if (intervals.length > 1 && intervals.includes('M')) {
    throw new Error('Mixed replay does not support calendar intervals');
  }
  const baseMs = intervalToMs(baseInterval);
  if (
    intervals.some(
      (value) =>
        intervalToMs(value) < baseMs || intervalToMs(value) % baseMs !== 0,
    )
  ) {
    throw new Error(
      'Replay strategy intervals must be multiples of the base timeframe',
    );
  }
  if (!intervals.length || !intervals.includes(baseInterval)) {
    throw new Error(
      'Replay base timeframe must match an active strategy interval',
    );
  }
  return intervals;
};

/** Prepare native candle streams but execute them on one shared base clock. */
export const prepareMultiIntervalHistoricalReplay = async (
  context: HistoricalReplayPreparationContext,
  adapters: HistoricalReplayPreparationAdapters,
  loadReferences: (
    interval: Interval,
    preparedRun: PreparedRunEnvironment,
  ) => Promise<HistoricalReplayPreparationContext['references']>,
): Promise<HistoricalReplayPlan> => {
  const intervals = resolveHistoricalReplayIntervals(
    context.interval,
    context.strategies.map((s) => s.strategyConfig.INTERVAL),
  );
  const baseMs = intervalToMs(context.interval);
  const delistingsByTime = new Map<number, string[]>();
  const plan: HistoricalReplayPlan = {
    symbolRuntimes: [],
    orderedTimestamps: [],
    sharedReplayKeyPrefixes: [],
    runtimeLineages: [],
    delistingsByTime,
  };
  const timestamps = new Set<number>();
  const symbolsRequiringBaseCoverage = new Set<string>();
  for (const symbol of context.preparedRun.tickers) {
    const delistedAt = context.delistings?.get(symbol);
    if (delistedAt == null || delistedAt > context.preparedRun.window.end + 1) {
      continue;
    }
    // Expire the symbol even if a hook tries to trade it outside its strategy selection.
    const timestamp = Math.max(context.preparedRun.window.start, delistedAt);
    const symbols = delistingsByTime.get(timestamp) ?? [];
    symbols.push(symbol);
    delistingsByTime.set(timestamp, symbols);
    timestamps.add(timestamp);
    if (
      context.strategies.some((strategy) =>
        strategyIncludesSymbol(strategy, symbol),
      )
    ) {
      symbolsRequiringBaseCoverage.add(symbol);
    }
  }
  const baseRuntimes = new Map<string, SymbolReplayRuntime>();
  try {
    for (const interval of intervals) {
      const offset = intervalToMs(interval) - baseMs;
      // Partition by the shared execution clock, retaining native candle timestamps.
      const nativeRun: PreparedRunEnvironment = {
        ...context.preparedRun,
        preloadStart: context.preparedRun.preloadStart - offset,
        window: {
          ...context.preparedRun.window,
          start: context.preparedRun.window.start - offset,
          end: context.preparedRun.window.end - offset,
        },
      };
      const part = await prepareHistoricalReplay(
        {
          ...context,
          interval,
          preparedRun: nativeRun,
          strategies: context.strategies.filter(
            (strategy) => strategy.strategyConfig.INTERVAL === interval,
          ),
          references:
            interval === context.interval
              ? context.references
              : await loadReferences(interval, nativeRun),
        },
        adapters,
      );
      // Own these resources before any validation that may reject this part.
      plan.sharedReplayKeyPrefixes.push(...part.sharedReplayKeyPrefixes);
      plan.runtimeLineages.push(...part.runtimeLineages);
      for (const runtime of part.symbolRuntimes) {
        if (interval === context.interval) {
          baseRuntimes.set(runtime.symbol, runtime);
        } else if (runtime.strategies.length) {
          symbolsRequiringBaseCoverage.add(runtime.symbol);
        }
        runtime.timestampOffsetMs = offset;
        runtime.advanceMarket = interval === context.interval;
        plan.symbolRuntimes.push(runtime);
      }
      for (const timestamp of part.orderedTimestamps) {
        const scheduled = timestamp + offset;
        if (
          scheduled >= context.preparedRun.window.start &&
          scheduled <= context.preparedRun.window.end
        )
          timestamps.add(scheduled);
      }
    }
    for (const symbol of symbolsRequiringBaseCoverage) {
      assertBaseReplayCoverage(
        baseRuntimes.get(symbol),
        symbol,
        context.preparedRun.window,
        baseMs,
        context.delistings?.get(symbol),
      );
    }
    plan.orderedTimestamps = [...timestamps].sort((a, b) => a - b);
    return plan;
  } catch (error) {
    releaseHistoricalReplayCaches(plan, adapters);
    throw error;
  }
};

const assertBaseReplayCoverage = (
  runtime: SymbolReplayRuntime | undefined,
  symbol: string,
  window: PreparedRunEnvironment['window'],
  baseMs: number,
  delistedAt = Infinity,
) => {
  const end = Math.min(window.end, delistedAt - baseMs);
  let index = 0;
  for (
    let timestamp = Math.ceil(window.start / baseMs) * baseMs;
    timestamp <= end;
    timestamp += baseMs
  ) {
    if (runtime?.replayData[index]?.timestamp !== timestamp) {
      throw new Error(`Missing base replay candle: ${symbol} at ${timestamp}`);
    }
    index += 1;
  }
};

export const prepareHistoricalReplay = async (
  context: HistoricalReplayPreparationContext,
  adapters: HistoricalReplayPreparationAdapters,
): Promise<HistoricalReplayPlan> => {
  const {
    userName,
    projectRoot,
    preparedRun,
    interval,
    connectorName,
    replayConnector,
    strategies,
    references,
  } = context;
  const symbolRuntimes: SymbolReplayRuntime[] = [];
  const orderedTimestamps = new Set<number>();
  const sharedReplayKeyPrefixes: string[] = [];
  const runtimeLineages: ReplayRuntimeLineageRecord[] = [];
  let skippedSymbols = 0;
  const intervalMs = intervalToMs(interval);

  try {
    for (const symbol of preparedRun.tickers) {
      const delistedAt = context.delistings?.get(symbol);
      const end = Math.min(
        preparedRun.window.end,
        (delistedAt ?? Infinity) - intervalMs,
      );
      if (end < preparedRun.window.start) continue;

      const data = await preparedRun.marketConnector.kline({
        symbol,
        start: preparedRun.preloadStart,
        end,
        cacheOnly: true,
        interval,
      });
      if (symbolRuntimes.length % 50 === 0)
        adapters.sampleMemory?.('history:loaded', {
          symbols: symbolRuntimes.length + 1,
          candles: data.length,
        });
      const preparedData = buildPreparedData({
        data:
          delistedAt == null
            ? data
            : data.filter(
                (candle) => candle.timestamp + intervalMs <= delistedAt,
              ),
        btcData: references.btcMarketData,
        ethData: references.ethMarketData,
        btcBinanceData: references.btcBinanceData,
        btcCoinbaseData: references.btcCoinbaseData,
        start: preparedRun.window.start,
        preloadStart: preparedRun.preloadStart,
      });

      if (
        !preparedData.replayData.length ||
        !preparedData.btcReplayData.length
      ) {
        skippedSymbols += 1;
        adapters.progress.tick({
          skipped: adapters.display.skipped(skippedSymbols),
          symbol: adapters.display.symbol(symbol),
        });
        continue;
      }

      const sharedIndicatorsReplayKey = buildSymbolSharedReplayKey({
        userName,
        connectorName,
        interval,
        symbol,
        start: preparedRun.window.start,
        end,
      });
      sharedReplayKeyPrefixes.push(sharedIndicatorsReplayKey);

      const initializedStrategies = await Promise.allSettled(
        strategies
          .filter((strategy) => strategyIncludesSymbol(strategy, symbol))
          .map(async (strategy) => {
            const replayStrategyConfig = buildReplayStrategyConfig({
              strategyConfig: strategy.strategyConfig,
              interval,
            });
            const dataRun =
              strategy.evidenceRuns?.get(symbol) ??
              (strategy.dataInputs
                ? {
                    inputs: strategy.dataInputs,
                    snapshot: strategy.dataSnapshot,
                  }
                : undefined);
            if (strategy.evidenceRuns && !strategy.evidenceRuns.has(symbol))
              throw Error('Missing provider evidence for ' + symbol);
            const runtimeLineage = await adapters.buildLineage({
              ...(strategy.dataInputs
                ? { dataInputs: strategy.dataInputs }
                : {}),
              projectRoot,
              strategyName: strategy.strategyName,
              strategyRevision: strategy.strategyRevision,
              deploymentCompositionId: strategy.deploymentCompositionId,
              strategyPackageVersion: strategy.strategyPackageVersion,
              strategyDependencyVersions: strategy.strategyDependencyVersions,
              runtimePackageVersion: strategy.runtimePackageVersion,
              config: {
                configId: strategy.strategyRevision,
                strategyConfig: strategy.strategyConfig,
                symbolResultConfig:
                  strategy.strategyResults?.[symbol]?.config ?? null,
              },
              runContext: {
                connectorName: connectorName.toLowerCase(),
                interval: String(interval),
                universe: preparedRun.universe ?? null,
              },
            });
            runtimeLineages.push({
              strategy: strategy.strategyName,
              symbol,
              ...(preparedRun.deploymentId
                ? { deploymentId: preparedRun.deploymentId }
                : {}),
              ...(preparedRun.accountId
                ? { accountId: preparedRun.accountId }
                : {}),
              lineage: runtimeLineage,
            });

            return {
              strategyName: strategy.strategyName,
              strategyConfig: strategy.strategyConfig,
              runtimeLineage,
              run: await strategy.strategyCreator({
                userName,
                connectorName,
                runtimeConfigId: strategy.strategyRevision,
                strategyRevision: strategy.strategyRevision,
                runtimeLineage,
                ...(dataRun ? { dataRun } : {}),
                universe: preparedRun.universe,
                accountId: preparedRun.accountId,
                deploymentId: preparedRun.deploymentId,
                runtimeConfigSnapshot: {
                  userConfig: replayStrategyConfig,
                },
                config: replayStrategyConfig,
                symbol,
                data: preparedData.prevData,
                btcData: preparedData.btcPrevData,
                ethData: preparedData.ethPrevData,
                btcBinanceData: preparedData.btcBinancePrevData,
                btcCoinbaseData: preparedData.btcCoinbasePrevData,
                connector: replayConnector,
                sharedIndicatorsReplayKey,
              }),
            };
          }),
      );

      const strategiesForSymbol = initializedStrategies.map((result) => {
        if (result.status === 'rejected') throw result.reason;
        return result.value;
      });

      const symbolRuntime: SymbolReplayRuntime = {
        symbol,
        signalCutoff: delistedAt == null ? undefined : delistedAt - intervalMs,
        replayData: preparedData.replayData,
        btcReplayData: preparedData.btcReplayData,
        ethReplayData: preparedData.ethReplayData,
        currentIndex: 0,
        strategies: strategiesForSymbol,
      };
      symbolRuntimes.push(symbolRuntime);
      if (
        symbolRuntimes.length % 50 === 0 ||
        symbol === preparedRun.tickers.at(-1)
      )
        adapters.sampleMemory?.('strategies:initializing', {
          symbols: symbolRuntimes.length,
          strategiesPerSymbol: strategiesForSymbol.length,
        });
      adapters.progress.tick({
        skipped: adapters.display.skipped(skippedSymbols),
        symbol: adapters.display.symbol(symbol),
      });

      for (const candle of preparedData.replayData) {
        orderedTimestamps.add(candle.timestamp);
      }
    }

    return {
      symbolRuntimes,
      orderedTimestamps: [...orderedTimestamps].sort(
        (left, right) => left - right,
      ),
      sharedReplayKeyPrefixes,
      runtimeLineages,
    };
  } catch (error) {
    releaseHistoricalReplayCaches({ sharedReplayKeyPrefixes }, adapters);
    throw error;
  }
};

/** Runtime closures retain warmup history; results only need timestamps and lineage. */
export const releaseHistoricalReplayPlan = (plan: HistoricalReplayPlan) => {
  plan.symbolRuntimes.length = 0;
  plan.sharedReplayKeyPrefixes.length = 0;
};

export const releaseHistoricalReplayCaches = (
  plan: Pick<HistoricalReplayPlan, 'sharedReplayKeyPrefixes'>,
  adapters: HistoricalReplayCacheAdapters,
) => {
  for (const keyPrefix of plan.sharedReplayKeyPrefixes) {
    adapters.releaseIndicatorsCache(keyPrefix);
    adapters.releaseReplayCache(keyPrefix);
  }
};
