import {
  beginEntryLifecycle,
  type EntryLifecycleScope,
} from '../diagnostics/entryLifecycle';
import { withEntryOrderSafety } from './entryOrderSafety';
import type { PortfolioCoordinator } from '../portfolio';
import { logger } from '@tradejs/infra/logger';
import {
  executeEntryOrder,
  getOrderArrivalSnapshot,
  updatePositionProtection,
  validateEntryProtectionAtArrival,
  createEntrySubmissionValidation,
} from '../strategyHelpers/runtime';
import {
  resolveEntryExecutionLimits,
  resolveEntryStopLossPrice,
  EntrySubmissionValidationError,
} from './entryExecutionValidation';
import {
  createRuntimeOrderId,
  getActiveRuntimeTrade,
  markRuntimeTradeClosed,
} from '../runtimeJournal';
import {
  BACKTEST_WARNING_CODES,
  type Connector,
  type RuntimeStrategyCloseNotification,
  type Signal,
  type StrategyDecision,
  type StrategyHookAiContext,
  type StrategyHookCtx,
  type StrategyHookEntryContext,
  type StrategyHookMarketContext,
  type StrategyHookMlContext,
  type StrategyHookPolicyContext,
  type StrategyHookStage,
  type StrategyManifest,
} from '@tradejs/types';
import type { ResolvedEntryRuntime } from './runtimeEntryPolicy';
import { buildRuntimeAdmissionDecision } from './runtimeDecisionTelemetry';

type EntryDecision = Extract<StrategyDecision, { kind: 'entry' }>;
type ExitDecision = Extract<StrategyDecision, { kind: 'exit' }>;
type ProtectDecision = Extract<StrategyDecision, { kind: 'protect' }>;
type HookCandleMarket = Required<
  Pick<StrategyHookMarketContext, 'candle' | 'btcCandle'>
>;

const buildExitOrderSignal = ({
  strategyName,
  symbol,
  decision,
}: {
  strategyName?: string;
  symbol: string;
  decision: ExitDecision;
}): Signal | undefined => {
  if (!strategyName) {
    return undefined;
  }

  return {
    signalId: `${strategyName}:${symbol}:exit:${decision.closePlan.timestamp}`,
    strategy: strategyName,
    symbol,
    interval: '15',
    direction: decision.closePlan.direction,
    timestamp: decision.closePlan.timestamp,
    figures: {},
    indicators: {},
    prices: {
      currentPrice: decision.closePlan.price,
      takeProfitPrice: decision.closePlan.price,
      stopLossPrice: decision.closePlan.price,
      riskRatio: 0,
    },
    additionalIndicators: {
      exit: {
        code: decision.code,
      },
    },
  };
};

export const handleExitDecision = async ({
  connector,
  userName,
  strategyName,
  symbol,
  decision,
  market,
  onRuntimeClose,
  onRuntimeError,
}: {
  connector: Connector;
  userName?: string;
  strategyName?: string;
  symbol: string;
  decision: ExitDecision;
  market: HookCandleMarket;
  onRuntimeClose?: (event: RuntimeStrategyCloseNotification) => void;
  onRuntimeError?: (params: {
    stage: StrategyHookStage;
    error: unknown;
    decision: ExitDecision;
    market: HookCandleMarket;
  }) => Promise<void>;
}) => {
  try {
    let activeTradeForClose: Awaited<ReturnType<typeof getActiveRuntimeTrade>> =
      null;
    if (userName) {
      const activeTrade = await getActiveRuntimeTrade({
        userName,
        symbol,
        accountId: connector.accountId,
        deploymentId: connector.deploymentId,
      });
      if (!activeTrade) {
        logger.warn(
          '[%s] blocked closePosition for untracked runtime position: %s',
          strategyName ?? 'unknown',
          symbol,
        );
        return 'CLOSE_BLOCKED_BY_UNTRACKED_POSITION';
      }

      if (!strategyName || activeTrade.strategy !== strategyName) {
        logger.warn(
          '[%s] blocked closePosition for foreign runtime position: %s ownedBy=%s',
          strategyName ?? 'unknown',
          symbol,
          activeTrade.strategy,
        );
        return 'CLOSE_BLOCKED_BY_FOREIGN_STRATEGY_POSITION';
      }

      activeTradeForClose = activeTrade;
    }

    await connector.closePosition({
      symbol,
      price: decision.closePlan.price,
      timestamp: decision.closePlan.timestamp,
      direction: decision.closePlan.direction,
      signal: buildExitOrderSignal({
        strategyName,
        symbol,
        decision,
      }),
    });
    const closedTrade = await markRuntimeTradeClosed({
      userName,
      strategy: strategyName,
      symbol,
      exitPrice: decision.closePlan.price,
      exitTimestamp: decision.closePlan.timestamp,
      exitType: 'exit',
      accountId: connector.accountId,
      deploymentId: connector.deploymentId,
    });
    const trade = closedTrade ?? activeTradeForClose;
    if (trade && strategyName) {
      try {
        onRuntimeClose?.({
          userName,
          strategy: strategyName,
          deploymentId: connector.deploymentId,
          openedByStrategy: trade.strategy,
          symbol,
          direction: trade.direction,
          code: decision.code,
          orderId: trade.orderId,
          signalId: trade.signalId,
          qty: trade.qty,
          entryPrice: trade.entryPrice,
          entryTimestamp: trade.entryTimestamp,
          exitPrice: closedTrade?.exitPrice ?? decision.closePlan.price,
          exitTimestamp:
            closedTrade?.exitTimestamp ?? decision.closePlan.timestamp,
          closedPnl: closedTrade?.closedPnl ?? trade.closedPnl ?? null,
          exitType: closedTrade?.exitType ?? 'exit',
        });
      } catch (notificationError) {
        logger.error(
          'runtime close notification error: %s %s',
          symbol,
          notificationError,
        );
      }
    }
  } catch (err) {
    await onRuntimeError?.({
      stage: 'closePosition',
      error: err,
      decision,
      market,
    });
    logger.error('close order error: %s %s', symbol, err);
    return 'ORDER_ERROR';
  }

  return decision.code;
};

