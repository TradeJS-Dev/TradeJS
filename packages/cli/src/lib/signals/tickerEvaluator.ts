import { enrichSignalWithBinanceMarketContext } from '@tradejs/node/strategies';
import { logger } from '@tradejs/infra/logger';
import type {
  Connector,
  InstrumentDescriptor,
  Interval,
  MarketUniverse,
  RuntimeStrategyCloseNotification,
  Signal,
} from '@tradejs/types';
import {
  alignSymbolWithBtcReference,
  getClosedCandlesForInterval,
} from '../marketData/windows';
import { buildRuntimeLineage } from '../runtimeLineage';
import { buildRuntimeModeStrategyConfig } from '../runtimeModeConfig';
import {
  buildRuntimeSignalEvaluationId,
  createRuntimeSignalEvaluationBuffer,
} from './evaluations';
import {
  buildSignalsStrategyLifecycleKey,
  type SignalsStrategyLifecycle,
} from './runtimeLifecycle';
import type { StrategyRuntimeConfig } from './runtimeStrategies';
import { recordStrategyReason, type StrategySkipStatsMap } from './skipStats';

type CandleData = Awaited<ReturnType<Connector['kline']>>;

export type SignalsCycleContext = {
  grouped?: ReturnType<typeof import('./groupedEntries').collectGroupedEntries>;
  connectorName: string;
  connector: Connector;
  btcBinanceData: CandleData;
  btcCoinbaseData: CandleData;
  primaryBtcClosedData: CandleData;
  primaryEthClosedData: CandleData;
  primaryEthByTimestamp: ReadonlyMap<number, CandleData[number]>;
  runtimeStrategies: StrategyRuntimeConfig[];
  closedMarkets?: import('./closedMarket').ClosedMarkets;
  matchesStrategySymbol?: (
    strategy: StrategyRuntimeConfig,
    symbol: string,
  ) => boolean;
  strategyStats: StrategySkipStatsMap;
  runtimeCloseNotifications: RuntimeStrategyCloseNotification[];
  lifecycle: SignalsStrategyLifecycle;
  preloadStart: number;
  currentTimestamp: number;
  persistStrategyState: boolean;
  universe: MarketUniverse;
  interval: Interval;
  intervalMs: number;
  accountId?: string;
  deploymentId?: string;
  runtimeScopeUniverse?: MarketUniverse;
  saveRuntimeSignalEvaluation?: ReturnType<
    typeof createRuntimeSignalEvaluationBuffer
  >['save'];
  saveRuntimeSignal?: ReturnType<
    typeof createRuntimeSignalEvaluationBuffer
  >['saveSignal'];
};

