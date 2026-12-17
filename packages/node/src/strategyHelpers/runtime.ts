import { withEntryOrderSafety } from '../strategy/entryOrderSafety';
import { logger } from '@tradejs/infra/logger';
import { FEE_PERCENT } from '@tradejs/core/constants';
import {
  buildMlFeatures,
  buildMlTrainingRow,
  fetchMlThreshold,
  trimMlTrainingRowWindows,
} from '@tradejs/infra/ml';
import {
  Connector,
  Order,
  Direction,
  Signal,
  SignalAnalysis,
  StrategyRuntimeAiOptions,
  StrategyRuntimeMlOptions,
  RuntimeTradeFillSource,
  RuntimeTradeTelemetryQuality,
  Tp,
} from '@tradejs/types';
import {
  resolveEntryStopLossPrice,
  type EntryExecutionLimits,
} from '../strategy/entryExecutionValidation';
import {
  createEntrySubmissionValidation,
  getOrderArrivalSnapshot,
  validateEntryProtectionAtArrival,
} from '../strategy/entrySubmissionValidation';
export {
  createEntrySubmissionValidation,
  getOrderArrivalSnapshot,
  validateEntryProtectionAtArrival,
} from '../strategy/entrySubmissionValidation';
import { askAI, runAiPromptLocal } from '../ai';
import { buildMlPayload } from '../mlPayload';
import { getTradejsProjectCwd } from '../tradejsConfig';
import {
  createRuntimeOrderId,
  recordRuntimeTradeIncrease,
  recordRuntimeTradeOpen,
} from '../runtimeJournal';
import { enrichSignalWithMarketContextStages } from './marketContextStages';

interface EnrichSignalWithMlAiParams {
  signal: Signal;
  userName?: string;
  symbol: string;
  direction: Direction;
  env: string;
  ml?: StrategyRuntimeMlOptions;
  ai?: StrategyRuntimeAiOptions;
}

const formatAiError = (err: unknown): string => {
  const error = err as {
    message?: unknown;
    status?: unknown;
    code?: unknown;
    type?: unknown;
    error?: unknown;
  };

  const safeJson = (value: unknown) => {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  };

  const details = {
    message: String(error?.message ?? 'unknown'),
    status: error?.status ?? null,
    code: error?.code ?? null,
    type: error?.type ?? null,
    providerError: error?.error ?? null,
  };

  return safeJson(details);
};

const resolveAiQuality = (
  analysis: Partial<SignalAnalysis> | undefined,
  direction: Direction,
): number | undefined => {
  if (typeof analysis?.quality !== 'number') {
    return undefined;
  }

  const normalizedQuality = Math.round(analysis.quality);
  const aiApprovedCurrentTrade = analysis.direction === direction;
  // Direction mismatch should penalize quality instead of hard-blocking.
  return aiApprovedCurrentTrade ? normalizedQuality : 0;
};

const findReplayAiAnalysis = ({
  signal,
  direction,
  ai,
}: {
  signal: Signal;
  direction: Direction;
  ai?: StrategyRuntimeAiOptions;
}): Partial<SignalAnalysis> | undefined => {
  const snapshots = ai?.replayAnalyses;
  if (!Array.isArray(snapshots) || !snapshots.length) {
    return undefined;
  }

  let best: { diff: number; analysis: Partial<SignalAnalysis> } | null = null;

  for (const snapshot of snapshots) {
    if (
      snapshot.symbol !== signal.symbol ||
      snapshot.direction !== direction ||
      (snapshot.strategy && snapshot.strategy !== signal.strategy)
    ) {
      continue;
    }

    const toleranceMs = Math.max(0, Number(snapshot.toleranceMs ?? 0));
    const diff = Math.abs(snapshot.timestamp - signal.timestamp);
    if (diff > toleranceMs || (best && diff >= best.diff)) {
      continue;
    }

    best = {
      diff,
      analysis: snapshot.analysis,
    };
  }

  return best?.analysis;
};