export const handleProtectDecision = async ({
  connector,
  symbol,
  decision,
  market,
  onRuntimeError,
}: {
  connector: Connector;
  symbol: string;
  decision: ProtectDecision;
  market: HookCandleMarket;
  onRuntimeError?: (params: {
    stage: StrategyHookStage;
    error: unknown;
    decision: ProtectDecision;
    market: HookCandleMarket;
  }) => Promise<void>;
}) => {
  try {
    await updatePositionProtection({
      connector,
      symbol,
      direction: decision.protectPlan.direction,
      takeProfits: decision.protectPlan.takeProfits ?? [],
      stopLossPrice: decision.protectPlan.stopLossPrice ?? null,
    });
  } catch (err) {
    await onRuntimeError?.({
      stage: 'protectPosition',
      error: err,
      decision,
      market,
    });
    logger.error('protect position error: %s %s', symbol, err);
    return 'ORDER_ERROR';
  }

  return decision.code;
};

const executeAdmittedEntryDecision = async ({
  connector,
  symbol,
  decision,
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
  markPortfolioSubmitted,
  rejectPortfolioSubmission,
}: {
  markPortfolioSubmitted?: (
    qty: number,
    beforeCommit?: (id: string) => Promise<void>,
  ) => Promise<string>;
  rejectPortfolioSubmission?: (retrying?: boolean) => Promise<void>;
  connector: Connector;
  symbol: string;
  decision: EntryDecision;
  runtime: ResolvedEntryRuntime;
  manifest?: StrategyManifest;
  hookCtx: StrategyHookCtx;
  market: HookCandleMarket;
  entry: StrategyHookEntryContext;
  policy: StrategyHookPolicyContext;
  ml?: StrategyHookMlContext;
  ai?: StrategyHookAiContext;
  recordRuntimeJournal: boolean;
  entryLifecycleScope?: EntryLifecycleScope;
  invokeStageHooks: <TReturn = unknown>(
    stage: StrategyHookStage,
    hook: ((params: any) => Promise<TReturn> | TReturn) | undefined,
    params: any,
    errorContext?: {
      decision?: StrategyDecision;
      entry?: StrategyHookEntryContext;
      market?: StrategyHookMarketContext;
    },
  ) => Promise<TReturn | undefined>;
  notifyRuntimeError: (params: {
    stage: StrategyHookStage;
    error: unknown;
    decision?: StrategyDecision;
    entry?: StrategyHookEntryContext;
    market?: StrategyHookMarketContext;
  }) => Promise<void>;
}) => {
  const signal = decision.signal;
  const beforePlaceOrder = async () => {
    await invokeStageHooks(
      'beforePlaceOrder',
      manifest?.hooks?.beforePlaceOrder,
      {
        ctx: hookCtx,
        market,
        decision,
        entry,
        policy,
        ml,
        ai,
      },
      { decision, entry, market },
    );
    try {
      await runtime.beforePlaceOrder?.();
    } catch (error) {
      await notifyRuntimeError({
        stage: 'runtime.beforePlaceOrder',
        error,
        decision,
        entry,
        market,
      });
      throw error;
    }
  };
  let lifecycle: Awaited<ReturnType<typeof beginEntryLifecycle>> | undefined;
  try {
    if (signal) {
      if (entryLifecycleScope) {
        lifecycle = await beginEntryLifecycle({
          ...entryLifecycleScope,
          admittedAt: Date.now(),
          strategy: signal.strategy,
          strategyRevision:
            signal.runtimeLineage?.strategyRevision ??
            signal.strategyRevision ??
            null,
          deploymentCompositionId:
            signal.runtimeLineage?.deploymentCompositionId ?? null,
          symbol,
          signalId: signal.signalId,
        });
        if (!connector.getEntryExecutionFills)
          throw new Error('ENTRY_LIFECYCLE_CONNECTOR_UNSUPPORTED');
      }
      await executeEntryOrder({
        connector,
        ...(lifecycle
          ? {
              prepareEntrySubmission: lifecycle.prepare,
              observeEntryOrder: lifecycle.observeOrder,
            }
          : {}),
        userName: hookCtx.userName,
        symbol,
        direction: decision.entryContext.direction,
        qty: decision.orderPlan.qty,
        currentPrice: decision.entryContext.prices.currentPrice,
        timestamp: decision.entryContext.timestamp,
        takeProfits: decision.orderPlan.takeProfits,
        stopLossPrice: decision.orderPlan.stopLossPrice,
        stopLossDistance: decision.orderPlan.stopLossDistance,
        positionIntent: decision.orderPlan.positionIntent,
        ...(Number.isFinite(Number(hookCtx.strategyConfig.LEVERAGE))
          ? { leverage: Number(hookCtx.strategyConfig.LEVERAGE) }
          : {}),
        signal,
        beforePlaceOrder,
        markPortfolioSubmitted,
        rejectPortfolioSubmission,
        recordRuntimeTrade: recordRuntimeJournal,
        executionLimits: resolveEntryExecutionLimits(
          hookCtx.strategyConfig,
          decision.entryContext.direction,
        ),
      });
      await invokeStageHooks(
        'afterPlaceOrder',
        manifest?.hooks?.afterPlaceOrder,
        {
          ctx: hookCtx,
          market,
          decision,
          entry,
          policy,
          ml,
          ai,
          order: {
            result: signal,
          },
        },
        { decision, entry, market },
      );
      return signal;
    }

    await beforePlaceOrder();
    const { direction, prices } = decision.entryContext;
    const { stopLossPrice, stopLossDistance, takeProfits } = decision.orderPlan;
    const beforeSubmit = createEntrySubmissionValidation({
      connector,
      symbol,
      direction: decision.entryContext.direction,
      takeProfits,
      stopLossPrice,
      stopLossDistance,
      limits: resolveEntryExecutionLimits(
        hookCtx.strategyConfig,
        decision.entryContext.direction,
      ),
    });
    if (!beforeSubmit) {
      const arrivalSnapshot = await getOrderArrivalSnapshot({
        connector,
        symbol,
      });
      validateEntryProtectionAtArrival({
        direction: decision.entryContext.direction,
        signalPrice: decision.entryContext.prices.currentPrice,
        bid: arrivalSnapshot.bid,
        ask: arrivalSnapshot.ask,
        arrivalMid: arrivalSnapshot.arrivalMid,
        takeProfits,
        stopLossPrice: resolveEntryStopLossPrice(
          direction,
          (direction === 'LONG' ? arrivalSnapshot.ask : arrivalSnapshot.bid) ??
            arrivalSnapshot.arrivalMid ??
            prices.currentPrice,
          stopLossPrice,
          stopLossDistance,
        ),
      });
    }
    const orderId = createRuntimeOrderId(hookCtx.strategyName);
    await withEntryOrderSafety({
      connector,
      userName: hookCtx.userName,
      symbol,
      direction,
      orderId,
      execute: async (safeConnector) => {
        const orderPlaced = await safeConnector.placeOrder({
          orderId,
          symbol,
          qty: decision.orderPlan.qty,
          price: decision.entryContext.prices.currentPrice,
          timestamp: decision.entryContext.timestamp,
          direction: decision.entryContext.direction,
          positionIntent: decision.orderPlan.positionIntent,
          ...(beforeSubmit ? { beforeSubmit } : {}),
          ...(Number.isFinite(Number(hookCtx.strategyConfig.LEVERAGE))
            ? { leverage: Number(hookCtx.strategyConfig.LEVERAGE) }
            : {}),
        });

        if (!orderPlaced) {
          throw new Error('PLACE_ORDER_FAILED');
        }

        try {
          const fill =
            stopLossDistance == null
              ? null
              : await safeConnector.getPosition(symbol);
          const filledStop = resolveEntryStopLossPrice(
            direction,
            fill?.price ?? prices.currentPrice,
            stopLossPrice,
            stopLossDistance,
          );
          if (
            stopLossDistance != null &&
            (fill?.direction !== direction ||
              !fill.qty ||
              !Number.isFinite(fill.price) ||
              !Number.isFinite(filledStop) ||
              filledStop <= 0)
          ) {
            throw new Error('FILL_RELATIVE_STOP_UNAVAILABLE');
          }
          await updatePositionProtection({
            connector: safeConnector,
            symbol,
            direction,
            qty: fill?.qty ?? decision.orderPlan.qty,
            takeProfits,
            stopLossPrice: filledStop,
          });
        } catch (error) {
          if (!safeConnector.getEntryPositionObservation)
            await safeConnector.closePosition({
              symbol,
              price: decision.entryContext.prices.currentPrice,
              timestamp: decision.entryContext.timestamp,
              direction: decision.entryContext.direction,
            });
          throw error;
        }
      },
    });

    await invokeStageHooks(
      'afterPlaceOrder',
      manifest?.hooks?.afterPlaceOrder,
      {
        ctx: hookCtx,
        market,
        decision,
        entry,
        policy,
        ml,
        ai,
        order: {
          result: decision.code,
        },
      },
      { decision, entry, market },
    );
  } catch (err) {
    if (err instanceof EntrySubmissionValidationError) {
      if (signal) {
        signal.orderStatus = 'skipped';
        signal.orderSkipReason = err.message;
        signal.allocatorDecision = {
          stage: 'runtime_admission',
          status: 'rejected',
          reason: err.message,
        };
      }
      logger.warn(
        'entry rejected before submission: %s %s',
        symbol,
        err.message,
      );
      return signal ?? err.message;
    }

    if (signal) {
      signal.orderStatus = 'failed';
      if (
        typeof signal.orderFailureReason !== 'string' ||
        !signal.orderFailureReason.trim()
      ) {
        signal.orderFailureReason =
          typeof (err as Error)?.message === 'string' &&
          (err as Error).message.trim()
            ? (err as Error).message.trim()
            : undefined;
      }
    }
    await notifyRuntimeError({
      stage: 'placeOrder',
      error: err,
      decision,
      entry,
      market,
    });
    if (
      (err as Error)?.message ===
      BACKTEST_WARNING_CODES.TAKE_PROFIT_CROSSED_BEFORE_ENTRY
    ) {
      logger.warn('order warning: %s %s', symbol, err);
    } else {
      logger.error('order error: %s %s', symbol, err);
    }
    return signal ?? 'ORDER_ERROR';
  } finally {
    await lifecycle?.finish();
  }

  return signal ?? decision.code;
};

