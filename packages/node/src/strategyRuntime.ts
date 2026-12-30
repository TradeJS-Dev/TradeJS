import {
  createDataPlan,
  resolveDataFrame,
  type DataFrame,
} from './providers/decision';
import { entryLifecycleEnabled } from './diagnostics/entryLifecycle';
import { intervalToMs } from '@tradejs/core/data';
import { getRegisteredIndicatorEntries } from '@tradejs/core/indicators';
import {
  loadNewsContext,
  withNewsContext,
} from './strategyHelpers/newsContext';
import { getPortfolioRuntime } from './strategy/portfolioRuntime';
import { getActiveRuntimeTrade } from './runtimeJournal';
import {
  loadTickerProfileContext,
  withTickerProfile,
} from './strategyHelpers/tickerProfiles';
import { parseJevConfig } from '@tradejs/core/jev';
import { assessSignalWithJev } from './jev';
import type {
  TradejsConfigAfterBarDecisionHook,
  TradejsConfigAfterCoreDecisionHook,
  TradejsConfigOnBarHook,
  TradejsConfigHooks,
} from '@tradejs/core/config';
import {
  BACKTEST_EXECUTION_DELAY_MS,
  BACKTEST_LOWER_TIMEFRAME_EXECUTION_ENABLED,
} from '@tradejs/core/constants';
import {
  buildDefaultIndicatorPeriods,
  createStrategyAPI,
  createStrategyIndicatorsState,
  getSharedStrategyReplayState,
} from '@tradejs/core/strategies';
import { logger } from '@tradejs/infra/logger';
import {
  enrichSignalWithAi,
  enrichSignalWithMl,
} from './strategyHelpers/runtime';
import { loadHyperliquidWhaleFlowContext } from './strategyHelpers/hyperliquidWhaleContext';
import { enrichSignalWithMarketContextStages } from './strategyHelpers/marketContextStages';
import { resolveStrategyPolicyProfile } from './strategy/policyProfiles';
import { getTradejsProjectCwd, loadTradejsConfig } from './tradejsConfig';
import { resolveStrategyConfig } from './strategyHelpers/config';
import type {
  BaseStrategyContextSnapshot,
  CreateStrategyCore,
  KlineChartData,
  KlineChartItem,
  PortfolioChildRuntime,
  GroupedEntry,
  StrategyCreatorParams,
  StrategyHookAiContext,
  StrategyHookCtx,
  StrategyHookEntryContext,
  StrategyHookGateResult,
  StrategyHookMarketContext,
  StrategyHookMlContext,
  StrategyHookPolicyContext,
  StrategyHookStage,
  StrategyManifest,
  StrategyConfig,
  StrategyCreator,
  StrategyDecision,
} from '@tradejs/types';

import {
  applyBacktestDelayedEntryExecution,
  buildCandleByTimestamp,
  resolveBacktestEntryDelayBars,
  resolveBacktestExecutionDelayMs,
  resolveBacktestExecutionIntervalForPrimary,
  safeIntervalToMs,
  type BacktestExecutionCandleResolution,
} from './strategy/runtimeBacktestDelay';
import {
  buildAiHookContext,
  buildHookEntry,
  buildHookPolicy,
  buildMlHookContext,
  getEntrySkipReason,
  resolveEntryRuntimePolicy,
  shouldExecuteEntryDecision,
} from './strategy/runtimeEntryPolicy';
import {
  parseResearchEntryPolicy,
  evaluateResearchEntryPolicy,
} from './researchEntryPolicy';
import {
  assessRuntimeEntryRisk,
  buildRuntimeAdmissionDecision,
} from './strategy/runtimeDecisionTelemetry';
import {
  buildHookCtx,
  canUseSharedReplayState,
  isConfigHookStage,
  isRuntimeOrderExecutionEnabled,
  isTestConnector,
  isStrategyDecision,
  normalizeConfigHookList,
  shouldRecordRuntimeJournal,
} from './strategy/runtimeHooks';
import {
  executeEntryDecision,
  handleExitDecision,
  handleProtectDecision,
} from './strategy/runtimeExecution';

interface CreateStrategyRuntimeParams<TConfig extends StrategyConfig> {
  strategyName: string;
  defaults: TConfig;
  createCore: CreateStrategyCore<TConfig, any, any>;
  manifest?: StrategyManifest;
  detectorKey?: (config: TConfig) => string | undefined;
  detectorNoSignalSkipReason?: string;
  resolveRegisteredManifest?: (name: string) => StrategyManifest | undefined;
}

type EntryDecision = Extract<StrategyDecision, { kind: 'entry' }>;

const cloneWithPropertyDescriptors = <T extends object>(value: T): T =>
  Object.create(
    Object.getPrototypeOf(value),
    Object.getOwnPropertyDescriptors(value),
  ) as T;

type ResolvedEntryRuntime = ReturnType<typeof resolveEntryRuntimePolicy>;
type HookCandleMarket = Required<
  Pick<StrategyHookMarketContext, 'candle' | 'btcCandle'>
>;
type PendingBacktestEntry = {
  lastCountedTimestamp: number;
  delayBars: number;
  delayBarsRemaining: number;
  decision: EntryDecision;
  runtime: ResolvedEntryRuntime;
  manifest?: StrategyManifest;
  hookCtx: StrategyHookCtx;
  policy: StrategyHookPolicyContext;
  ml?: StrategyHookMlContext;
  ai?: StrategyHookAiContext;
};