export const enrichSignalWithMl = async ({
  signal,
  env,
  ml,
}: Pick<
  EnrichSignalWithMlAiParams,
  'signal' | 'env' | 'ml'
>): Promise<void> => {
  if (
    env !== 'BACKTEST' &&
    ml &&
    ml.enabled !== false &&
    ml.strategyConfig &&
    typeof ml.mlThreshold === 'number'
  ) {
    const strategy = signal.strategy;
    const fullRow = buildMlTrainingRow(
      buildMlPayload({
        signal,
        context: {
          strategyConfig: ml.strategyConfig,
          strategyName: strategy,
          symbol: signal.symbol,
        },
      }),
      null,
    );
    const row = trimMlTrainingRowWindows(fullRow, 5);
    const features = buildMlFeatures(row);
    const mlResult = await fetchMlThreshold({
      strategy: ml.modelKey ?? strategy,
      features,
      threshold: ml.mlThreshold,
      projectRoot: getTradejsProjectCwd(),
    });

    if (mlResult) {
      signal.ml = mlResult;
    }
  }
};

export const enrichSignalWithAi = async ({
  signal,
  symbol,
  userName,
  direction,
  env,
  ai,
  recomputeGate = false,
}: Pick<
  EnrichSignalWithMlAiParams,
  'signal' | 'userName' | 'symbol' | 'direction' | 'env' | 'ai'
> & { recomputeGate?: boolean }): Promise<number | undefined> => {
  if (
    recomputeGate &&
    (env !== 'PARITY' || ai?.mode !== 'gate' || ai.enabled === false)
  ) {
    throw new Error(
      'Independent gate replay requires an enabled local gate in PARITY mode',
    );
  }
  if (ai?.enabled === false) {
    return undefined;
  }

  if (env === 'PARITY' && !recomputeGate) {
    const replayAnalysis = findReplayAiAnalysis({ signal, direction, ai });
    if (replayAnalysis) {
      signal.aiAnalysis = replayAnalysis;
      return resolveAiQuality(replayAnalysis, direction);
    }
  }

  if (env === 'BACKTEST') {
    return undefined;
  }

  if (ai?.mode === 'gate') {
    const gateAnalysis = await runAiPromptLocal(signal);
    const gateQuality = resolveAiQuality(gateAnalysis, direction);
    signal.aiAnalysis = gateAnalysis;
    return gateQuality;
  }

  try {
    const analysis = await askAI(signal, { userName });
    signal.aiAnalysis = analysis;
    return resolveAiQuality(analysis, direction);
  } catch (err) {
    logger.error('AI analysis error: %s %s', symbol, formatAiError(err));
  }

  return undefined;
};

export const enrichSignalWithMlAi = async ({
  signal,
  userName,
  symbol,
  direction,
  env,
  ml,
  ai,
}: EnrichSignalWithMlAiParams): Promise<number | undefined> => {
  await enrichSignalWithMarketContextStages({ signal, env });
  await enrichSignalWithMl({ signal, env, ml });
  return enrichSignalWithAi({ signal, userName, symbol, direction, env, ai });
};

interface ExecuteEntryOrderParams {
  connector: Connector;
  userName?: string;
  symbol: string;
  direction: Direction;
  qty: number;
  currentPrice: number;
  timestamp: number;
  takeProfits: Tp[];
  stopLossPrice: number | null;
  stopLossDistance?: number;
  positionIntent?: 'open' | 'increase';
  leverage?: number;
  signal: Signal;
  prepareEntrySubmission?: Order['prepareEntrySubmission'];
  observeEntryOrder?: Order['observeEntryOrder'];
  beforePlaceOrder?: () => Promise<void>;
  recordRuntimeTrade?: boolean;
  executionLimits?: EntryExecutionLimits;
  markPortfolioSubmitted?: (
    qty: number,
    beforeCommit?: (id: string) => Promise<void>,
  ) => Promise<string>;
  rejectPortfolioSubmission?: (retrying?: boolean) => Promise<void>;
}

const resolveRuntimeTelemetryQuality = ({
  signalClosePrice,
  arrivalMid,
  orderSubmitTime,
  orderAckTime,
  fillAvgPrice,
  fillTime,
}: {
  signalClosePrice: number | null;
  arrivalMid: number | null;
  orderSubmitTime: number | null;
  orderAckTime: number | null;
  fillAvgPrice: number | null;
  fillTime: number | null;
}): RuntimeTradeTelemetryQuality => {
  if (
    signalClosePrice != null &&
    arrivalMid != null &&
    orderSubmitTime != null &&
    orderAckTime != null &&
    fillAvgPrice != null &&
    fillTime != null
  ) {
    return 'full';
  }

  if (fillAvgPrice != null && (arrivalMid != null || orderSubmitTime != null)) {
    return 'partial';
  }

  if (fillAvgPrice != null) {
    return 'price_only';
  }

  return 'none';
};