export const createSignalsTickerEvaluator =
  ({
    userName,
    makeOrders,
    context,
  }: {
    userName: string;
    makeOrders: boolean;
    context: SignalsCycleContext;
  }) =>
  async (
    symbol: string,
    instrument?: InstrumentDescriptor,
  ): Promise<Signal[]> => {
    const {
      connectorName,
      connector,
      btcBinanceData,
      btcCoinbaseData,
      primaryBtcClosedData,
      primaryEthClosedData,
      primaryEthByTimestamp,
      runtimeStrategies,
      matchesStrategySymbol,
      strategyStats,
      runtimeCloseNotifications,
      lifecycle,
      preloadStart,
      currentTimestamp,
      persistStrategyState,
      universe,
      interval,
      intervalMs,
      accountId,
      deploymentId,
      runtimeScopeUniverse,
      saveRuntimeSignalEvaluation,
      saveRuntimeSignal,
    } = context;
    const cachedData =
      universe === 'crypto' && symbol === 'BTCUSDT'
        ? primaryBtcClosedData
        : universe === 'crypto' && symbol === 'ETHUSDT'
          ? primaryEthClosedData
          : await connector.kline({
              symbol,
              start: preloadStart,
              end: currentTimestamp,
              cacheOnly: true,
              interval,
            });
    const closedData = getClosedCandlesForInterval(
      cachedData,
      currentTimestamp,
      intervalMs,
    );
    const { alignedCoinCandles, alignedBtcCandles } =
      universe === 'crypto'
        ? alignSymbolWithBtcReference(closedData, primaryBtcClosedData)
        : { alignedCoinCandles: closedData, alignedBtcCandles: closedData };
    const alignedEthCandles = alignedCoinCandles
      .map((candle) => primaryEthByTimestamp.get(candle.timestamp))
      .filter((candle): candle is CandleData[number] => Boolean(candle));
    const lastCandle = alignedCoinCandles.at(-1);
    const btcLastCandle = alignedBtcCandles.at(-1);
    const ethLastCandle = lastCandle
      ? primaryEthByTimestamp.get(lastCandle.timestamp)
      : undefined;
    if (!lastCandle || !btcLastCandle) return [];

    const previousData = alignedCoinCandles.slice(0, -1);
    const previousBtcData = alignedBtcCandles.slice(0, -1);
    const previousEthData = alignedEthCandles.filter(
      (candle) => candle.timestamp < lastCandle.timestamp,
    );
    const strategySignals: Signal[] = [];

    for (const runtimeStrategy of runtimeStrategies) {
      if (
        matchesStrategySymbol &&
        !matchesStrategySymbol(runtimeStrategy, symbol)
      ) {
        continue;
      }
      const {
        strategyName,
        strategyRevision,
        deploymentCompositionId,
        controlState,
        strategyPackageVersion,
        strategyDependencyVersions,
        runtimePackageVersion,
        strategyCreator,
        sourceStrategyConfig,
        strategyConfig,
      } = runtimeStrategy;
      const closedMarket = context.closedMarkets
        ?.get(strategyName)
        ?.get(symbol);
      if (
        runtimeStrategy.closedMarket &&
        (!closedMarket ||
          closedMarket.closedAt !== lastCandle.timestamp + intervalMs)
      )
        continue;
      const runtimeIdentity = strategyRevision;
      const runtimeConfig = buildRuntimeModeStrategyConfig({
        strategyConfig,
        env: 'CRON',
        interval,
        makeOrders,
      });
      let dataDecision: import('@tradejs/types').DataDecision | undefined;
      const runtimeLineage = await buildRuntimeLineage({
        ...(runtimeStrategy.dataInputs
          ? { dataInputs: runtimeStrategy.dataInputs }
          : {}),
        strategyRevision,
        deploymentCompositionId,
        strategyPackageVersion,
        strategyDependencyVersions,
        runtimePackageVersion,
        config: { strategyConfig },
      });
      const lifecycleKey = buildSignalsStrategyLifecycleKey({
        connectorName,
        universe: runtimeScopeUniverse,
        accountId,
        deploymentId,
        symbol,
        interval,
        strategyName,
        configId: runtimeIdentity,
      });
      const stats = strategyStats.get(strategyName);
      const initialLengths = [
        previousData.length,
        previousBtcData.length,
        previousEthData.length,
      ];
      let evaluation: Awaited<ReturnType<SignalsStrategyLifecycle['evaluate']>>;
      let deferred: import('@tradejs/types').GroupedEntry | undefined;
      const evaluationStart = performance.now();
      try {
        evaluation = await lifecycle.evaluate({
          key: lifecycleKey,
          timestamp: lastCandle.timestamp,
          config: { runtimeConfig, sourceStrategyConfig },
          btcBinanceData,
          btcCoinbaseData,
          onRuntimeClose: (event) => runtimeCloseNotifications.push(event),
          create: ({
            btcBinanceData: lifecycleBtcBinanceData,
            btcCoinbaseData: lifecycleBtcCoinbaseData,
            onRuntimeClose,
          }) =>
            strategyCreator({
              ...(closedMarket ? { closedMarket } : {}),
              userName,
              connectorName,
              runtimeConfigId: runtimeIdentity,
              strategyRevision,
              entriesPaused: controlState === 'entries_paused',
              runtimeLineage,
              ...(runtimeStrategy.dataInputs
                ? {
                    dataRun: {
                      inputs: runtimeStrategy.dataInputs,
                      snapshot: runtimeStrategy.dataSnapshot,
                      onDecision: (d) => {
                        dataDecision = d;
                      },
                    },
                  }
                : {}),
              runtimeConfigSnapshot: {
                userConfig: sourceStrategyConfig,
              },
              connector,
              symbol,
              ...(runtimeScopeUniverse
                ? {
                    universe,
                    assetClass: instrument?.assetClass,
                    instrument,
                    accountId,
                    deploymentId,
                  }
                : {}),
              data: previousData,
              btcData: universe === 'crypto' ? previousBtcData : [],
              ethData: universe === 'crypto' ? previousEthData : [],
              btcBinanceData: lifecycleBtcBinanceData,
              btcCoinbaseData: lifecycleBtcCoinbaseData,
              config: runtimeConfig,
              ...(persistStrategyState
                ? { sharedStrategyStateKey: lifecycleKey }
                : {}),
              onRuntimeClose,
            }),
          run: (strategy) =>
            context.grouped &&
            lastCandle.timestamp ===
              Math.floor(currentTimestamp / intervalMs) * intervalMs -
                intervalMs
              ? strategy(lastCandle, btcLastCandle, ethLastCandle, (offer) => {
                  deferred = offer;
                })
              : strategy(lastCandle, btcLastCandle, ethLastCandle),
        });
      } finally {
        previousData.length = initialLengths[0];
        previousBtcData.length = initialLengths[1];
        previousEthData.length = initialLengths[2];
      }

      if (evaluation.action === 'duplicate' || evaluation.action === 'stale') {
        continue;
      }
      if (stats) {
        const elapsedMs = performance.now() - evaluationStart;
        stats.evaluated += 1;
        stats.sumMs += elapsedMs;
        stats.maxMs = Math.max(stats.maxMs, elapsedMs);
      }
      if (evaluation.action.startsWith('rebuilt_')) {
        logger.info(
          'Rebuilt signals strategy state (%s): %s %s',
          evaluation.action.slice('rebuilt_'.length),
          strategyName,
          symbol,
        );
      }
      const signal = evaluation.result;
      if (!signal || typeof signal === 'string') {
        const reason =
          typeof signal === 'string' && signal.trim() ? signal : 'NO_SIGNAL';
        if (typeof signal === 'string') {
          recordStrategyReason(strategyStats, strategyName, signal, 'core');
        }
        await saveRuntimeSignalEvaluation?.({
          evaluationId: buildRuntimeSignalEvaluationId({
            strategyName,
            symbol,
            timestamp: lastCandle.timestamp,
            runtimeConfigId: runtimeIdentity,
            strategyRevision,
            deploymentId,
            accountId,
          }),
          userName,
          strategy: strategyName,
          runtimeConfigId: runtimeIdentity,
          strategyRevision,
          runtimeLineage,
          ...(dataDecision ? { dataDecision } : {}),
          symbol,
          interval,
          universe,
          assetClass: instrument?.assetClass,
          accountId,
          deploymentId,
          policyProfileId: runtimeConfig.POLICY_PROFILE_ID,
          timestamp: lastCandle.timestamp,
          evaluatedAt: Date.now(),
          status: 'skip',
          reason,
        });
        continue;
      }

      const finish = async (outcome?: string | Signal) => {
        if (typeof outcome === 'string') {
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = outcome;
        }
        if (stats) stats.signals += 1;
        signal.runtimeConfigId = runtimeIdentity;
        signal.strategyRevision = strategyRevision;
        signal.runtimeLineage = runtimeLineage;
        signal.deploymentId = deploymentId;
        signal.accountId = accountId;
        const signalRuntimeIdentity = [
          ...(deploymentId
            ? [deploymentId, accountId ?? 'default-account']
            : []),
          strategyRevision,
        ].join(':');
        if (
          signalRuntimeIdentity &&
          !signal.signalId.endsWith(`:${signalRuntimeIdentity}`)
        ) {
          signal.signalId = `${signal.signalId}:${signalRuntimeIdentity}`;
        }
        await enrichSignalWithBinanceMarketContext({ signal, env: 'CRON' });
        if (
          signal.orderStatus === 'skipped' &&
          typeof signal.orderSkipReason === 'string' &&
          signal.orderSkipReason.trim()
        ) {
          recordStrategyReason(
            strategyStats,
            strategyName,
            signal.orderSkipReason,
            'runtime',
          );
        }
        if (!deferred) strategySignals.push(signal);
        saveRuntimeSignal?.(userName, signal);
        await saveRuntimeSignalEvaluation?.({
          evaluationId: buildRuntimeSignalEvaluationId({
            strategyName,
            symbol,
            timestamp: lastCandle.timestamp,
            runtimeConfigId: runtimeIdentity,
            strategyRevision,
            deploymentId,
            accountId,
          }),
          userName,
          strategy: strategyName,
          runtimeConfigId: runtimeIdentity,
          strategyRevision,
          runtimeLineage,
          ...(dataDecision ? { dataDecision } : {}),
          symbol,
          interval,
          universe,
          assetClass: instrument?.assetClass,
          accountId,
          deploymentId,
          policyProfileId: signal.policyProfileId,
          timestamp: lastCandle.timestamp,
          evaluatedAt: Date.now(),
          status: 'signal',
          reason: signal.orderSkipReason || signal.orderStatus || 'SIGNAL',
          signalId: signal.signalId,
          direction: signal.direction,
          orderStatus: signal.orderStatus,
          orderSkipReason: signal.orderSkipReason,
          ...(signal.aiAnalysis ? { aiAnalysis: signal.aiAnalysis } : {}),
          ...(signal.assessment ? { assessment: signal.assessment } : {}),
          ...(signal.allocatorDecision
            ? { allocatorDecision: signal.allocatorDecision }
            : {}),
          ...(signal.riskDecision ? { riskDecision: signal.riskDecision } : {}),
          ...(signal.ml ? { ml: signal.ml } : {}),
        });
        logger.info('Signal found %s by strategy %s', symbol, strategyName);
      };
      if (context.grouped && deferred) {
        strategySignals.push(signal);
        context.grouped.add(
          JSON.stringify([
            strategyName,
            strategyRevision,
            lastCandle.timestamp,
          ]),
          { offer: deferred, finish },
        );
      } else await finish();
    }

    return strategySignals;
  };
