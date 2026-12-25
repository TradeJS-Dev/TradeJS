import { createHash } from 'node:crypto';
import { portfolioStateStorage } from '@tradejs/infra/redis';
import ProgressBar from 'progress';
import _ from 'lodash';
import chalk from 'chalk';
import {
  getConnectorCreatorByName,
  resolveConnectorName,
  DEFAULT_CONNECTOR_NAME,
} from '@tradejs/node/connectors';
import {
  getTickers,
  loadTradejsConfig,
  makeScreenshots,
  sendRuntimeCloseNotificationsToTG,
  sendTextToTG,
  sendToTG,
} from '@tradejs/node/cli';
import { runWithConcurrency } from '@tradejs/core/async';
import {
  mapAiRuntimeFromConfig,
  releaseStrategyReplayCache,
} from '@tradejs/core/strategies';
import type {
  TradejsConfigAfterSignalsHookContext,
  TradejsConfigHooks,
} from '@tradejs/core/config';
import { SIGNALS_CLI_PRELOAD_DAYS } from '@tradejs/core/constants';
import { getTimestamp } from '@tradejs/core/time';
import { logger } from '@tradejs/infra/logger';
import { observeRuntimeDeploymentComposition } from '@tradejs/infra/runtimeDeploymentEvents';
import { saveRuntimeDeploymentHeartbeat } from '@tradejs/infra/runtimeHeartbeats';
import {
  entryLifecycleEnabled,
  createEntryLifecycleReconciler,
} from '@tradejs/node/diagnostics';
import { getRuntimeDeployment } from '@tradejs/node/runtimeStrategies';
import {
  Connector,
  ConnectorCreator,
  Interval,
  MarketUniverse,
  RuntimeDeployment,
  RuntimeStrategySelection,
  RuntimeStrategyCloseNotification,
  Signal,
} from '@tradejs/types';
import { getClosedCandlesForInterval } from '../marketData/windows';
import { loadRuntimeActiveTrades } from '../runtimeRedis';
import { timeOperation as runTimedOperation } from '../runFormatting';
import { invokeAfterSignalsHooks, invokeBeforeSignalsHooks } from './hooks';
import { prepareMarketContextForRun } from '../marketContextPrepare';
import {
  loadBtcReferenceConnectors,
  updateBtcReferenceHistory,
  updateMarketHistoryWithBtcReferences,
  updatePrimaryMarketHistory,
} from '../marketData/historyPrepare';
import {
  loadRuntimeStrategies,
  type StrategyRuntimeConfig,
} from './runtimeStrategies';
import {
  loadPortfolioLiveMarket,
  loadPortfolioShadowMarket,
  withoutShadowOrders,
} from './portfolioShadowMarket';
import {
  portfolioShadowStep,
  runPortfolioShadowCycle,
} from './portfolioShadowCycle';
import { collectGroupedEntries } from './groupedEntries';
import { closedMarketSnapshot } from '../portfolio/marketBreadth';
import { runPortfolioLiveCycle } from './portfolioLiveCycle';
import { buildRuntimeLineage } from '../runtimeLineage';
import {
  createStrategySkipStats,
  logStrategySkipStats,
  logStrategyTimings,
} from './skipStats';
import { createRuntimeSignalEvaluationBuffer } from './evaluations';
import { getTelegramDeliverableSignals } from './telegram';
import {
  buildSignalsStrategyLifecycleKey,
  createSignalsStrategyLifecycle,
  type SignalsStrategyLifecycle,
} from './runtimeLifecycle';
import { getSignalsHeartbeatStatus, runSignalsDaemon } from './daemon';
import { createSignalsKlineFeed, type SignalsKlineFeed } from './klineFeed';
import { isPartialMarket, prepareClosedMarkets } from './closedMarket';
import { createSignalsTickerEvaluator } from './tickerEvaluator';
import {
  buildConfiguredSignalsScopes,
  createConfiguredStrategySymbolMatcher,
  formatConfiguredStrategyIdentity,
  getConfiguredScopeActiveSymbols,
  type ConfiguredSignalsScope,
} from './configuredScopes';
import {
  captureRuntimeEvidenceCompositionSnapshot,
  createRuntimeEvidenceCompositionSnapshotRecorder,
} from '../runtimeEvidenceCompositionSnapshots';

const SLOW_SIGNALS_WARNING_MS = 10 * 60_000;

export interface SignalsRunnerConfig {
  projectRoot?: string;
  userName: string;
  interval: Interval;
  connectorName: string;
  universe?: MarketUniverse;
  accountId?: string;
  deploymentId?: string;
  tickers?: string;
  exclude?: string;
  tickersLimit?: number;
  chunk?: string;
  makeOrders: boolean;
  notify: boolean;
  skipScreenshots: boolean;
  updateOnly: boolean;
  cacheOnly: boolean;
  showTickersList: boolean;
  showSkipStats: boolean;
  parallel?: number | string;
  watch?: boolean;
  settleDelayMs?: number | string;
  portfolioShadow?: boolean;
  portfolioShadowAt?: number;
}

export interface SignalsSession {
  connectorName: string;
  universe: MarketUniverse;
  accountId?: string;
  interval: Interval;
  intervalMs: number;
  deployment?: RuntimeDeployment | null;
  strategyNames?: string[];
  selection?: RuntimeStrategySelection;
  startedAt: number;
  marketConnector: Connector;
  btcReferences: Awaited<ReturnType<typeof loadBtcReferenceConnectors>>;
  lifecycle: SignalsStrategyLifecycle;
  klineFeed?: SignalsKlineFeed;
}