const applyProtectiveOrders = async ({
  connector,
  symbol,
  direction,
  qty,
  takeProfits,
  stopLossPrice,
}: {
  connector: Connector;
  symbol: string;
  direction: Direction;
  qty?: number;
  takeProfits: Tp[];
  stopLossPrice: number | null;
}) => {
  if (connector.setPositionProtection) {
    const protectionOk = await connector.setPositionProtection({
      symbol,
      direction,
      qty,
      takeProfits,
      stopLossPrice,
    });

    if (!protectionOk) {
      throw new Error('SET_POSITION_PROTECTION_FAILED');
    }

    return;
  }

  if (Array.isArray(takeProfits) && takeProfits.length > 0) {
    const tpOk = await connector.setTakeProfits({
      symbol,
      direction,
      qty,
      takeProfits,
    });

    if (!tpOk) {
      throw new Error('SET_TAKE_PROFITS_FAILED');
    }
  }

  if (typeof stopLossPrice === 'number' && Number.isFinite(stopLossPrice)) {
    const slOk = await connector.setStopLoss({
      symbol,
      direction,
      stopLossPrice,
    });

    if (!slOk) {
      throw new Error('SET_STOP_LOSS_FAILED');
    }
  }
};

export const executeEntryOrder = async (
  params: ExecuteEntryOrderParams,
): Promise<number> => {
  const orderId =
    params.signal.orderId || createRuntimeOrderId(params.signal.strategy);
  params.signal.orderId = orderId;
  try {
    return await withEntryOrderSafety({
      connector: params.connector,
      userName: params.userName,
      symbol: params.symbol,
      direction: params.direction,
      orderId,
      execute: (connector) =>
        executeEntryOrderInternal({ ...params, connector }),
    });
  } catch (error) {
    params.signal.orderStatus = 'failed';
    params.signal.orderFailureReason =
      error instanceof Error ? error.message : 'ENTRY_ORDER_FAILED';
    throw error;
  }
};