export const createStrategyRuntime = <TConfig extends StrategyConfig>({
  strategyName,
  defaults,
  createCore,
  manifest: staticManifest,
  detectorKey,
  detectorNoSignalSkipReason,
  resolveRegisteredManifest,
}: CreateStrategyRuntimeParams<TConfig>): StrategyCreator => {
  const projectRoot = getTradejsProjectCwd();

  const resolveManifest = (name?: string): StrategyManifest | undefined => {
    if (!name) {
      return undefined;
    }

    if (staticManifest?.name === name) {
      return staticManifest;
    }

    return resolveRegisteredManifest?.(name);
  };

  const creator: StrategyCreator = async ({
    userName,
    connectorName,
    config: baseConfig,
    symbol,
    universe: requestedUniverse,
    assetClass,
    accountId: requestedAccountId,
    deploymentId: requestedDeploymentId,
    policyProfileId,
    runtimeConfigId,
    strategyRevision,
    entriesPaused = false,
    runtimeLineage,
    dataRun,
    runtimeConfigSnapshot,
    data,
    btcData,
    ethData = [],
    btcBinanceData,
    btcCoinbaseData,
    backtestExecutionMarketData,
    connector,
    sharedIndicatorsReplayKey,
    backtestHistory,
    sharedStrategyStateKey,
    selectReplayEntry,
    closedMarket,
    portfolioShadow,
    portfolioLive,
    onRuntimeClose,
  }) => {
    const { config, isConfigFromBacktest } = await resolveStrategyConfig({
      strategyName,
      userName,
      symbol,
      baseConfig,
      defaults,
      runtimeConfigId,
      runtimeConfigSnapshot,
    });
    const universe = requestedUniverse ?? connector.universe;
    const accountId = requestedAccountId ?? connector.accountId;
    const deploymentId = requestedDeploymentId ?? connector.deploymentId;
    const projectConfig = await loadTradejsConfig(projectRoot);
    const projectHooks = portfolioShadow ? undefined : projectConfig.hooks;
    const env = String(config.ENV ?? 'BACKTEST');
    if (
      portfolioShadow &&
      (!selectReplayEntry || env !== 'PARITY' || !isTestConnector(connector))
    ) {
      throw new Error(
        'Portfolio shadow requires an isolated simulation connector',
      );
    }
    if (selectReplayEntry && env !== 'PARITY') {
      throw new Error('Replay entry selection requires PARITY mode');
    }
    if (portfolioLive && (env !== 'CRON' || !accountId || !deploymentId)) {
      throw new Error('Live portfolio entries require a bound CRON strategy');
    }
    let portfolioMarket: HookCandleMarket | undefined;
    const portfolio = getPortfolioRuntime({
      symbol,
      canClose: async (position, intent, asOf) => {
        if (
          !portfolioMarket ||
          portfolioMarket.candle.timestamp > asOf ||
          !isRuntimeOrderExecutionEnabled({ config, env, connector })
        )
          return false;
        const gate = await authorizeClose(
          {
            kind: 'exit',
            code: intent.reason,
            closePlan: {
              direction: position.direction,
              price: position.markPrice!,
              timestamp: asOf,
            },
          },
          portfolioMarket,
          position.strategy!,
        );
        return gate?.allow !== false;
      },
      connectorName,
      value:
        portfolioLive?.policy ??
        baseConfig?.PORTFOLIO_POLICY ??
        config.PORTFOLIO_POLICY,
      strategy: strategyName,
      connector,
      env,
      userName,
      accountId,
      deploymentId,
    });
    const portfolioContext =
      portfolio && !portfolioLive
        ? (now: number) =>
            isRuntimeOrderExecutionEnabled({ config, env, connector })
              ? portfolio.tick(now)
              : portfolio.context(now)
        : undefined;
    const researchPolicyValue =
      baseConfig?.RESEARCH_ENTRY_POLICY ?? config.RESEARCH_ENTRY_POLICY;
    const researchEntryPolicy =
      researchPolicyValue == null
        ? undefined
        : parseResearchEntryPolicy(researchPolicyValue);
    if (
      researchEntryPolicy &&
      (env !== 'BACKTEST' ||
        Reflect.get(connector, '__tradejsTestConnector') !== true)
    )
      throw new Error(
        'Research entry policies require a BACKTEST simulation connector',
      );
    const jev = parseJevConfig(config.JEV);
    if (jev && env !== 'BACKTEST' && jev.source === 'provider' && !jev.provider)
      throw new Error(
        'Runtime JEV requires a frozen provider endpoint and model',
      );
    const backtestPriceMode = config.BACKTEST_PRICE_MODE ?? 'open';
    const backtestEntryDelayBars =
      env === 'BACKTEST'
        ? resolveBacktestEntryDelayBars(config.BACKTEST_ENTRY_DELAY_BARS)
        : 0;
    const resolvedBacktestExecutionInterval =
      config.BACKTEST_EXECUTION_INTERVAL ??
      backtestExecutionMarketData?.interval ??
      resolveBacktestExecutionIntervalForPrimary(config.INTERVAL ?? '15');
    const backtestExecutionInterval =
      resolvedBacktestExecutionInterval == null
        ? null
        : String(resolvedBacktestExecutionInterval);
    const backtestExecutionIntervalLabel =
      backtestExecutionInterval == null
        ? undefined
        : String(backtestExecutionInterval);
    const primaryIntervalMs = safeIntervalToMs(config.INTERVAL ?? '15');
    const backtestExecutionIntervalMs = safeIntervalToMs(
      backtestExecutionInterval,
    );
    const backtestExecutionDelayMs = resolveBacktestExecutionDelayMs(
      config.BACKTEST_EXECUTION_DELAY_MS,
      backtestExecutionIntervalMs ?? BACKTEST_EXECUTION_DELAY_MS,
    );
    const backtestExecutionCandleByTimestamp =
      backtestExecutionMarketData?.dataByTimestamp ??
      buildCandleByTimestamp(backtestExecutionMarketData?.data);
    const backtestExecutionBtcCandleByTimestamp =
      backtestExecutionMarketData?.btcDataByTimestamp ??
      buildCandleByTimestamp(backtestExecutionMarketData?.btcData);
    const canUseLowerBacktestExecution =
      env === 'BACKTEST' &&
      backtestEntryDelayBars > 0 &&
      backtestExecutionIntervalMs != null &&
      primaryIntervalMs != null &&
      backtestExecutionIntervalMs < primaryIntervalMs;
    const recordRuntimeJournal = shouldRecordRuntimeJournal({ env, config });
    const entryLifecycleScope =
      env !== 'BACKTEST' &&
      env !== 'PARITY' &&
      entryLifecycleEnabled() &&
      userName &&
      deploymentId &&
      accountId
        ? { userName, deploymentId, accountId, connectorName }
        : undefined;
    const strategyManifest = resolveManifest(strategyName);
    const bindings = runtimeLineage?.dataInputs ?? dataRun?.bindings;
    if (dataRun?.diagnostic && env !== 'BACKTEST')
      throw Error('Reconstructed provider data requires a diagnostic backtest');
    const inputs =
      bindings?.map(
        ({ dataset, schemaVersion, projectionVersion, mode, params }) => ({
          dataset,
          schemaVersion,
          projectionVersion,
          mode,
          params,
        }),
      ) ?? dataRun?.inputs;
    const plan = inputs?.length
      ? await createDataPlan(
          projectRoot,
          symbol,
          strategyManifest,
          { ...dataRun, inputs },
          bindings,
        )
      : undefined;
    let frame: DataFrame | undefined;
    function addProviders(
      base: BaseStrategyContextSnapshot,
      current?: DataFrame,
    ): BaseStrategyContextSnapshot {
      if (!current || !Object.keys(current.providers).length) return base;
      const { providers: _old, ...descriptors } =
        Object.getOwnPropertyDescriptors(base);
      return Object.create(Object.getPrototypeOf(base), {
        ...descriptors,
        providers: {
          value: current.providers,
          enumerable: true,
          configurable: true,
        },
      });
    }
    const requestedPolicyProfileId =
      policyProfileId ??
      (typeof config.POLICY_PROFILE_ID === 'string'
        ? config.POLICY_PROFILE_ID
        : undefined);
    const getPolicyProfile = (name = strategyName) =>
      resolveStrategyPolicyProfile(resolveManifest(name), {
        profileId: requestedPolicyProfileId,
        universe,
        assetClass,
      });
    const strategyPolicyProfile = getPolicyProfile();
    const indicatorPeriods = buildDefaultIndicatorPeriods(config as any);
    // Execution controls belong to the runtime, not strategy schemas.
    const strategyConfig = { ...config };
    delete strategyConfig.RECORD_RUNTIME_TRADES;
    delete strategyConfig.SIMULATE_ORDERS;
    delete strategyConfig.REPLAY_RECOMPUTE_GATE;
    const hookBase = {
      connector,
      strategyName,
      userName,
      symbol,
      universe,
      assetClass,
      accountId,
      deploymentId,
      policyProfileId: strategyPolicyProfile?.id ?? requestedPolicyProfileId,
      strategyConfig,
      env,
      isConfigFromBacktest,
    };
    const getHookCtx = (name = strategyName): StrategyHookCtx => {
      const profile = getPolicyProfile(name);
      return buildHookCtx({
        ...hookBase,
        strategyName: name,
        policyProfileId: profile?.id ?? requestedPolicyProfileId,
      });
    };
    const getProjectHookList = (stage: keyof TradejsConfigHooks) =>
      normalizeConfigHookList(projectHooks?.[stage] as any);

    const indicatorReplayKey = JSON.stringify({
      periods: indicatorPeriods,
      universe,
    });
    const sharedReplayEnabled = canUseSharedReplayState({
      env,
      sharedReplayKey: sharedIndicatorsReplayKey,
    });
    const indicatorSharedReplayKey =
      sharedReplayEnabled && sharedIndicatorsReplayKey
        ? `${sharedIndicatorsReplayKey}:indicators:${indicatorReplayKey}`
        : undefined;
    const strategyStateBaseKey =
      env === 'CRON' && sharedStrategyStateKey
        ? sharedStrategyStateKey
        : sharedReplayEnabled
          ? sharedIndicatorsReplayKey
          : undefined;
    const strategySharedReplayKey = strategyStateBaseKey
      ? `${strategyStateBaseKey}:strategy:${strategyName}`
      : undefined;

    const notifyRuntimeError = async ({
      stage,
      error,
      decision,
      entry,
      market,
    }: {
      stage: StrategyHookStage;
      error: unknown;
      decision?: StrategyDecision;
      entry?: StrategyHookEntryContext;
      market?: StrategyHookMarketContext;
    }) => {
      const errorStrategyName =
        decision?.kind === 'entry'
          ? decision.entryContext.strategy
          : strategyName;
      const errorManifest =
        resolveManifest(errorStrategyName) ?? strategyManifest;
      const errorParams = {
        ctx: getHookCtx(errorStrategyName),
        market,
        decision,
        entry,
        error: {
          stage,
          cause: error,
        },
      };

      for (const projectHook of getProjectHookList('onRuntimeError') as Array<
        (params: any) => Promise<void> | void
      >) {
        try {
          await projectHook(errorParams);
        } catch (hookError) {
          logger.error(
            'project hook onRuntimeError failed: %s %s',
            strategyName,
            hookError,
          );
        }
      }

      const onRuntimeError = errorManifest?.hooks?.onRuntimeError;
      if (!onRuntimeError) {
        return;
      }

      try {
        await onRuntimeError(errorParams);
      } catch (hookError) {
        logger.error(
          'runtime hook onRuntimeError failed: %s %s',
          strategyName,
          hookError,
        );
      }
    };

    const invokeHook = async <TReturn = unknown>(
      stage: StrategyHookStage,
      hook: ((params: any) => Promise<TReturn> | TReturn) | undefined,
      params: any,
      errorContext: {
        decision?: StrategyDecision;
        entry?: StrategyHookEntryContext;
        market?: StrategyHookMarketContext;
      } = {},
      failureResult?: TReturn,
    ): Promise<TReturn | undefined> => {
      if (!hook) {
        return undefined;
      }

      try {
        return await hook(params);
      } catch (error) {
        logger.error(
          'strategy hook "%s" failed for %s: %s',
          stage,
          strategyName,
          error,
        );
        await notifyRuntimeError({
          stage,
          error,
          decision: errorContext.decision,
          entry: errorContext.entry,
          market: errorContext.market,
        });
        return failureResult;
      }
    };

    const invokeProjectHooks = async <TReturn = unknown>(
      stage: StrategyHookStage & keyof TradejsConfigHooks,
      params: any,
      errorContext: {
        decision?: StrategyDecision;
        entry?: StrategyHookEntryContext;
        market?: StrategyHookMarketContext;
      } = {},
      failureResult?: TReturn,
    ): Promise<TReturn[]> => {
      const results: TReturn[] = [];

      for (const hook of getProjectHookList(stage) as Array<
        (hookParams: any) => Promise<TReturn> | TReturn
      >) {
        const result = await invokeHook<TReturn>(
          stage,
          hook,
          params,
          errorContext,
          failureResult,
        );
        if (result !== undefined) {
          results.push(result);
        }
      }

      return results;
    };

    const invokeStageHooks = async <TReturn = unknown>(
      stage: StrategyHookStage,
      hook: ((params: any) => Promise<TReturn> | TReturn) | undefined,
      params: any,
      errorContext: {
        decision?: StrategyDecision;
        entry?: StrategyHookEntryContext;
        market?: StrategyHookMarketContext;
      } = {},
    ): Promise<TReturn | undefined> => {
      if (isConfigHookStage(stage)) {
        await invokeProjectHooks<TReturn>(stage, params, errorContext);
      }
      return invokeHook(stage, hook, params, errorContext);
    };

    const invokeGateHooks = async (
      stage: 'beforeClosePosition' | 'beforeEntryGate',
      hook:
        | ((
            params: any,
          ) =>
            | Promise<StrategyHookGateResult | void>
            | StrategyHookGateResult
            | void)
        | undefined,
      params: any,
      errorContext: {
        decision?: StrategyDecision;
        entry?: StrategyHookEntryContext;
        market?: StrategyHookMarketContext;
      } = {},
    ): Promise<StrategyHookGateResult | void> => {
      const failureResult: StrategyHookGateResult | undefined = {
        allow: false,
        reason: 'ERROR',
      };
      const projectResults =
        await invokeProjectHooks<StrategyHookGateResult | void>(
          stage,
          params,
          errorContext,
          failureResult,
        );
      const projectBlock = projectResults.find(
        (result) => result?.allow === false,
      );
      if (projectBlock?.allow === false) {
        return projectBlock;
      }

      return invokeHook<StrategyHookGateResult | void>(
        stage,
        hook,
        params,
        errorContext,
        failureResult,
      );
    };

    const authorizeClose = (
      decision: Extract<StrategyDecision, { kind: 'exit' }>,
      market: HookCandleMarket,
      owner = strategyName,
    ) =>
      invokeGateHooks(
        'beforeClosePosition',
        resolveManifest(owner)?.hooks?.beforeClosePosition,
        { ctx: getHookCtx(owner), market, decision },
        { decision, market },
      );

    const applyProjectAfterCoreDecisionHooks = async ({
      hookCtx,
      market,
      decision,
    }: {
      hookCtx: StrategyHookCtx;
      market: HookCandleMarket;
      decision: StrategyDecision;
    }): Promise<StrategyDecision> => {
      let nextDecision = decision;

      for (const hook of getProjectHookList(
        'afterCoreDecision',
      ) as TradejsConfigAfterCoreDecisionHook[]) {
        const result = await invokeHook<StrategyDecision | void>(
          'afterCoreDecision',
          hook,
          {
            ctx: hookCtx,
            market,
            decision: nextDecision,
          },
          {
            decision: nextDecision,
            market,
          },
        );

        if (isStrategyDecision(result)) {
          nextDecision = result;
        }
      }

      return nextDecision;
    };

    const applyProjectAfterBarDecisionHooks = async ({
      hookCtx,
      market,
      decision,
    }: {
      hookCtx: StrategyHookCtx;
      market: HookCandleMarket;
      decision: StrategyDecision;
    }): Promise<StrategyDecision> => {
      let nextDecision = decision;

      for (const hook of getProjectHookList(
        'afterBarDecision',
      ) as TradejsConfigAfterBarDecisionHook[]) {
        const result = await invokeHook<StrategyDecision | void>(
          'afterBarDecision',
          hook,
          {
            ctx: hookCtx,
            market,
            decision: nextDecision,
          },
          {
            decision: nextDecision,
            market,
          },
        );

        if (isStrategyDecision(result)) {
          nextDecision = result;
        }
      }

      return nextDecision;
    };

    const applyProjectOnBarHooks = async ({
      hookCtx,
      market,
    }: {
      hookCtx: StrategyHookCtx;
      market: HookCandleMarket;
    }): Promise<StrategyDecision | undefined> => {
      for (const hook of getProjectHookList(
        'onBar',
      ) as TradejsConfigOnBarHook[]) {
        const result = await invokeHook<StrategyDecision | void>(
          'onBar',
          hook,
          {
            ctx: hookCtx,
            market,
          },
          {
            market,
          },
        );

        if (isStrategyDecision(result)) {
          return result;
        }
      }

      return undefined;
    };

    const hasIndicatorInputs = getRegisteredIndicatorEntries(projectRoot).some(
      (entry) =>
        (entry.aiEnabled ?? entry.indicator.enabled) &&
        entry.aiFeatures?.length,
    );
    const indicatorsState = createStrategyIndicatorsState({
      env,
      data,
      btcData,
      ethData,
      btcBinanceData,
      btcCoinbaseData,
      periods: indicatorPeriods,
      pluginRegistryScope: projectRoot,
      sharedReplayKey: indicatorSharedReplayKey,
      backtestHistory,
      useBtcReference: universe === 'crypto',
    });
    const coreContextRequirements = new Set(
      strategyManifest?.contextRequirements?.core ?? [],
    );
    const strategyApi = createStrategyAPI({
      strategy: strategyName as any,
      symbol,
      interval: (config.INTERVAL ?? '15') as any,
      env,
      connector,
      cachedData: data,
      indicatorsState,
      isConfigFromBacktest,
      sharedReplayKey: strategySharedReplayKey,
      getSharedReplayState: getSharedStrategyReplayState,
      loadDecisionBaseContext: async ({
        baseContext,
        candle,
        symbol: decisionSymbol,
        interval: decisionInterval,
      }) => {
        if (!baseContext) return undefined;
        baseContext = addProviders(baseContext, frame);
        if (coreContextRequirements.has('news')) {
          baseContext = withNewsContext(
            baseContext,
            await loadNewsContext(
              candle.timestamp + intervalToMs(decisionInterval),
              decisionSymbol,
              ...(frame?.news.length ? ([frame.news] as const) : []),
            ),
          );
        }
        const profileSource =
          strategyManifest?.contextRequirements?.tickerProfiles;
        if (profileSource) {
          const profile = await loadTickerProfileContext({
            ...profileSource,
            projectRoot,
            symbol: decisionSymbol,
            timestamp: candle.timestamp,
          });
          if (!profile)
            throw new Error(
              'Required ticker profile is unavailable at decision time',
            );
          baseContext = withTickerProfile(baseContext, profile);
        }
        if (!coreContextRequirements.has('hyperliquidWhales')) {
          return baseContext;
        }
        const hyperliquidWhales = await loadHyperliquidWhaleFlowContext({
          symbol: decisionSymbol,
          interval: decisionInterval,
          timestamp: candle.timestamp,
          env,
          useSeriesCache: env === 'BACKTEST' || env === 'PARITY',
        });
        if (!hyperliquidWhales) return baseContext;

        const participation = cloneWithPropertyDescriptors(
          baseContext.participation,
        );
        Object.defineProperty(participation, 'hyperliquidWhales', {
          configurable: true,
          enumerable: true,
          value: hyperliquidWhales,
          writable: true,
        });
        const enrichedBaseContext = cloneWithPropertyDescriptors(baseContext);
        Object.defineProperty(enrichedBaseContext, 'participation', {
          configurable: true,
          enumerable: true,
          value: participation,
          writable: true,
        });
        return enrichedBaseContext;
      },
    });

    const core = await createCore({
      ...(closedMarket ? { closedMarket } : {}),
      config: strategyConfig,
      data,
      strategyApi,
      indicatorsState,
    });

    await invokeStageHooks('onInit', strategyManifest?.hooks?.onInit, {
      ctx: getHookCtx(),
      market: {
        data,
        btcData,
      },
    });

    const appendCurrentMarketData = (
      candle: Parameters<Awaited<ReturnType<typeof createCore>>>[0],
      btcCandle: Parameters<Awaited<ReturnType<typeof createCore>>>[1],
      ethCandle?: KlineChartItem,
    ) => {
      if (data[data.length - 1]?.timestamp !== candle.timestamp) {
        data.push(candle);
      }
      if (
        universe === 'crypto' &&
        btcData[btcData.length - 1]?.timestamp !== btcCandle.timestamp
      ) {
        btcData.push(btcCandle);
      }
      if (
        universe === 'crypto' &&
        ethCandle &&
        ethData[ethData.length - 1]?.timestamp !== ethCandle.timestamp
      ) {
        ethData.push(ethCandle);
      }
    };
    const resolveEthCandle = (
      candle: Parameters<Awaited<ReturnType<typeof createCore>>>[0],
      ethCandle?: KlineChartItem,
    ) => {
      if (ethCandle?.timestamp === candle.timestamp) {
        return ethCandle;
      }

      const alignedEthCandle = ethData[data.length - 1];
      if (alignedEthCandle?.timestamp === candle.timestamp) {
        return alignedEthCandle;
      }

      const latestEthCandle = ethData[ethData.length - 1];
      if (latestEthCandle?.timestamp === candle.timestamp) {
        return latestEthCandle;
      }

      return undefined;
    };
    const resolveBacktestExecutionCandle = (
      candle: KlineChartItem,
      btcCandle: KlineChartItem,
    ): BacktestExecutionCandleResolution => {
      if (!BACKTEST_LOWER_TIMEFRAME_EXECUTION_ENABLED) {
        return {
          candle,
          btcCandle,
          source: 'primary_timeframe',
          requestedExecutionTimestamp: candle.timestamp,
          executionInterval: String(config.INTERVAL ?? '15'),
          executionDelayMs: 0,
          primaryExecutionTimestamp: candle.timestamp,
        };
      }

      const requestedExecutionTimestamp =
        candle.timestamp + backtestExecutionDelayMs;
      const primaryExecutionTimestamp = candle.timestamp;

      if (!canUseLowerBacktestExecution || primaryIntervalMs == null) {
        return {
          source: 'lower_timeframe',
          requestedExecutionTimestamp,
          executionInterval: backtestExecutionIntervalLabel,
          executionDelayMs: backtestExecutionDelayMs,
          primaryExecutionTimestamp,
          skipReason: 'BACKTEST_LOWER_EXECUTION_UNAVAILABLE',
        };
      }

      if (requestedExecutionTimestamp >= candle.timestamp + primaryIntervalMs) {
        return {
          source: 'lower_timeframe',
          requestedExecutionTimestamp,
          executionInterval: backtestExecutionIntervalLabel,
          executionDelayMs: backtestExecutionDelayMs,
          primaryExecutionTimestamp,
          skipReason: 'BACKTEST_LOWER_EXECUTION_DELAY_OUT_OF_BAR',
        };
      }

      const lowerCandle = backtestExecutionCandleByTimestamp.get(
        requestedExecutionTimestamp,
      );
      const lowerBtcCandle = backtestExecutionBtcCandleByTimestamp.get(
        requestedExecutionTimestamp,
      );
      if (lowerCandle && lowerBtcCandle) {
        return {
          candle: lowerCandle,
          btcCandle: lowerBtcCandle,
          source: 'lower_timeframe',
          requestedExecutionTimestamp,
          executionInterval: backtestExecutionIntervalLabel,
          executionDelayMs: backtestExecutionDelayMs,
          primaryExecutionTimestamp,
        };
      }

      return {
        source: 'lower_timeframe',
        requestedExecutionTimestamp,
        executionInterval: backtestExecutionIntervalLabel,
        executionDelayMs: backtestExecutionDelayMs,
        primaryExecutionTimestamp,
        skipReason: !lowerCandle
          ? 'BACKTEST_LOWER_EXECUTION_CANDLE_MISSING'
          : 'BACKTEST_LOWER_EXECUTION_BTC_CANDLE_MISSING',
      };
    };
    let pendingBacktestEntry: PendingBacktestEntry | null = null;
    const flushPendingBacktestEntry = async (
      candle: Parameters<Awaited<ReturnType<typeof createCore>>>[0],
      btcCandle: Parameters<Awaited<ReturnType<typeof createCore>>>[1],
      ethCandle?: KlineChartItem,
    ) => {
      if (!pendingBacktestEntry) {
        return undefined;
      }

      // The session flushes before exits and a standalone strategy flushes on
      // evaluation. Both can see the same candle, including the decision bar.
      if (candle.timestamp <= pendingBacktestEntry.lastCountedTimestamp) {
        return `BACKTEST_ENTRY_DELAY_PENDING:${pendingBacktestEntry.delayBarsRemaining}`;
      }

      appendCurrentMarketData(candle, btcCandle, ethCandle);
      const resolvedEthCandle = resolveEthCandle(candle, ethCandle);
      indicatorsState.setCurrentBar(candle, btcCandle, resolvedEthCandle);
      pendingBacktestEntry.lastCountedTimestamp = candle.timestamp;
      pendingBacktestEntry.delayBarsRemaining -= 1;

      if (pendingBacktestEntry.delayBarsRemaining > 0) {
        return `BACKTEST_ENTRY_DELAY_PENDING:${pendingBacktestEntry.delayBarsRemaining}`;
      }

      const pending = pendingBacktestEntry;
      pendingBacktestEntry = null;
      const executionCandleResolution = resolveBacktestExecutionCandle(
        candle,
        btcCandle,
      );
      const execution = applyBacktestDelayedEntryExecution({
        decision: pending.decision,
        execution: executionCandleResolution,
        backtestPriceMode:
          executionCandleResolution.source === 'primary_timeframe'
            ? 'open'
            : backtestPriceMode,
        delayBars: pending.delayBars,
        riskConfig:
          config.BACKTEST_CAP_DELAYED_ENTRY_RISK === true ? config : undefined,
      });

      if (execution.skipReason) {
        return pending.decision.signal ?? execution.skipReason;
      }
      if (!execution.executionCandle || !execution.btcExecutionCandle) {
        return (
          pending.decision.signal ?? 'BACKTEST_LOWER_EXECUTION_CANDLE_MISSING'
        );
      }

      const market: HookCandleMarket = {
        candle: execution.executionCandle,
        btcCandle: execution.btcExecutionCandle,
      };
      const entry = buildHookEntry({
        decision: pending.decision,
        runtime: pending.runtime,
      });

      return executeEntryDecision({
        portfolio,
        portfolioTime:
          env === 'BACKTEST' || env === 'PARITY'
            ? candle.timestamp
            : Date.now(),
        connector,
        symbol,
        decision: pending.decision,
        runtime: pending.runtime,
        manifest: pending.manifest,
        hookCtx: pending.hookCtx,
        market,
        entry,
        policy: pending.policy,
        ml: pending.ml,
        ai: pending.ai,
        recordRuntimeJournal,
        entryLifecycleScope,
        invokeStageHooks,
        notifyRuntimeError,
      });
    };

    const runWithDecisionOverride = async (
      candle: Parameters<Awaited<ReturnType<typeof createCore>>>[0],
      btcCandle: Parameters<Awaited<ReturnType<typeof createCore>>>[1],
      options: {
        ethCandle?: KlineChartItem;
        coreDecisionOverride?: StrategyDecision;
        defer?: (entry: GroupedEntry) => void;
      } = {},
    ) => {
      portfolioMarket = { candle, btcCandle };
      if (portfolioContext)
        await portfolioContext(
          env === 'BACKTEST' || env === 'PARITY'
            ? candle.timestamp
            : Date.now(),
        );
      appendCurrentMarketData(candle, btcCandle, options.ethCandle);
      const ethCandle = resolveEthCandle(candle, options.ethCandle);
      indicatorsState.setCurrentBar(candle, btcCandle, ethCandle);
      if (pendingBacktestEntry) {
        const delayedEntrySignal = await flushPendingBacktestEntry(
          candle,
          btcCandle,
          ethCandle,
        );
        if (delayedEntrySignal) return delayedEntrySignal;
      }
      if (plan)
        frame = await resolveDataFrame(
          plan,
          candle.timestamp + (primaryIntervalMs ?? intervalToMs('15')),
        );
      const market: HookCandleMarket = {
        candle,
        btcCandle,
      };
      let barDecision: StrategyDecision | undefined;
      if (projectHooks?.onBar || strategyManifest?.hooks?.onBar) {
        const ctx = getHookCtx();
        if (projectHooks?.onBar) {
          barDecision = await applyProjectOnBarHooks({ hookCtx: ctx, market });
        }
        if (!barDecision && strategyManifest?.hooks?.onBar) {
          const result = await invokeHook<StrategyDecision | void>(
            'onBar',
            strategyManifest.hooks.onBar,
            { ctx, market },
            { market },
          );
          if (isStrategyDecision(result)) barDecision = result;
        }
      }

      const shouldInvokeAfterCoreDecisionHook = !barDecision;
      let decision =
        barDecision ??
        options.coreDecisionOverride ??
        (await core(candle, btcCandle));

      if (
        shouldInvokeAfterCoreDecisionHook &&
        projectHooks?.afterCoreDecision
      ) {
        const initialDecisionStrategyName =
          decision.kind === 'entry'
            ? decision.entryContext.strategy
            : strategyName;
        decision = await applyProjectAfterCoreDecisionHooks({
          hookCtx: getHookCtx(initialDecisionStrategyName),
          market,
          decision,
        });
      }

      if (projectHooks?.afterBarDecision) {
        const initialAfterBarDecisionStrategyName =
          decision.kind === 'entry'
            ? decision.entryContext.strategy
            : strategyName;
        decision = await applyProjectAfterBarDecisionHooks({
          hookCtx: getHookCtx(initialAfterBarDecisionStrategyName),
          market,
          decision,
        });
      }

      const decisionStrategyName =
        decision.kind === 'entry'
          ? decision.entryContext.strategy
          : strategyName;
      const decisionManifest =
        resolveManifest(decisionStrategyName) ?? strategyManifest;
      // Only a final skip can bypass the remaining observer callbacks.
      // A replacement manifest still needs its policy profile validated.
      if (
        decision.kind === 'skip' &&
        decisionManifest === strategyManifest &&
        !decisionManifest?.hooks?.afterCoreDecision &&
        !decisionManifest?.hooks?.afterBarDecision &&
        !decisionManifest?.hooks?.onSkip &&
        !projectHooks?.onSkip
      ) {
        return decision.code;
      }
      const decisionHookCtx = getHookCtx(decisionStrategyName);

      if (shouldInvokeAfterCoreDecisionHook) {
        await invokeHook(
          'afterCoreDecision',
          decisionManifest?.hooks?.afterCoreDecision,
          {
            ctx: decisionHookCtx,
            market,
            decision,
          },
          { decision, market },
        );
      }

      await invokeHook(
        'afterBarDecision',
        decisionManifest?.hooks?.afterBarDecision,
        {
          ctx: decisionHookCtx,
          market,
          decision,
        },
        { decision, market },
      );

      if (decision.kind === 'skip') {
        await invokeStageHooks(
          'onSkip',
          decisionManifest?.hooks?.onSkip,
          {
            ctx: decisionHookCtx,
            market,
            decision,
          },
          { decision, market },
        );
        return decision.code;
      }

      const makeOrdersEnabled = isRuntimeOrderExecutionEnabled({
        config,
        env,
        connector,
      });

      // A regular exit already checks its journal owner. Protection changes and
      // scale-ins must not mutate a position managed by a portfolio child.
      if (
        !portfolioLive &&
        makeOrdersEnabled &&
        env === 'CRON' &&
        accountId &&
        deploymentId &&
        (decision.kind === 'protect' ||
          (decision.kind === 'entry' &&
            decision.orderPlan.positionIntent === 'increase'))
      ) {
        const owner = await getActiveRuntimeTrade({
          userName,
          symbol,
          accountId,
          deploymentId,
        });
        if (owner?.runtimeConfigId?.startsWith('portfolio:'))
          return 'PORTFOLIO_POSITION_NOT_OWNED';
      }
      if (
        portfolioLive &&
        (decision.kind === 'exit' || decision.kind === 'protect')
      ) {
        const trade = await getActiveRuntimeTrade({
          userName,
          symbol,
          accountId,
          deploymentId,
        });
        const direction =
          decision.kind === 'exit'
            ? decision.closePlan.direction
            : decision.protectPlan.direction;
        if (
          trade?.strategy !== strategyName ||
          trade.direction !== direction ||
          trade.runtimeConfigId !== runtimeConfigId
        ) {
          return 'PORTFOLIO_POSITION_NOT_OWNED';
        }
      }

      if (decision.kind === 'exit') {
        if (!makeOrdersEnabled) {
          return decision.code;
        }
        const closeGate = await authorizeClose(
          decision,
          market,
          decisionHookCtx.strategyName,
        );

        if (closeGate?.allow === false) {
          return closeGate.reason
            ? `CLOSE_BLOCKED_BY_HOOK:${closeGate.reason}`
            : 'CLOSE_BLOCKED_BY_HOOK';
        }

        return handleExitDecision({
          connector,
          userName: recordRuntimeJournal ? userName : undefined,
          strategyName,
          symbol,
          decision,
          market,
          onRuntimeClose,
          onRuntimeError: async ({
            stage,
            error,
            decision: exitDecision,
            market: errorMarket,
          }) => {
            await notifyRuntimeError({
              stage,
              error,
              decision: exitDecision,
              market: errorMarket,
            });
          },
        });
      }

      if (decision.kind === 'protect') {
        if (!makeOrdersEnabled) {
          return decision.code;
        }

        return handleProtectDecision({
          connector,
          symbol,
          decision,
          market,
          onRuntimeError: async ({
            stage,
            error,
            decision: protectDecision,
            market: errorMarket,
          }) => {
            await notifyRuntimeError({
              stage,
              error,
              decision: protectDecision,
              market: errorMarket,
            });
          },
        });
      }

      const runtime = resolveEntryRuntimePolicy({
        decision,
        config,
        manifest: decisionManifest,
        policyProfile: getPolicyProfile(decisionStrategyName),
      });
      const signal = decision.signal;
      if (signal) {
        // Strategies can emit entries without requesting indicator history.
        // Fill only the missing measurement from this same decision bar.
        const existing = signal.additionalIndicators?.baseContext;
        if (hasIndicatorInputs && !existing?.pluginIndicators) {
          const current = strategyApi.getBaseContext();
          if (
            current?.pluginIndicators &&
            current.candle.timestamp === signal.timestamp &&
            (!existing?.candle ||
              existing.candle.timestamp === signal.timestamp)
          ) {
            signal.additionalIndicators = {
              ...signal.additionalIndicators,
              baseContext: existing
                ? {
                    ...existing,
                    candle: existing.candle ?? current.candle,
                    pluginIndicators: current.pluginIndicators,
                  }
                : current,
            };
          }
        }
        if (frame?.active) {
          signal.dataDecision = frame.signalDecision;
          signal.providerFeatures = frame.features;
          const base =
            signal.additionalIndicators?.baseContext ??
            (await strategyApi.getDecisionBaseContext());
          if (base)
            signal.additionalIndicators = {
              ...signal.additionalIndicators,
              baseContext: addProviders(base, frame),
            };
        }
        if (coreContextRequirements.has('news')) {
          const { news } = (await strategyApi.getDecisionBaseContext()) ?? {};
          const base = signal.additionalIndicators?.baseContext;
          if (base && news) {
            signal.additionalIndicators = {
              ...signal.additionalIndicators,
              baseContext: withNewsContext(base, news),
            };
          }
        }
        if (portfolioContext)
          signal.additionalIndicators = {
            ...signal.additionalIndicators,
            portfolioContext: await portfolioContext(
              env === 'BACKTEST' || env === 'PARITY'
                ? decision.entryContext.timestamp
                : Date.now(),
            ),
          };
        if (runtimeLineage) signal.runtimeLineage = runtimeLineage;
        if (universe) signal.universe = universe;
        if (assetClass) signal.assetClass = assetClass;
        if (accountId) signal.accountId = accountId;
        if (deploymentId) signal.deploymentId = deploymentId;
        if (runtimeConfigId) {
          signal.runtimeConfigId = runtimeConfigId;
          if (runtimeConfigId !== 'config') {
            signal.signalId = `${signal.signalId}:${runtimeConfigId}`;
          }
        }
        if (strategyRevision) {
          signal.strategyRevision = strategyRevision;
        }
        if (decisionHookCtx.policyProfileId) {
          signal.policyProfileId = decisionHookCtx.policyProfileId;
        }
        signal.riskDecision = assessRuntimeEntryRisk({
          qty: decision.orderPlan.qty,
          entryPrice: decision.entryContext.prices.currentPrice,
          stopLossPrice: decision.orderPlan.stopLossPrice,
          maxLossValue:
            runtimeLineage?.maxLossValue ??
            (config as Record<string, unknown>).MAX_LOSS_VALUE,
        });
      }
      if (frame?.blocked) {
        const reason = frame.blocked;
        if (signal) {
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = reason;
          signal.allocatorDecision = buildRuntimeAdmissionDecision({
            status: 'rejected',
            reason,
          });
          await selectReplayEntry?.({
            decision,
            signal,
            approved: false,
            reason,
          });
        }
        return signal ?? reason;
      }
      const entry = buildHookEntry({
        decision,
        runtime,
      });
      let ml: StrategyHookMlContext | undefined;

      if (signal) {
        try {
          await enrichSignalWithMl({
            signal,
            env,
            ml: runtime.ml,
          });
        } catch (error) {
          await notifyRuntimeError({
            stage: 'enrichSignalWithMl',
            error,
            decision,
            entry,
            market,
          });
          throw error;
        }
        ml = buildMlHookContext({
          signal,
          env,
          ml: runtime.ml,
        });

        await invokeStageHooks(
          'afterEnrichMl',
          decisionManifest?.hooks?.afterEnrichMl,
          {
            ctx: decisionHookCtx,
            market,
            decision,
            entry,
            ml,
          },
          { decision, entry, market },
        );
      }

      let quality: number | undefined;
      let ai: StrategyHookAiContext | undefined;
      if (signal) {
        try {
          await enrichSignalWithMarketContextStages({
            signal,
            env,
            includeHyperliquidWhales: Boolean(researchEntryPolicy),
            ...(researchEntryPolicy ? { coinMarketCapEnabled: true } : {}),
          });
          if (jev) {
            await assessSignalWithJev({
              signal,
              config: jev,
              userName,
              projectRoot,
              strict: env === 'BACKTEST',
              scope:
                runtimeLineage?.deploymentCompositionId ??
                (env === 'BACKTEST' ? 'backtest' : 'runtime'),
            });
          }
          quality = await enrichSignalWithAi({
            signal,
            userName,
            symbol,
            direction: signal.direction,
            env,
            ai: runtime.ai,
            recomputeGate:
              env === 'PARITY' && config.REPLAY_RECOMPUTE_GATE === true,
          });
        } catch (error) {
          await notifyRuntimeError({
            stage: 'enrichSignalWithAi',
            error,
            decision,
            entry,
            market,
          });
          throw error;
        }
        ai = buildAiHookContext({
          env,
          ai: runtime.ai,
          quality,
        });

        await invokeStageHooks(
          'afterEnrichAi',
          decisionManifest?.hooks?.afterEnrichAi,
          {
            ctx: decisionHookCtx,
            market,
            decision,
            entry,
            ml: ml ?? buildMlHookContext({ signal, env, ml: runtime.ml }),
            ai,
          },
          { decision, entry, market },
        );
      }

      const minAiQuality = runtime.ai?.minQuality ?? 4;
      const aiEnabled = runtime.ai?.enabled !== false && runtime.ai != null;
      const policy = buildHookPolicy({
        quality,
        makeOrdersEnabled,
        minAiQuality,
      });
      const shouldMakeOrder = shouldExecuteEntryDecision({
        makeOrdersEnabled,
        env,
        signal,
        ml,
        aiEnabled,
        quality,
        minAiQuality,
      });

      if (entriesPaused) {
        const skipReason = 'RUNTIME_ENTRIES_PAUSED';
        if (signal) {
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = skipReason;
          signal.strategyRevision = strategyRevision;
          signal.allocatorDecision = buildRuntimeAdmissionDecision({
            status: 'rejected',
            reason: skipReason,
          });
        }
        return signal ?? skipReason;
      }

      if (!shouldMakeOrder) {
        if (signal) {
          const skipReason = getEntrySkipReason({
            signal,
            makeOrdersEnabled,
            env,
            ml,
            aiEnabled,
            quality,
            minAiQuality,
          });
          const analysis = signal.aiAnalysis;
          const recoverable =
            skipReason.startsWith('AI_QUALITY_BELOW_MIN (') &&
            runtime.ai?.mode === 'gate' &&
            !runtime.beforePlaceOrder &&
            decision.orderPlan.positionIntent !== 'increase' &&
            analysis != null &&
            Number.isFinite(analysis.quality) &&
            (analysis.direction == null ||
              analysis.direction === signal.direction) &&
            !(
              'structuralHardBlockReasons' in analysis &&
              Array.isArray(analysis.structuralHardBlockReasons) &&
              analysis.structuralHardBlockReasons.length
            ) &&
            !/\bhard[- _]?block\b/i.test(
              JSON.stringify(analysis.qualityReason ?? ''),
            );
          const rejected: Parameters<
            NonNullable<StrategyCreatorParams['selectReplayEntry']>
          >[0] = {
            decision,
            signal,
            approved: false,
            reason: skipReason,
            recoverable,
          };
          const selected = await selectReplayEntry?.(rejected);
          const offer = {
            decision: { ...decision, signal },
            approved: false,
            reason: skipReason,
            ai,
            ml,
            recoverable,
          };
          if (recoverable && selected && rejected.fraction !== undefined) {
            return submitPortfolioEntry({
              offer,
              candle,
              btcCandle,
              fraction: rejected.fraction,
            });
          }
          if (
            recoverable &&
            !portfolioLive &&
            options.defer &&
            env === 'CRON' &&
            accountId &&
            deploymentId
          ) {
            const select = decisionManifest?.groupedEntry?.(config, signal);
            if (select) {
              let submitted = false;
              options.defer({
                symbol,
                select,
                submit(fraction) {
                  if (submitted) throw Error('Repeated grouped entry');
                  submitted = true;
                  return submitPortfolioEntry({
                    offer,
                    candle,
                    btcCandle,
                    fraction,
                  });
                },
              });
            }
          }
          if (
            skipReason.startsWith('AI_QUALITY_BELOW_MIN (') &&
            !runtime.beforePlaceOrder &&
            decision.orderPlan.positionIntent !== 'increase'
          ) {
            portfolioLive?.offer(offer);
          }
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = skipReason;
          signal.allocatorDecision = buildRuntimeAdmissionDecision({
            status: 'not_applicable',
            reason: `ENTRY_POLICY_REJECTED:${skipReason}`,
          });
        }
        return signal ?? decision.code;
      }

      // Evaluate the original signal before queueing a delayed fill. Rejected
      // entries never occupy a position, so later setups are evaluated normally.
      if (
        researchEntryPolicy &&
        (!signal ||
          !(await evaluateResearchEntryPolicy(
            researchEntryPolicy,
            signal,
            (decision) => {
              signal.additionalIndicators = {
                ...signal.additionalIndicators,
                researchEntryDecision: decision,
              };
            },
          )))
      ) {
        if (signal) {
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = 'RESEARCH_ENTRY_POLICY_REJECTED';
        }
        return signal ?? 'RESEARCH_ENTRY_POLICY_REJECTED';
      }
      const entryGate = await invokeGateHooks(
        'beforeEntryGate',
        decisionManifest?.hooks?.beforeEntryGate,
        {
          ...(frame?.active ? { providers: frame.providers } : {}),
          previousCandles(series: 'symbol' | 'btc', count: number) {
            if (
              !Number.isSafeInteger(count) ||
              count < 1 ||
              count > 1536 ||
              !primaryIntervalMs
            )
              return [];
            const history = series === 'btc' ? btcData : data;
            const end = history.length - 1;
            if (end < count || history[end]?.timestamp !== candle.timestamp)
              return [];
            const prior = history.slice(end - count, end);
            return prior.every(
              (bar, i) =>
                bar.timestamp ===
                candle.timestamp - (count - i) * primaryIntervalMs,
            )
              ? prior.map((bar) => ({ ...bar }))
              : [];
          },
          ctx: decisionHookCtx,
          market,
          decision,
          entry,
          policy,
          ml,
          ai,
        },
        { decision, entry, market },
      );
      if (entryGate?.allow === false) {
        const skipReason = entryGate.reason
          ? `HOOK_BEFORE_ENTRY_GATE:${entryGate.reason}`
          : 'HOOK_BEFORE_ENTRY_GATE';
        if (signal) {
          signal.orderStatus = 'skipped';
          signal.orderSkipReason = skipReason;
          signal.allocatorDecision = buildRuntimeAdmissionDecision({
            status: 'rejected',
            reason: skipReason,
          });
        }
        return signal ?? skipReason;
      }

      if (portfolioLive) {
        if (signal && decision.orderPlan.positionIntent !== 'increase') {
          portfolioLive.offer({
            decision: { ...decision, signal },
            approved: true,
            reason: null,
            ai,
            ml,
          });
        }
        return 'PORTFOLIO_ENTRY_DEFERRED';
      }

      if (
        signal &&
        selectReplayEntry &&
        !(await selectReplayEntry({
          decision,
          signal,
          approved: true,
          reason: null,
        }))
      ) {
        signal.orderStatus = 'skipped';
        signal.orderSkipReason = 'PORTFOLIO_SELECTION';
        return signal;
      }

      if (backtestEntryDelayBars > 0) {
        if (signal) {
          signal.allocatorDecision = buildRuntimeAdmissionDecision({
            status: 'approved',
            reason: 'ENTRY_ADMITTED',
          });
        }
        pendingBacktestEntry = {
          lastCountedTimestamp: candle.timestamp,
          delayBars: backtestEntryDelayBars,
          delayBarsRemaining: backtestEntryDelayBars,
          decision,
          runtime,
          manifest: decisionManifest,
          hookCtx: decisionHookCtx,
          policy,
          ml,
          ai,
        };
        return `BACKTEST_ENTRY_DELAY_QUEUED:${backtestEntryDelayBars}`;
      }

      if (signal) {
        signal.allocatorDecision = buildRuntimeAdmissionDecision({
          status: 'approved',
          reason: 'ENTRY_ADMITTED',
        });
      }

      return executeEntryDecision({
        portfolio,
        portfolioTime:
          env === 'BACKTEST' || env === 'PARITY'
            ? candle.timestamp
            : Date.now(),
        connector,
        symbol,
        decision,
        runtime,
        manifest: decisionManifest,
        hookCtx: decisionHookCtx,
        market,
        entry,
        policy,
        ml,
        ai,
        recordRuntimeJournal,
        entryLifecycleScope,
        invokeStageHooks,
        notifyRuntimeError,
      });
    };

    const strategy = (async (
      candle: KlineChartItem,
      btcCandle: KlineChartItem,
      ethCandle?: KlineChartItem,
      defer?: (entry: GroupedEntry) => void,
    ) =>
      runWithDecisionOverride(candle, btcCandle, { ethCandle, defer })) as any;
    strategy.__tradejsUpdateReferenceData = (params: {
      btcBinanceData?: KlineChartData;
      btcCoinbaseData?: KlineChartData;
    }) => indicatorsState.updateReferenceData?.(params);
    strategy.__tradejsFlushBacktestDelayedEntry = flushPendingBacktestEntry;
    strategy.__tradejsHasPendingBacktestEntry = () =>
      pendingBacktestEntry !== null;

    const submitPortfolioEntry: PortfolioChildRuntime['submitPortfolioEntry'] =
      async ({
        offer,
        candle,
        btcCandle,
        confirmation,
        fraction,
        onOrderError,
      }) => {
        const { decision, ai, ml } = offer;
        const { signal, entryContext, orderPlan } = decision;
        if (
          entriesPaused ||
          !isRuntimeOrderExecutionEnabled({ config, env, connector }) ||
          entryContext.symbol !== symbol ||
          signal.symbol !== symbol ||
          entryContext.strategy !== strategyName ||
          signal.strategy !== strategyName ||
          signal.direction !== entryContext.direction ||
          orderPlan.positionIntent === 'increase' ||
          (fraction !== undefined &&
            (confirmation ||
              !Number.isFinite(fraction) ||
              fraction <= 0 ||
              fraction >= 1)) ||
          (confirmation
            ? offer.approved ||
              !offer.reason?.startsWith('AI_QUALITY_BELOW_MIN (')
            : !offer.approved &&
              !(
                offer.recoverable &&
                fraction !== undefined &&
                offer.reason?.startsWith('AI_QUALITY_BELOW_MIN (')
              ))
        )
          return 'PORTFOLIO_ENTRY_NOT_ALLOWED';

        const market = { candle, btcCandle };
        const manifest = resolveManifest(strategyName);
        const runtime = resolveEntryRuntimePolicy({
          decision,
          config,
          manifest,
          policyProfile: getPolicyProfile(),
        });
        const basePrices = entryContext.prices;
        const reducedRisk =
          fraction === undefined ? undefined : config.MAX_LOSS_VALUE * fraction;
        const prepared = confirmation
          ? {
              ...decision,
              entryContext: {
                ...entryContext,
                timestamp: confirmation.timestamp,
                prices: { ...basePrices, currentPrice: confirmation.price },
              },
              orderPlan: {
                ...orderPlan,
                qty: confirmation.qty,
                stopLossDistance: undefined,
              },
              signal: {
                ...signal,
                orderId: undefined,
                timestamp: confirmation.timestamp,
                prices: {
                  ...signal.prices,
                  currentPrice: confirmation.price,
                },
              },
            }
          : decision;
        if (fraction !== undefined) {
          const qty = prepared.orderPlan.qty * fraction;
          if (
            !(
              Number.isFinite(qty) &&
              qty > 0 &&
              reducedRisk &&
              Number.isFinite(reducedRisk) &&
              reducedRisk > 0
            )
          )
            return 'INVALID_REDUCED_RISK';
          prepared.orderPlan = { ...prepared.orderPlan, qty };
          prepared.signal.orderStatus = undefined;
          prepared.signal.orderSkipReason = undefined;
          prepared.signal.riskDecision = assessRuntimeEntryRisk({
            qty,
            entryPrice: basePrices.currentPrice,
            stopLossPrice: orderPlan.stopLossPrice,
            maxLossValue: reducedRisk,
          });
        }
        const hookCtx =
          confirmation || reducedRisk !== undefined
            ? {
                ...getHookCtx(),
                strategyConfig: {
                  ...config,
                  MAX_LOSS_VALUE: confirmation?.risk ?? reducedRisk,
                },
              }
            : getHookCtx();
        const entry = buildHookEntry({ decision: prepared, runtime });
        const policy = buildHookPolicy({
          quality: ai?.quality,
          makeOrdersEnabled: true,
          minAiQuality: runtime.ai?.minQuality ?? 4,
        });
        const confirmed =
          confirmation && plan
            ? await resolveDataFrame(
                plan,
                confirmation.timestamp,
                signal.dataDecision?.manifestHash,
              )
            : undefined;
        if (confirmation) {
          if (confirmed?.blocked) return confirmed.blocked;
          if (confirmed?.active) {
            prepared.signal.dataDecision = confirmed.signalDecision;
            const base = prepared.signal.additionalIndicators?.baseContext;
            if (base)
              prepared.signal.additionalIndicators = {
                ...prepared.signal.additionalIndicators,
                baseContext: addProviders(base, confirmed),
              };
          }
        }
        if (confirmation || !offer.approved) {
          const gate = await invokeGateHooks(
            'beforeEntryGate',
            manifest?.hooks?.beforeEntryGate,
            {
              ...(confirmed?.active ? { providers: confirmed.providers } : {}),
              ctx: hookCtx,
              market,
              decision: prepared,
              entry,
              policy,
              ml,
              ai,
            },
            { decision: prepared, entry, market },
          );
          if (gate?.allow === false)
            return 'PORTFOLIO_CONFIRMATION_BLOCKED_BY_HOOK';
          if (confirmation)
            prepared.signal.riskDecision = assessRuntimeEntryRisk({
              qty: confirmation.qty,
              entryPrice: confirmation.price,
              stopLossPrice: orderPlan.stopLossPrice,
              maxLossValue: confirmation.risk,
            });
        }
        prepared.signal.allocatorDecision = buildRuntimeAdmissionDecision({
          status: 'approved',
          reason: 'ENTRY_ADMITTED',
        });
        const outcome = await executeEntryDecision({
          portfolio,
          portfolioTime: Date.now(),
          connector,
          symbol,
          decision: prepared,
          runtime,
          manifest,
          hookCtx,
          market,
          entry,
          policy,
          ml,
          ai,
          recordRuntimeJournal,
          entryLifecycleScope,
          invokeStageHooks,
          notifyRuntimeError,
        }).catch((error: unknown) => {
          if (prepared.signal.orderStatus === 'failed') {
            onOrderError?.(prepared.signal);
          }
          throw error;
        });
        return outcome ?? 'PORTFOLIO_ORDER_UNAVAILABLE';
      };
    if (portfolioLive) {
      strategy.reconcilePortfolio = async () => {
        await portfolio?.tick(Date.now());
      };
      strategy.occupiedSymbols = async () => {
        if (!portfolio) throw Error('Missing portfolio coordinator');
        return portfolio.occupiedSymbols(Date.now());
      };
      strategy.submitPortfolioEntry = submitPortfolioEntry;
    }

    const resolvedDetectorKey = detectorKey?.(config);
    if (!plan && resolvedDetectorKey && detectorNoSignalSkipReason) {
      const canFastAdvanceDetectorNoSignal =
        env === 'BACKTEST' &&
        getProjectHookList('onBar').length === 0 &&
        getProjectHookList('afterCoreDecision').length === 0 &&
        getProjectHookList('afterBarDecision').length === 0 &&
        getProjectHookList('onSkip').length === 0 &&
        !strategyManifest?.hooks?.onBar &&
        !strategyManifest?.hooks?.afterCoreDecision &&
        !strategyManifest?.hooks?.afterBarDecision &&
        !strategyManifest?.hooks?.onSkip;
      strategy.detectorFanoutKey = [strategyName, resolvedDetectorKey].join(
        ':',
      );
      strategy.detectorNoSignalSkipReason = detectorNoSignalSkipReason;
      strategy.canFastAdvanceDetectorNoSignal = canFastAdvanceDetectorNoSignal;
      if (canFastAdvanceDetectorNoSignal) {
        strategy.advanceDetectorNoSignal = (
          candle: KlineChartItem,
          btcCandle: KlineChartItem,
          code: string,
        ) => {
          appendCurrentMarketData(candle, btcCandle);
          indicatorsState.setCurrentBar(
            candle,
            btcCandle,
            resolveEthCandle(candle),
          );
          return Promise.resolve(code);
        };
      }
      strategy.skipDetectorNoSignal = (
        candle: KlineChartItem,
        btcCandle: KlineChartItem,
        code: string,
      ) =>
        runWithDecisionOverride(candle, btcCandle, {
          coreDecisionOverride: strategyApi.skip(code),
        });
    }

    return strategy;
  };

  if (detectorKey) {
    creator.detectorKey = detectorKey as StrategyCreator['detectorKey'];
  }
  if (detectorNoSignalSkipReason) {
    creator.detectorNoSignalSkipReason = detectorNoSignalSkipReason;
  }

  return creator;
};