export interface SignalsRunner {
  createSession: (
    lifecycle: SignalsStrategyLifecycle,
    scope?: {
      interval?: Interval;
      universe?: MarketUniverse;
      accountId?: string;
      connectorName?: string;
      strategyNames?: string[];
      selection?: RuntimeStrategySelection;
    },
  ) => Promise<SignalsSession>;
  runCycle: (options?: { session?: SignalsSession }) => Promise<void>;
  runConfiguredScopesOnce: () => Promise<void>;
  runDaemon: () => Promise<void>;
}

const formatDuration = (durationMs: number) =>
  `${(durationMs / 1000).toFixed(1)}s`;

const resolvePositiveInteger = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  const normalized = Math.floor(parsed);
  return normalized > 0 ? normalized : fallback;
};

const resolveNonNegativeInteger = (value: unknown, fallback: number) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(0, Math.floor(parsed));
};

export const createSignalsRunner = (
  config: SignalsRunnerConfig,
): SignalsRunner => {
  const interval = config.interval;
  const projectRoot =
    config.projectRoot?.trim() ||
    String(process.env.PROJECT_CWD || process.cwd()).trim() ||
    process.cwd();
  const sendSignalNotifications = async (
    signals: Signal[],
    signalInterval: Interval,
    aiOptions: Parameters<typeof sendToTG>[3],
    flushSignals?: () => Promise<void>,
  ) => {
    const telegramSignals = getTelegramDeliverableSignals(signals);
    if (!config.skipScreenshots && telegramSignals.length > 0) {
      await flushSignals?.();
      await makeScreenshots(telegramSignals, signalInterval, config.userName);
    }
    await sendToTG(telegramSignals, signalInterval, config.userName, aiOptions);
  };
  const compositionSnapshotRecorder =
    process.env.TRADEJS_PROJECT_SHA &&
    process.env.TRADEJS_PROJECT_IMAGE_DIGEST &&
    config.deploymentId
      ? createRuntimeEvidenceCompositionSnapshotRecorder({
          persist: (compositionId) =>
            captureRuntimeEvidenceCompositionSnapshot({
              projectRoot,
              userName: config.userName,
              deploymentId: config.deploymentId!,
              expectedCompositionId: compositionId,
            }),
          onError: (compositionId, error) =>
            logger.warn(
              'runtime evidence snapshot unavailable; trading continues and the next cycle will retry (composition=%s): %s',
              compositionId,
              error instanceof Error ? error.message : String(error),
            ),
        })
      : null;

  const resolveSignalsDaemonMaxLiveBars = (runtimeInterval = interval) => {
    const intervalMinutes = Number(runtimeInterval);
    const preloadBars = Math.ceil(
      (SIGNALS_CLI_PRELOAD_DAYS * 24 * 60) / intervalMinutes,
    );
    return resolvePositiveInteger(
      process.env.SIGNALS_DAEMON_MAX_LIVE_BARS,
      preloadBars,
    );
  };

  const isSignalsKlineWsEnabled = () =>
    !['0', 'false', 'off', 'no'].includes(
      String(process.env.SIGNALS_KLINE_WS_ENABLED ?? 'true')
        .trim()
        .toLowerCase(),
    );

  const resolveSignalsKlineWsWaitMs = () =>
    resolveNonNegativeInteger(process.env.SIGNALS_KLINE_WS_WAIT_MS, 10_000);

  const createDefaultSignalsLifecycle = (runtimeInterval = interval) =>
    createSignalsStrategyLifecycle({
      intervalMs: Number(runtimeInterval) * 60_000,
      maxLiveBars: resolveSignalsDaemonMaxLiveBars(runtimeInterval),
      releaseState: releaseStrategyReplayCache,
    });

  const timeOperation = <T>(label: string, operation: () => Promise<T>) =>
    runTimedOperation(label, operation, (message) =>
      logger.info(chalk.gray(message)),
    );

  const formatSlowSignalsWarning = (params: {
    durationMs: number;
    status: 'completed' | 'failed';
    found: number;
  }) =>
    [
      '<b>Slow yarn signals run</b>',
      `Duration: <b>${formatDuration(params.durationMs)}</b>`,
      `Threshold: <b>${formatDuration(SLOW_SIGNALS_WARNING_MS)}</b>`,
      `Status: <b>${params.status}</b>`,
      `Found signals: <b>${params.found}</b>`,
    ].join('\n');

  const resolveSignalsConnectorName = async (
    value: unknown,
  ): Promise<string> => {
    const connectorName = await resolveConnectorName(value, projectRoot);
    if (!connectorName) {
      throw new Error(
        `Unknown runtime connector: ${String(value || '').trim() || String(value)}`,
      );
    }
    return connectorName;
  };

  const createSignalsSession = async (
    lifecycle: SignalsStrategyLifecycle,
    scope: {
      interval?: Interval;
      universe?: MarketUniverse;
      accountId?: string;
      connectorName?: string;
      strategyNames?: string[];
      selection?: RuntimeStrategySelection;
    } = {},
  ): Promise<SignalsSession> => {
    const deployment = config.deploymentId
      ? await getRuntimeDeployment({
          userName: config.userName,
          projectRoot,
          deploymentId: config.deploymentId,
        })
      : null;
    if (config.deploymentId && !deployment) {
      throw new Error(`Runtime deployment not found: ${config.deploymentId}`);
    }
    const requestedRuntimeInterval = (scope.interval ?? interval) as Interval;
    const runtimeInterval = requestedRuntimeInterval;
    const runtimeIntervalMs = Number(runtimeInterval) * 60_000;
    if (!Number.isFinite(runtimeIntervalMs) || runtimeIntervalMs <= 0) {
      throw new Error(`Invalid runtime timeframe: ${runtimeInterval}`);
    }
    const connectorName = await resolveSignalsConnectorName(
      deployment?.connectorName ?? scope.connectorName ?? config.connectorName,
    );
    const universe = (scope.universe ?? config.universe) as MarketUniverse;
    const requestedAccountId =
      deployment?.accountId ?? scope.accountId ?? config.accountId;
    const connectorFactory = await getConnectorCreatorByName(
      connectorName,
      projectRoot,
    );
    if (!connectorFactory) {
      throw new Error(`Connector "${connectorName}" is not registered`);
    }
    const marketConnector = await (connectorFactory as ConnectorCreator)({
      userName: config.userName,
      universe,
      accountId: requestedAccountId,
      deploymentId: deployment?.id,
    });
    const btcReferences = await loadBtcReferenceConnectors({
      connectorName,
      marketConnector,
      userName: config.userName,
      projectRoot,
      shouldUseDedicatedReferences:
        universe === 'crypto' &&
        connectorName.toLowerCase() === DEFAULT_CONNECTOR_NAME.toLowerCase(),
      warn: (message) => logger.warn(message),
    });

    return {
      connectorName,
      universe,
      accountId: marketConnector.accountId ?? requestedAccountId,
      interval: runtimeInterval,
      intervalMs: runtimeIntervalMs,
      deployment,
      ...(scope.strategyNames
        ? { strategyNames: [...scope.strategyNames] }
        : {}),
      ...(scope.selection
        ? {
            selection: { tickers: [...scope.selection.tickers] },
          }
        : {}),
      startedAt: Date.now(),
      marketConnector: config.portfolioShadow
        ? withoutShadowOrders(marketConnector)
        : marketConnector,
      btcReferences,
      lifecycle,
    };
  };

  const signals = async (options: { session?: SignalsSession } = {}) => {
    const startedAt = Date.now();
    const signals = new Array<Signal>();
    const runtimeCloseNotifications =
      new Array<RuntimeStrategyCloseNotification>();
    let status: 'completed' | 'failed' = 'completed';
    let failureMessage: string | undefined;
    let telemetryPersistence: 'flushed' | 'failed' = 'flushed';
    let activeSession: SignalsSession | undefined;
    let projectHooks: TradejsConfigHooks | undefined;
    let afterSignalsHookContext: Omit<
      TradejsConfigAfterSignalsHookContext,
      'signals' | 'status' | 'durationMs'
    > | null = null;
    const runtimeSignalEvaluations = createRuntimeSignalEvaluationBuffer();

    try {
      const session =
        options.session ??
        (await createSignalsSession(createDefaultSignalsLifecycle()));
      activeSession = session;
      const persistStrategyState = options.session != null;
      const {
        connectorName,
        universe: sessionUniverse,
        accountId,
        deployment,
        marketConnector,
        btcReferences,
        lifecycle,
        interval,
        intervalMs,
        strategyNames,
        selection,
      } = session;
      const universe =
        sessionUniverse ?? marketConnector.universe ?? ('crypto' as const);

      const activeScopeStrategyNames = strategyNames?.length
        ? strategyNames
        : deployment?.strategies
            .filter(({ enabled }) => enabled)
            .map(({ strategyName }) => strategyName) ?? [];
      const runtimeActiveTrades =
        deployment?.id && activeScopeStrategyNames.length
          ? await loadRuntimeActiveTrades(config.userName)
          : [];
      const selectedActiveSymbols =
        !config.tickers && activeScopeStrategyNames.length
          ? getConfiguredScopeActiveSymbols({
              trades: runtimeActiveTrades,
              deploymentId: deployment?.id ?? '',
              strategyNames: activeScopeStrategyNames,
              universe,
              accountId,
              interval,
            })
          : [];
      const selectedTickers = selection?.tickers
        ? [...new Set([...selection.tickers, ...selectedActiveSymbols])]
        : undefined;
      if (selectedActiveSymbols.length) {
        logger.info(
          chalk.gray(
            `runtime scope retained active symbols: ${selectedActiveSymbols.join(', ')}`,
          ),
        );
      }
      const loadedTickers = await timeOperation('tickers load', () => {
        const baseArgs = [
          marketConnector,
          config.tickers ||
            selectedTickers?.join(',') ||
            deployment?.tickers?.join(','),
          config.exclude,
          config.tickersLimit,
          config.chunk,
        ] as const;
        return sessionUniverse || accountId || deployment
          ? getTickers(...baseArgs, {
              universe,
              assetClasses: deployment?.assetClasses,
            })
          : getTickers(...baseArgs);
      });
      const configuredRuntimeStrategies =
        config.updateOnly || config.showTickersList
          ? []
          : await loadRuntimeStrategies({
              userName: config.userName,
              projectRoot,
              deploymentId: deployment?.id ?? '',
              universe,
              accountId,
              interval,
            });
      const selectedStrategyNames = strategyNames?.length
        ? new Set(strategyNames)
        : null;
      const runtimeStrategies = configuredRuntimeStrategies.filter(
        ({ strategyName, portfolioEntry }) =>
          !portfolioEntry &&
          (!selectedStrategyNames || selectedStrategyNames.has(strategyName)),
      );
      const partialMarket = isPartialMarket(config, deployment?.tickers);
      const selectors = partialMarket
        ? []
        : runtimeStrategies.flatMap((strategy) =>
            strategy.enabled && !strategy.selection && strategy.closedMarket
              ? [strategy.closedMarket]
              : [],
          );
      const standardTickers = config.tickers
        ? loadedTickers
        : [...new Set([...loadedTickers, ...selectedActiveSymbols])];
      if (
        universe === 'tradfi' &&
        typeof marketConnector.listInstruments !== 'function'
      ) {
        throw new Error('TradFi connector must implement listInstruments');
      }
      const instruments =
        (!config.cacheOnly || universe === 'tradfi') &&
        typeof marketConnector.listInstruments === 'function'
          ? await marketConnector.listInstruments({
              universe,
              assetClasses: deployment?.assetClasses,
              symbols: selectors.length ? undefined : standardTickers,
            })
          : [];
      const standardSymbols = new Set(standardTickers);
      const tickers = selectors.length
        ? [
            ...new Set([
              ...standardTickers,
              ...instruments
                .filter((instrument) =>
                  selectors.some((selector) => selector.includes(instrument)),
                )
                .map((instrument) => instrument.symbol),
            ]),
          ]
        : standardTickers;
      const instrumentsBySymbol = new Map(
        instruments.map((instrument) => [instrument.symbol, instrument]),
      );

      if (config.showTickersList) {
        console.log(chalk.gray(JSON.stringify(tickers.sort(), null, 2)));

        return;
      }

      const projectConfig = await loadTradejsConfig(projectRoot);
      projectHooks = projectConfig.hooks;

      const currentTimestamp = getTimestamp();
      const preloadStart = getTimestamp(SIGNALS_CLI_PRELOAD_DAYS);

      if (!config.cacheOnly && session.klineFeed) {
        const expectedSymbols =
          universe === 'crypto'
            ? [...new Set([...tickers, 'BTCUSDT', 'ETHUSDT'])]
            : tickers;
        session.klineFeed.setSubscriptions(expectedSymbols);
        const targetTimestamp =
          Math.floor(currentTimestamp / intervalMs) * intervalMs - intervalMs;
        const missingSymbols = await timeOperation(
          'websocket candle readiness',
          () =>
            session.klineFeed!.waitForClosed({
              symbols: expectedSymbols,
              timestamp: targetTimestamp,
              timeoutMs: resolveSignalsKlineWsWaitMs(),
            }),
        );
        await session.klineFeed.flush();
        logger.info(
          chalk.gray(
            `websocket candles: ready=${expectedSymbols.length - missingSymbols.length}/${expectedSymbols.length} missing=${missingSymbols.length}`,
          ),
        );
        await updatePrimaryMarketHistory({
          marketConnector,
          connectorName,
          interval,
          symbols: missingSymbols,
          preloadDays: SIGNALS_CLI_PRELOAD_DAYS,
          universe,
          log: (message) => logger.info(chalk.gray(message)),
        });
        await updateBtcReferenceHistory({
          marketConnector,
          btcReferences,
          interval,
          preloadDays: SIGNALS_CLI_PRELOAD_DAYS,
          universe,
          log: (message) => logger.info(chalk.gray(message)),
        });
      } else if (!config.cacheOnly) {
        await updateMarketHistoryWithBtcReferences({
          marketConnector,
          connectorName,
          btcReferences,
          interval,
          symbols: tickers,
          preloadDays: SIGNALS_CLI_PRELOAD_DAYS,
          universe,
          log: (message) => logger.info(chalk.gray(message)),
        });
      }

      await prepareMarketContextForRun({
        mode: 'signals',
        userName: config.userName,
        projectRoot,
        symbols: tickers,
        universe,
        interval,
        startMs: currentTimestamp,
        endMs: currentTimestamp,
        preloadStartMs: preloadStart,
        cacheOnly: config.cacheOnly,
        log: (message) => logger.info(chalk.gray(message)),
      });

      if (config.updateOnly) {
        return;
      }

      const [
        btcBinanceData,
        btcCoinbaseData,
        primaryBtcCachedData,
        primaryEthCachedData,
      ] =
        universe === 'crypto'
          ? await timeOperation('reference candles load', () =>
              Promise.all([
                btcReferences.binance.kline({
                  symbol: 'BTCUSDT',
                  start: preloadStart,
                  end: currentTimestamp,
                  cacheOnly: true,
                  interval,
                }),
                btcReferences.coinbase.kline({
                  symbol: 'BTCUSDT',
                  start: preloadStart,
                  end: currentTimestamp,
                  cacheOnly: true,
                  interval,
                }),
                marketConnector.kline({
                  symbol: 'BTCUSDT',
                  start: preloadStart,
                  end: currentTimestamp,
                  cacheOnly: true,
                  interval,
                }),
                marketConnector.kline({
                  symbol: 'ETHUSDT',
                  start: preloadStart,
                  end: currentTimestamp,
                  cacheOnly: true,
                  interval,
                }),
              ]),
            )
          : [[], [], [], []];
      const primaryBtcClosedData = getClosedCandlesForInterval(
        primaryBtcCachedData,
        currentTimestamp,
        intervalMs,
      );
      const primaryEthClosedData = getClosedCandlesForInterval(
        primaryEthCachedData,
        currentTimestamp,
        intervalMs,
      );
      const primaryEthByTimestamp = new Map(
        primaryEthClosedData.map((candle) => [candle.timestamp, candle]),
      );

      if (!runtimeStrategies.length) {
        lifecycle.clear();
        logger.warn(
          'No strategy releases are bound to deployment %s',
          deployment?.id,
        );
        return;
      }
      const matchesScope = createConfiguredStrategySymbolMatcher({
        trades: runtimeActiveTrades,
        deploymentId: deployment?.id ?? '',
        universe,
        accountId,
        interval,
      });
      const matchesStrategySymbol = (
        strategy: StrategyRuntimeConfig,
        symbol: string,
      ) =>
        (standardSymbols.has(symbol) || Boolean(strategy.closedMarket)) &&
        matchesScope(strategy, symbol);
      lifecycle.retain(
        new Set(
          tickers.flatMap((symbol) =>
            runtimeStrategies
              .filter((runtimeStrategy) =>
                matchesStrategySymbol(runtimeStrategy, symbol),
              )
              .map(({ strategyName, strategyRevision }) =>
                buildSignalsStrategyLifecycleKey({
                  connectorName,
                  universe: sessionUniverse,
                  accountId,
                  deploymentId: deployment?.id,
                  symbol,
                  interval,
                  strategyName,
                  configId: strategyRevision,
                }),
              ),
          ),
        ),
      );
      logger.info(
        chalk.yellow(
          `loaded strategies (user=${config.userName}): ${runtimeStrategies.map(formatConfiguredStrategyIdentity).join(', ')}`,
        ),
      );
      afterSignalsHookContext = {
        connector: marketConnector,
        connectorName,
        userName: config.userName,
        interval,
        tickers: [...tickers],
        runtimeStrategies: runtimeStrategies.map(
          ({ strategyName, strategyConfig }) => ({
            strategyName,
            strategyConfig,
          }),
        ),
      };

      const beforeSignalsResult = await invokeBeforeSignalsHooks(
        projectHooks,
        afterSignalsHookContext,
      );
      if (beforeSignalsResult?.abort === true) {
        logger.info(
          'signals aborted before ticker evaluation: %s',
          beforeSignalsResult.reason ?? 'PROJECT_BEFORE_SIGNALS_ABORTED',
        );
        return;
      }

      const strategyStats = createStrategySkipStats(runtimeStrategies);

      const bar = new ProgressBar(
        ':current/:total [:bar][:percent] :found :eta(s) :symbol',
        {
          total: tickers.length,
          width: 30,
        },
      );

      logger.info(chalk.yellow(`tickers: ${tickers.length}`));
      const signalsParallel = resolvePositiveInteger(config.parallel, 4);
      logger.info(chalk.yellow(`signal workers: ${signalsParallel}`));
      const closedMarkets = await prepareClosedMarkets({
        strategies: runtimeStrategies,
        instruments: instrumentsBySymbol,
        trades: runtimeActiveTrades,
        deploymentId: deployment?.id ?? '',
        accountId,
        universe,
        interval,
        intervalMs,
        closedAt: Math.floor(currentTimestamp / intervalMs) * intervalMs,
        partial: partialMarket,
        concurrency: signalsParallel,
        load: (options) => marketConnector.kline(options),
        onError: (name, reason) =>
          logger.error('Closed market unavailable for %s: %s', name, reason),
      });
      const grouped =
        !partialMarket &&
        universe === 'crypto' &&
        deployment &&
        accountId &&
        config.makeOrders &&
        !config.cacheOnly
          ? collectGroupedEntries()
          : undefined;
      const evaluateTicker = createSignalsTickerEvaluator({
        userName: config.userName,
        makeOrders: config.makeOrders,
        context: {
          connectorName,
          connector: marketConnector,
          btcBinanceData,
          btcCoinbaseData,
          primaryBtcClosedData,
          primaryEthClosedData,
          primaryEthByTimestamp,
          runtimeStrategies,
          matchesStrategySymbol,
          grouped,
          closedMarkets,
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
          deploymentId: deployment?.id,
          runtimeScopeUniverse: sessionUniverse,
          saveRuntimeSignalEvaluation: runtimeSignalEvaluations.save,
          saveRuntimeSignal: runtimeSignalEvaluations.saveSignal,
        },
      });

      await timeOperation('strategy evaluation', async () => {
        await runWithConcurrency(tickers, signalsParallel, async (symbol) => {
          const strategySignals = await evaluateTicker(
            symbol,
            instrumentsBySymbol.get(symbol),
          );

          if (strategySignals.length > 0) {
            signals.push(...strategySignals);
          }

          bar.tick(1, {
            found: chalk.cyan(signals.length),
            symbol: chalk.gray(symbol),
          });
        });
      });

      if (grouped) {
        const closedAt = Math.floor(currentTimestamp / intervalMs) * intervalMs;
        await grouped.flush(
          () =>
            closedMarketSnapshot(
              marketConnector,
              closedAt,
              signalsParallel,
              false,
            ),
          () => Date.now() >= closedAt && Date.now() < closedAt + 900000,
        );
      }
      logStrategyTimings(strategyStats, deployment?.id, interval);

      if (config.notify) {
        await sendSignalNotifications(
          signals,
          interval,
          new Map(
            runtimeStrategies.map(({ strategyName, strategyConfig }) => [
              strategyName,
              mapAiRuntimeFromConfig({
                AI_ENABLED: strategyConfig.AI_ENABLED,
                AI_MODE: strategyConfig.AI_MODE,
                MIN_AI_QUALITY: strategyConfig.MIN_AI_QUALITY,
              }),
            ]),
          ),
          runtimeSignalEvaluations.flushSignals,
        );
        await sendRuntimeCloseNotificationsToTG(
          runtimeCloseNotifications,
          config.userName,
        );
      }

      logger.info(
        JSON.stringify(
          signals.map((s) => s.symbol),
          null,
          2,
        ),
      );

      if (config.showSkipStats) {
        logStrategySkipStats(runtimeStrategies, strategyStats);
      }
    } catch (error) {
      status = 'failed';
      failureMessage = (error as Error)?.message || String(error);
      logger.error(
        'signals failed: %s',
        (error as Error)?.message || String(error),
      );
      throw error;
    } finally {
      try {
        await runtimeSignalEvaluations.flush();
      } catch (error) {
        telemetryPersistence = 'failed';
        logger.error(
          'runtime signal evaluation flush failed: %s',
          (error as Error)?.message || String(error),
        );
      }
      const durationMs = Date.now() - startedAt;

      if (activeSession?.deployment) {
        await saveRuntimeDeploymentHeartbeat(config.userName, {
          deploymentId: activeSession.deployment.id,
          status: getSignalsHeartbeatStatus({
            cycleStatus: status,
            continuous: options.session != null || Boolean(config.watch),
          }),
          pid: process.pid,
          startedAt: activeSession.startedAt,
          lastCycleAt: Date.now(),
          deploymentCompositionId:
            activeSession.deployment.deploymentCompositionId,
          cycleStatus: status,
          telemetryPersistence,
          ...(failureMessage ? { lastError: failureMessage } : {}),
        });
      }

      if (projectHooks && afterSignalsHookContext) {
        try {
          await invokeAfterSignalsHooks(projectHooks, {
            ...afterSignalsHookContext,
            signals: [...signals],
            status,
            durationMs,
          });
        } catch (error) {
          logger.error(
            'afterSignals hook failed: %s',
            (error as Error)?.message || String(error),
          );
        }
      }

      if (config.notify && durationMs > SLOW_SIGNALS_WARNING_MS) {
        try {
          await sendTextToTG(
            formatSlowSignalsWarning({
              durationMs,
              status,
              found: signals.length,
            }),
            { userName: config.userName },
          );
        } catch (error) {
          logger.error(
            'slow signals warning failed: %s',
            (error as Error)?.message || String(error),
          );
        }
      }

      logger.info(
        chalk.yellow(
          `signals ${status} in ${formatDuration(durationMs)} (found=${signals.length})`,
        ),
      );
      logger.info('');
      logger.info('');
      logger.info('');
    }
  };

  const loadConfiguredSignalsScopes = async (deployment: RuntimeDeployment) => {
    const configuredStrategies = await loadRuntimeStrategies({
      userName: config.userName,
      projectRoot,
      deploymentId: deployment.id,
    });
    const connectorName = await resolveSignalsConnectorName(
      deployment.connectorName,
    );
    return {
      strategies: configuredStrategies,
      scopes: new Map<string, ConfiguredSignalsScope>(
        buildConfiguredSignalsScopes({
          connectorName,
          deployment,
          strategies: configuredStrategies.filter(
            ({ portfolioEntry }) => !portfolioEntry,
          ),
        }).map(({ key, scope }) => [key, scope]),
      ),
    };
  };

  const signalsConfiguredScopesOnce = async () => {
    if (config.updateOnly || config.showTickersList) {
      return signals();
    }
    if (!config.deploymentId) {
      throw new Error('Runtime deployment id is required');
    }
    const configuredDeployment = await getRuntimeDeployment({
      userName: config.userName,
      projectRoot,
      deploymentId: config.deploymentId,
    });
    if (!configuredDeployment) {
      throw new Error(`Runtime deployment not found: ${config.deploymentId}`);
    }
    const { scopes, strategies } =
      await loadConfiguredSignalsScopes(configuredDeployment);
    if (
      !scopes.size &&
      strategies.some(({ portfolioEntry }) => portfolioEntry)
    ) {
      throw new Error('Use signals-daemon for a portfolio strategy');
    }
    if (!scopes.size) return signals();
    for (const scope of scopes.values()) {
      const session = await createSignalsSession(
        createDefaultSignalsLifecycle(scope.interval),
        scope,
      );
      try {
        await signals({ session });
      } finally {
        await session.klineFeed?.close();
        session.lifecycle.clear();
      }
    }
  };

  const runPortfolioScopes = async (
    deployment: RuntimeDeployment,
    strategies: StrategyRuntimeConfig[],
    closedAt: number,
  ) => {
    const live = !config.portfolioShadow;
    let evaluated = false;
    const enabled = strategies.filter(({ enabled }) => enabled);
    if (
      live &&
      enabled.some(({ portfolioEntry }) => portfolioEntry) &&
      enabled.length !== 1
    ) {
      throw new Error(
        'Live portfolio execution requires one enabled strategy in the deployment',
      );
    }
    for (const strategy of strategies) {
      const entry = strategy.portfolioEntry;
      if (
        !entry ||
        !strategy.enabled ||
        (!live && strategy.controlState !== 'active')
      )
        continue;
      if (
        strategy.universe !== 'crypto' ||
        deployment.provider !== 'bybit' ||
        strategy.interval !== '15'
      ) {
        throw new Error(
          'Portfolio execution requires Bybit crypto with an M15 boundary',
        );
      }
      const symbols = [
        ...new Set(
          (
            (live ? undefined : config.tickers?.split(',')) ??
            strategy.selection?.tickers ??
            deployment.tickers ??
            []
          ).map((symbol) => symbol.trim().toUpperCase()),
        ),
      ].sort();
      if (
        !symbols.length ||
        symbols.some((symbol) => !/^[A-Z0-9]+USDT$/.test(symbol))
      ) {
        throw new Error(
          'Portfolio execution requires an explicit list of USDT contracts',
        );
      }
      const key = `${live ? 'live-cycle' : 'shadow'}:${createHash('sha256')
        .update(
          JSON.stringify([
            projectRoot,
            config.userName,
            deployment.id,
            strategy.accountId,
            ...(live
              ? []
              : [
                  deployment.deploymentCompositionId,
                  strategy.strategyRevision,
                  symbols,
                ]),
          ]),
        )
        .digest('hex')}`;
      const connectorName = await resolveSignalsConnectorName(
        deployment.connectorName,
      );
      const cycle = {
        closedAt,
        entry,
        config: strategy.strategyConfig,
        store: {
          read: () => portfolioStateStorage.read(key),
          compare: (previous: string | null, next: string) =>
            portfolioStateStorage.compare(key, previous, next),
        },
      };
      const marketInput = async () => {
        const factory = await getConnectorCreatorByName(
          connectorName,
          projectRoot,
        );
        if (!factory)
          throw new Error(`Connector "${connectorName}" is not registered`);
        const marketConnector = await factory({
          userName: config.userName,
          universe: strategy.universe,
          accountId: strategy.accountId,
          deploymentId: deployment.id,
        });
        return {
          entry,
          config: strategy.strategyConfig,
          symbols,
          marketConnector,
          connectorName,
          userName: config.userName,
          closedAt,
          cacheOnly: config.cacheOnly,
        };
      };
      const orderSignals: Signal[] = [];
      const publishOrderSignals = async () => {
        if (!orderSignals.length) return;
        try {
          const buffer = createRuntimeSignalEvaluationBuffer();
          for (const signal of orderSignals) {
            buffer.saveSignal(config.userName, signal);
          }
          await buffer.flushSignals();
          if (!config.notify) return;

          const aiOptions = new Map(
            entry.resolveChildren(strategy.strategyConfig).map((child) => [
              child.entry.manifest.name,
              mapAiRuntimeFromConfig({
                AI_ENABLED: child.config.AI_ENABLED,
                AI_MODE: child.config.AI_MODE,
                MIN_AI_QUALITY: child.config.MIN_AI_QUALITY,
              }),
            ]),
          );
          const byInterval = new Map<Interval, Signal[]>();
          for (const signal of orderSignals) {
            const batch = byInterval.get(signal.interval);
            if (batch) batch.push(signal);
            else byInterval.set(signal.interval, [signal]);
          }
          for (const [signalInterval, batch] of byInterval) {
            await sendSignalNotifications(batch, signalInterval, aiOptions);
          }
        } catch (error) {
          logger.error(
            'portfolio signal publication failed (deployment=%s): %s',
            deployment.id,
            error instanceof Error ? error.message : String(error),
          );
        }
      };
      const cycleStart = performance.now();
      const outcome = live
        ? await runPortfolioLiveCycle({
            ...cycle,
            revision: `${deployment.deploymentCompositionId}:${strategy.strategyRevision}`,
            onOrderSignal: (signal) => orderSignals.push(signal),
            async load(pending) {
              const market = await marketInput();
              const { accountId } = strategy;
              if (
                !accountId ||
                market.marketConnector.accountId !== accountId ||
                market.marketConnector.deploymentId !== deployment.id ||
                !market.marketConnector.getEntryOrderObservation ||
                !market.marketConnector.cancelEntryOrder ||
                !market.marketConnector.getTopOfBookTicker ||
                !market.marketConnector.getEntryPositionObservation
              ) {
                throw new Error(
                  'Live portfolio requires a bound account with order and position reconciliation',
                );
              }
              return loadPortfolioLiveMarket(market, {
                accountId,
                deploymentId: deployment.id,
                pending,
                entriesPaused: strategy.controlState === 'entries_paused',
                concurrency: resolvePositiveInteger(config.parallel, 4),
                lineage: await buildRuntimeLineage({
                  ...strategy,
                  config: { strategyConfig: strategy.strategyConfig },
                }),
              });
            },
          }).finally(publishOrderSignals)
        : await runPortfolioShadowCycle({
            ...cycle,
            load: async () => loadPortfolioShadowMarket(await marketInput()),
          });
      if (outcome) {
        evaluated = true;
        logger.info(
          `strategy timing deployment=${deployment.id} interval=${strategy.interval} strategy=${strategy.strategyName} portfolioCycleMs=${(performance.now() - cycleStart).toFixed(2)}`,
        );
        logger.info(
          `portfolio ${live ? 'live' : 'shadow'} %s %s`,
          strategy.strategyName,
          JSON.stringify(outcome),
        );
      }
    }
    return evaluated;
  };

  const signalsDaemon = async () => {
    if (config.updateOnly || config.showTickersList) {
      throw new Error(
        'Signals daemon does not support updateOnly or showTickersList mode',
      );
    }

    if (config.portfolioShadow && (config.makeOrders || config.notify)) {
      throw new Error(
        'Portfolio shadow requires order placement and notifications to be disabled',
      );
    }
    if (
      config.portfolioShadowAt !== undefined &&
      (!config.portfolioShadow ||
        !config.cacheOnly ||
        !Number.isSafeInteger(config.portfolioShadowAt) ||
        config.portfolioShadowAt <= 0 ||
        config.portfolioShadowAt > Date.now() ||
        config.portfolioShadowAt % portfolioShadowStep !== 0)
    ) {
      throw new Error(
        '--portfolioShadowAt requires --portfolioShadow, --cacheOnly and an M15 boundary in epoch milliseconds',
      );
    }
    const abortController = new AbortController();
    if (!config.deploymentId) {
      throw new Error('Runtime deployment id is required');
    }
    const deploymentId = config.deploymentId;
    const initialDeployment = await getRuntimeDeployment({
      userName: config.userName,
      projectRoot,
      deploymentId,
    });
    if (!initialDeployment) {
      throw new Error(`Runtime deployment not found: ${deploymentId}`);
    }
    if (config.portfolioShadowAt !== undefined) {
      const { strategies } =
        await loadConfiguredSignalsScopes(initialDeployment);
      await runPortfolioScopes(
        initialDeployment,
        strategies,
        config.portfolioShadowAt,
      );
      return;
    }
    const sessions = new Map<string, SignalsSession>();
    const daemonStartedAt = Date.now();
    const lastBoundaryByScope = new Map<string, number>();
    const reconcileEntryLifecycles = createEntryLifecycleReconciler();
    let lifecycleReconciliation: Promise<void> | undefined;
    const stop = (signalName: string) => {
      logger.info('signals daemon stopping by %s', signalName);
      abortController.abort();
    };
    const stopOnSigint = () => stop('SIGINT');
    const stopOnSigterm = () => stop('SIGTERM');
    process.once('SIGINT', stopOnSigint);
    process.once('SIGTERM', stopOnSigterm);

    logger.info('signals daemon started (deployment-driven scopes)');
    try {
      await runSignalsDaemon({
        intervalMs: 60_000,
        settleDelayMs: resolveNonNegativeInteger(config.settleDelayMs, 5_000),
        signal: abortController.signal,
        runCycle: async () => {
          const portfolioBoundary =
            config.portfolioShadow || (config.makeOrders && !config.cacheOnly)
              ? Math.floor(Date.now() / portfolioShadowStep) *
                portfolioShadowStep
              : undefined;
          const currentDeployment = await getRuntimeDeployment({
            userName: config.userName,
            projectRoot,
            deploymentId,
          });
          if (!currentDeployment) {
            throw new Error(`Runtime deployment not found: ${deploymentId}`);
          }
          if (
            entryLifecycleEnabled() &&
            !config.cacheOnly &&
            !config.portfolioShadow &&
            !lifecycleReconciliation
          ) {
            const { id, accountId, connectorName } = currentDeployment;
            const scope = {
              userName: config.userName,
              deploymentId: id,
              accountId,
              connectorName,
            };
            lifecycleReconciliation = reconcileEntryLifecycles(
              scope,
              async () => {
                const factory = await getConnectorCreatorByName(
                  connectorName,
                  projectRoot,
                );
                return factory?.({
                  userName: config.userName,
                  accountId,
                  deploymentId: id,
                });
              },
            )
              .catch((error: unknown) => {
                logger.warn(
                  'Entry lifecycle reconciliation failed (%s): %s',
                  id,
                  String(error),
                );
              })
              .finally(() => {
                lifecycleReconciliation = undefined;
              });
          }
          compositionSnapshotRecorder?.observe(
            currentDeployment.deploymentCompositionId,
          );
          const { scopes, strategies } =
            await loadConfiguredSignalsScopes(currentDeployment);
          try {
            await observeRuntimeDeploymentComposition({
              userName: config.userName,
              deployment: currentDeployment,
              strategies,
            });
          } catch (error) {
            logger.warn(
              'runtime deployment composition event unavailable; trading continues and the next cycle will retry (composition=%s): %s',
              currentDeployment.deploymentCompositionId,
              error instanceof Error ? error.message : String(error),
            );
          }

          for (const [key, staleSession] of sessions) {
            if (scopes.has(key)) continue;
            await staleSession.klineFeed?.close();
            staleSession.lifecycle.clear();
            sessions.delete(key);
            lastBoundaryByScope.delete(key);
          }

          for (const [key, scope] of scopes) {
            const scopeIntervalMs = Number(scope.interval) * 60_000;
            const boundary =
              Math.floor(Date.now() / scopeIntervalMs) * scopeIntervalMs;
            if (lastBoundaryByScope.get(key) === boundary) continue;
            let session = sessions.get(key);
            if (!session) {
              session = await createSignalsSession(
                createDefaultSignalsLifecycle(scope.interval),
                scope,
              );
              sessions.set(key, session);
            }
            if (
              !session.klineFeed &&
              isSignalsKlineWsEnabled() &&
              session.connectorName.toLowerCase() === 'bybit'
            ) {
              session.klineFeed = await createSignalsKlineFeed({
                config: {
                  userName: config.userName,
                  universe: session.universe,
                  accountId: session.accountId,
                  deploymentId: session.deployment?.id,
                },
                interval: session.interval,
                universe: session.universe,
              });
              logger.info(
                'Bybit websocket candle feed enabled (account=%s, universe=%s, interval=%s)',
                session.accountId ?? 'default',
                session.universe,
                session.interval,
              );
            }
            try {
              await signals({ session });
              lastBoundaryByScope.set(key, boundary);
            } catch (error) {
              await session.klineFeed?.close();
              session.lifecycle.clear();
              sessions.delete(key);
              throw error;
            }
          }
          if (
            portfolioBoundary !== undefined &&
            strategies.some(
              ({ enabled, portfolioEntry }) => enabled && portfolioEntry,
            )
          ) {
            let evaluated = false;
            let failure: string | undefined;
            try {
              evaluated = await runPortfolioScopes(
                currentDeployment,
                strategies,
                portfolioBoundary,
              );
            } catch (error) {
              failure = error instanceof Error ? error.message : String(error);
              logger.error('portfolio cycle failed: %s', failure);
            }
            if (!config.portfolioShadow && (evaluated || failure)) {
              const cycleStatus = failure ? 'failed' : 'completed';
              await saveRuntimeDeploymentHeartbeat(config.userName, {
                deploymentId: currentDeployment.id,
                deploymentCompositionId:
                  currentDeployment.deploymentCompositionId,
                status: getSignalsHeartbeatStatus({
                  cycleStatus,
                  continuous: true,
                }),
                pid: process.pid,
                startedAt: daemonStartedAt,
                lastCycleAt: Date.now(),
                cycleStatus,
                ...(failure ? { lastError: failure } : {}),
              });
            }
          }
          const memory = process.memoryUsage();
          const stateKeys = [...sessions.values()].reduce(
            (sum, session) => sum + session.lifecycle.size(),
            0,
          );
          logger.info(
            'signals daemon resources: rss=%sMB heapUsed=%sMB heapTotal=%sMB stateKeys=%s scopes=%s',
            (memory.rss / 1024 / 1024).toFixed(1),
            (memory.heapUsed / 1024 / 1024).toFixed(1),
            (memory.heapTotal / 1024 / 1024).toFixed(1),
            stateKeys,
            sessions.size,
          );
        },
        onCycleError: (error) => {
          logger.error(
            'signals daemon cycle failed: %s',
            (error as Error)?.message || String(error),
          );
        },
      });
    } finally {
      await lifecycleReconciliation;
      process.removeListener('SIGINT', stopOnSigint);
      process.removeListener('SIGTERM', stopOnSigterm);
      for (const session of sessions.values()) {
        await session.klineFeed?.close();
        session.lifecycle.clear();
        if (session.deployment) {
          await saveRuntimeDeploymentHeartbeat(config.userName, {
            deploymentId: session.deployment.id,
            status: 'stopped',
            deploymentCompositionId: session.deployment.deploymentCompositionId,
            pid: process.pid,
            startedAt: session.startedAt,
            lastCycleAt: Date.now(),
          });
        }
      }
    }
  };

  return {
    createSession: createSignalsSession,
    runCycle: signals,
    runConfiguredScopesOnce: signalsConfiguredScopesOnce,
    runDaemon: signalsDaemon,
  };
};