const executeEntryOrderInternal = async ({
  connector,
  userName,
  symbol,
  direction,
  qty,
  currentPrice,
  timestamp,
  takeProfits,
  stopLossPrice,
  stopLossDistance,
  positionIntent = 'open',
  signal,
  prepareEntrySubmission,
  observeEntryOrder,
  beforePlaceOrder,
  recordRuntimeTrade = true,
  leverage,
  executionLimits,
  markPortfolioSubmitted,
  rejectPortfolioSubmission,
}: ExecuteEntryOrderParams): Promise<number> => {
  await beforePlaceOrder?.();
  const previousPosition =
    positionIntent === 'increase' ? await connector.getPosition(symbol) : null;
  let orderId = signal.orderId || createRuntimeOrderId(signal.strategy);
  const signalTimestamp = signal.timestamp;
  const signalClosePrice = currentPrice;
  signal.orderId = orderId;
  signal.orderQty = qty;
  signal.orderValue = qty * currentPrice;
  signal.orderFailureCode = undefined;
  signal.orderFailureReason = undefined;

  let arrivalSnapshot = {
    arrivalSnapshotTime: Date.now(),
    arrivalSource: 'unavailable',
    bid: null as number | null,
    ask: null as number | null,
    arrivalMid: null as number | null,
    spreadBps: null as number | null,
  };
  let orderSubmitTime = Date.now();
  const beforeSubmit = createEntrySubmissionValidation({
    connector,
    symbol,
    direction,
    takeProfits,
    stopLossPrice,
    stopLossDistance,
    limits: executionLimits,
    onValidated: (snapshot, economics) => {
      arrivalSnapshot = snapshot;
      orderSubmitTime = Date.now();
      if (executionLimits?.maxLossValue != null) {
        signal.riskDecision = {
          stage: 'order_plan',
          status: economics.riskExceeded ? 'warning' : 'approved',
          reason: economics.riskExceeded
            ? 'ENTRY_RISK_EXCEEDS_MAX_LOSS_AT_SUBMISSION'
            : 'PLANNED_LOSS_WITHIN_MAX_LOSS_VALUE',
          plannedLossValue: economics.plannedLossValue,
          maxLossValue: executionLimits.maxLossValue,
          limitUtilization:
            economics.plannedLossValue / executionLimits.maxLossValue,
          enforced: false,
        };
      }
    },
  });
  if (!beforeSubmit) {
    arrivalSnapshot = await getOrderArrivalSnapshot({ connector, symbol });
    try {
      validateEntryProtectionAtArrival({
        direction,
        signalPrice: currentPrice,
        bid: arrivalSnapshot.bid,
        ask: arrivalSnapshot.ask,
        arrivalMid: arrivalSnapshot.arrivalMid,
        takeProfits,
        stopLossPrice: resolveEntryStopLossPrice(
          direction,
          (direction === 'LONG' ? arrivalSnapshot.ask : arrivalSnapshot.bid) ??
            arrivalSnapshot.arrivalMid ??
            currentPrice,
          stopLossPrice,
          stopLossDistance,
        ),
      });
    } catch (error) {
      signal.orderStatus = 'failed';
      signal.orderFailureReason = (error as Error).message;
      throw error;
    }
    orderSubmitTime = Date.now();
  }
  const orderPlaced = await connector.placeOrder({
    symbol,
    qty,
    price: currentPrice,
    isLimit: false,
    positionIntent,
    timestamp,
    direction,
    ...(typeof leverage === 'number' && Number.isFinite(leverage)
      ? { leverage }
      : {}),
    orderId,
    signal,
    ...(prepareEntrySubmission ? { prepareEntrySubmission } : {}),
    ...(observeEntryOrder ? { observeEntryOrder } : {}),
    ...(rejectPortfolioSubmission
      ? { onRejected: rejectPortfolioSubmission }
      : {}),
    ...(beforeSubmit || markPortfolioSubmitted
      ? {
          beforeSubmit: async (context: {
            qty: number;
            executionPrice?: number;
            beforeAdmission?: (id: string) => Promise<void>;
          }) => {
            await beforeSubmit?.(context);
            return markPortfolioSubmitted?.(
              context.qty,
              context.beforeAdmission,
            );
          },
        }
      : {}),
  });
  const orderAckTime = Date.now();
  if (signal.orderId) orderId = signal.orderId;
  const placedQty =
    typeof signal.orderQty === 'number' &&
    Number.isFinite(signal.orderQty) &&
    signal.orderQty > 0
      ? signal.orderQty
      : qty;
  // Guarded entries return false only once there is no entry left to reconcile.
  const currentPosition =
    orderPlaced || !connector.getEntryPositionObservation
      ? await connector.getPosition(symbol)
      : null;
  const fillTime = Date.now();
  const isPositionIncrease =
    positionIntent === 'increase' &&
    previousPosition?.direction === direction &&
    Number.isFinite(previousPosition.qty) &&
    previousPosition.qty > 0;
  const hasRefreshedIncreasedPosition = Boolean(
    isPositionIncrease &&
      previousPosition &&
      currentPosition?.qty &&
      currentPosition.qty > previousPosition.qty,
  );
  const hasUsableCurrentPosition = Boolean(
    currentPosition &&
      Number.isFinite(currentPosition.price) &&
      Number.isFinite(currentPosition.qty) &&
      (!isPositionIncrease || hasRefreshedIncreasedPosition),
  );
  const resultingEntryPrice =
    hasUsableCurrentPosition && currentPosition
      ? currentPosition.price
      : isPositionIncrease && previousPosition
        ? (previousPosition.price * previousPosition.qty +
            currentPrice * placedQty) /
          (previousPosition.qty + placedQty)
        : currentPrice;
  const resultingQty =
    hasUsableCurrentPosition && currentPosition
      ? currentPosition.qty
      : isPositionIncrease && previousPosition
        ? previousPosition.qty + placedQty
        : placedQty;
  const filledQty =
    isPositionIncrease && previousPosition
      ? hasRefreshedIncreasedPosition && currentPosition
        ? currentPosition.qty - previousPosition.qty
        : placedQty
      : resultingQty;
  const fillPrice =
    isPositionIncrease &&
    previousPosition &&
    hasRefreshedIncreasedPosition &&
    currentPosition
      ? (resultingEntryPrice * currentPosition.qty -
          previousPosition.price * previousPosition.qty) /
        (currentPosition.qty - previousPosition.qty)
      : isPositionIncrease
        ? currentPrice
        : resultingEntryPrice;
  const fillSource: RuntimeTradeFillSource = hasUsableCurrentPosition
    ? 'exchange_position'
    : orderPlaced
      ? 'requested_price'
      : 'unknown';
  const estimatedOpenFee = fillPrice * filledQty * FEE_PERCENT;

  signal.prices.currentPrice = fillPrice;
  if (takeProfits.length === 0) signal.prices.takeProfitPrice = fillPrice;
  signal.orderQty = filledQty;
  signal.orderValue = filledQty * fillPrice;

  if (orderPlaced) {
    try {
      const filledStop = resolveEntryStopLossPrice(
        direction,
        fillPrice,
        stopLossPrice,
        stopLossDistance,
      );
      if (stopLossDistance != null) {
        if (
          !hasUsableCurrentPosition ||
          currentPosition?.direction !== direction ||
          !currentPosition.qty ||
          filledStop == null ||
          !Number.isFinite(filledStop) ||
          filledStop <= 0
        ) {
          throw new Error('FILL_RELATIVE_STOP_UNAVAILABLE');
        }
        signal.prices.stopLossPrice = filledStop;
      }
      await applyProtectiveOrders({
        connector,
        symbol,
        direction,
        qty: resultingQty,
        takeProfits,
        stopLossPrice: filledStop,
      });
    } catch (error) {
      if (!connector.getEntryPositionObservation)
        await connector.closePosition({
          symbol,
          price: resultingEntryPrice,
          timestamp,
          direction,
          signal,
        });
      throw error;
    }
  }

  signal.orderStatus = orderPlaced ? 'completed' : 'failed';
  signal.orderSkipReason = undefined;
  if (orderPlaced) {
    signal.orderFailureReason = undefined;
  }

  if (orderPlaced && recordRuntimeTrade && !isPositionIncrease) {
    await recordRuntimeTradeOpen({
      userName,
      orderId,
      signalId: signal.signalId,
      strategy: signal.strategy,
      symbol,
      interval: signal.interval,
      direction,
      qty: resultingQty,
      entryPrice: resultingEntryPrice,
      signalTimestamp,
      signalClosePrice,
      arrivalSnapshotTime: arrivalSnapshot.arrivalSnapshotTime,
      arrivalSource: arrivalSnapshot.arrivalSource,
      arrivalMid: arrivalSnapshot.arrivalMid,
      bid: arrivalSnapshot.bid,
      ask: arrivalSnapshot.ask,
      spreadBps: arrivalSnapshot.spreadBps,
      orderSubmitTime,
      orderAckTime,
      fillAvgPrice: fillPrice,
      fillSource,
      fillTime,
      telemetryQuality: resolveRuntimeTelemetryQuality({
        signalClosePrice,
        arrivalMid: arrivalSnapshot.arrivalMid,
        orderSubmitTime,
        orderAckTime,
        fillAvgPrice: fillPrice,
        fillTime,
      }),
      fee: estimatedOpenFee,
      openFee: estimatedOpenFee,
      totalFee: estimatedOpenFee,
      entryTimestamp: timestamp,
      ...(signal.orderLeverage ? { orderLeverage: signal.orderLeverage } : {}),
      universe: signal.universe,
      assetClass: signal.assetClass,
      accountId: signal.accountId,
      deploymentId: signal.deploymentId,
      policyProfileId: signal.policyProfileId,
      runtimeConfigId: signal.runtimeConfigId,
      strategyRevision: signal.strategyRevision,
      runtimeLineage: signal.runtimeLineage,
      ...(signal.dataDecision ? { dataDecision: signal.dataDecision } : {}),
      ...(signal.aiAnalysis ? { aiAnalysis: signal.aiAnalysis } : {}),
      ...(signal.assessment ? { assessment: signal.assessment } : {}),
    });
  }

  if (orderPlaced && recordRuntimeTrade && isPositionIncrease) {
    await recordRuntimeTradeIncrease({
      userName,
      strategy: signal.strategy,
      symbol,
      direction,
      resultingQty,
      resultingEntryPrice,
      addedQty: filledQty,
      addedEntryPrice: fillPrice,
      entryTimestamp: timestamp,
      ...(signal.orderLeverage ? { orderLeverage: signal.orderLeverage } : {}),
      fee: estimatedOpenFee,
      accountId: signal.accountId,
      deploymentId: signal.deploymentId,
    });
  }

  if (hasUsableCurrentPosition && currentPosition?.price) {
    return currentPosition.price;
  }

  return resultingEntryPrice;
};

export const updatePositionProtection = async ({
  connector,
  symbol,
  direction,
  qty,
  takeProfits,
  stopLossPrice,
}: {
  connector: Connector;
  symbol: string;
  direction: Direction;
  qty?: number;
  takeProfits?: Tp[];
  stopLossPrice?: number | null;
}) => {
  await applyProtectiveOrders({
    connector,
    symbol,
    direction,
    qty,
    takeProfits: takeProfits ?? [],
    stopLossPrice: stopLossPrice ?? null,
  });
};