export async function executeEntryDecision(
  params: Parameters<typeof executeAdmittedEntryDecision>[0] & {
    portfolio?: PortfolioCoordinator;
    portfolioTime?: number;
  },
) {
  if (!params.portfolio) return executeAdmittedEntryDecision(params);
  const { decision, portfolio } = params;
  const signal = decision.signal;
  if (!signal || decision.orderPlan.positionIntent === 'increase')
    return 'PORTFOLIO_REQUIRES_NEW_SIGNAL_POSITION';
  const initialOrderId = (signal.orderId ??= createRuntimeOrderId(
    signal.strategy,
  ));
  const result = await withEntryOrderSafety({
    connector: params.connector,
    userName: params.hookCtx.userName,
    symbol: params.symbol,
    direction: decision.entryContext.direction,
    orderId: initialOrderId,
    execute: (safeConnector) =>
      portfolio.submit(
        params.portfolioTime ?? decision.entryContext.timestamp,
        {
          id: initialOrderId,
          signalId: signal.signalId,
          strategy: signal.strategy,
          symbol: params.symbol,
          direction: decision.entryContext.direction,
          qty: decision.orderPlan.qty,
          timestamp: decision.entryContext.timestamp,
        },
        (markPortfolioSubmitted, rejectPortfolioSubmission) =>
          executeAdmittedEntryDecision({
            ...params,
            connector: safeConnector,
            markPortfolioSubmitted,
            rejectPortfolioSubmission,
          }),
      ),
  });
  if (result.reason) {
    signal.allocatorDecision = buildRuntimeAdmissionDecision({
      status: 'rejected',
      reason: result.reason,
    });
    signal.orderStatus = 'failed';
    signal.orderFailureReason = result.reason;
    return signal;
  }
  return result.value;
}
