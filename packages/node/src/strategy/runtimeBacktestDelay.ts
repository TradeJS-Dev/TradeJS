import { BACKTEST_EXECUTION_INTERVAL } from '@tradejs/core/constants';
import { intervalToMs } from '@tradejs/core/data';
import {
  calculateRiskRatio,
  resolveBacktestExecutionPrice,
} from '@tradejs/core/strategies';
import type {
  KlineChartData,
  KlineChartItem,
  StrategyConfig,
  StrategyDecision,
} from '@tradejs/types';

import {
  resolveEntryStopLossPrice,
  resolveEntryExecutionLimits,
  validateEntryExecution,
} from './entryExecutionValidation';

type EntryDecision = Extract<StrategyDecision, { kind: 'entry' }>;

export type BacktestExecutionCandleResolution = {
  candle?: KlineChartItem;
  btcCandle?: KlineChartItem;
  source: 'primary_timeframe' | 'lower_timeframe';
  requestedExecutionTimestamp?: number;
  executionInterval?: string;
  executionDelayMs?: number;
  primaryExecutionTimestamp?: number;
  skipReason?: string;
};

export const resolveBacktestEntryDelayBars = (value: unknown) => {
  if (value == null || value === '') {
    return 1;
  }
  const parsed = parseInt(String(value), 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 1;
};

export const resolveBacktestExecutionIntervalForPrimary = (
  interval: unknown,
) => {
  const normalized = String(interval ?? '15');
  if (normalized === '15') {
    return BACKTEST_EXECUTION_INTERVAL;
  }
  if (normalized === '60') {
    return '15';
  }
  return null;
};

export const resolveBacktestExecutionDelayMs = (
  value: unknown,
  fallbackDelayMs: number,
) => {
  if (value == null || value === '') {
    return fallbackDelayMs;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? Math.max(0, Math.trunc(parsed))
    : fallbackDelayMs;
};

export const safeIntervalToMs = (interval: unknown) => {
  try {
    return intervalToMs(interval as any);
  } catch {
    return null;
  }
};

export const buildCandleByTimestamp = (candles?: KlineChartData) =>
  new Map(
    (candles ?? [])
      .filter((candle) => typeof candle?.timestamp === 'number')
      .map((candle) => [candle.timestamp, candle]),
  );

const buildBacktestExecutionOnlyCandle = (
  candle: KlineChartItem,
  executionPrice: number,
): KlineChartItem => ({
  ...candle,
  open: executionPrice,
  high: executionPrice,
  low: executionPrice,
  close: executionPrice,
  volume: 0,
  turnover: 0,
});

const resolveInvalidDelayedEntryReason = ({
  decision,
  executionPrice,
  takeProfitPrice,
  stopLossPrice,
  riskRatio,
}: {
  decision: EntryDecision;
  executionPrice: number;
  takeProfitPrice: number | null;
  stopLossPrice: number;
  riskRatio: number;
}) => {
  if (
    !Number.isFinite(executionPrice) ||
    executionPrice <= 0 ||
    stopLossPrice <= 0 ||
    (takeProfitPrice != null && !Number.isFinite(takeProfitPrice)) ||
    !Number.isFinite(stopLossPrice)
  ) {
    return 'BACKTEST_DELAYED_ENTRY_INVALID_PRICE';
  }

  if (decision.entryContext.direction === 'LONG') {
    if (executionPrice <= stopLossPrice) {
      return 'BACKTEST_DELAYED_ENTRY_BEYOND_STOP';
    }
    if (takeProfitPrice != null && executionPrice >= takeProfitPrice) {
      return 'BACKTEST_DELAYED_ENTRY_BEYOND_TAKE_PROFIT';
    }
  } else {
    if (executionPrice >= stopLossPrice) {
      return 'BACKTEST_DELAYED_ENTRY_BEYOND_STOP';
    }
    if (takeProfitPrice != null && executionPrice <= takeProfitPrice) {
      return 'BACKTEST_DELAYED_ENTRY_BEYOND_TAKE_PROFIT';
    }
  }

  return takeProfitPrice != null &&
    (!Number.isFinite(riskRatio) || riskRatio <= 0)
    ? 'BACKTEST_DELAYED_ENTRY_INVALID_PRICE'
    : null;
};

export const applyBacktestDelayedEntryExecution = ({
  decision,
  execution,
  backtestPriceMode,
  delayBars,
  riskConfig,
}: {
  decision: EntryDecision;
  execution: BacktestExecutionCandleResolution;
  backtestPriceMode: StrategyConfig['BACKTEST_PRICE_MODE'];
  delayBars: number;
  riskConfig?: StrategyConfig;
}) => {
  const { candle, btcCandle } = execution;
  const signalTimestamp =
    decision.signal?.timestamp ?? decision.entryContext.timestamp;
  const signalPrice =
    decision.signal?.prices.currentPrice ??
    decision.entryContext.prices.currentPrice;
  const skipReason =
    execution.skipReason ??
    (!candle || !btcCandle
      ? 'BACKTEST_LOWER_EXECUTION_CANDLE_MISSING'
      : undefined);

  if (skipReason || !candle || !btcCandle) {
    if (decision.signal) {
      decision.signal.additionalIndicators = {
        ...(decision.signal.additionalIndicators ?? {}),
        backtestExecution: {
          entryDelayBars: delayBars,
          priceMode: backtestPriceMode ?? 'open',
          signalTimestamp,
          signalPrice,
          executionSource: execution.source,
          ...(execution.executionInterval
            ? { executionInterval: execution.executionInterval }
            : {}),
          ...(execution.executionDelayMs != null
            ? { executionDelayMs: execution.executionDelayMs }
            : {}),
          ...(execution.primaryExecutionTimestamp != null
            ? { primaryExecutionTimestamp: execution.primaryExecutionTimestamp }
            : {}),
          ...(execution.requestedExecutionTimestamp != null
            ? {
                requestedExecutionTimestamp:
                  execution.requestedExecutionTimestamp,
              }
            : {}),
          skipReason,
        },
      };
      decision.signal.orderStatus = 'skipped';
      decision.signal.orderSkipReason = skipReason;
    }

    return {
      skipReason,
      executionCandle: null,
      btcExecutionCandle: null,
    };
  }

  const executionPrice = resolveBacktestExecutionPrice(
    candle,
    backtestPriceMode ?? 'open',
  );
  const executionTimestamp = candle.timestamp;
  const takeProfitPrice = decision.orderPlan.takeProfits.length
    ? decision.entryContext.prices.takeProfitPrice
    : null;
  const stopLossPrice = resolveEntryStopLossPrice(
    decision.entryContext.direction,
    executionPrice,
    decision.orderPlan.stopLossPrice,
    decision.orderPlan.stopLossDistance,
  );
  const riskRatio =
    takeProfitPrice == null
      ? 0
      : calculateRiskRatio({
          direction: decision.entryContext.direction,
          currentPrice: executionPrice,
          takeProfitPrice,
          stopLossPrice,
        });
  const invalidSkipReason = resolveInvalidDelayedEntryReason({
    decision,
    executionPrice,
    takeProfitPrice,
    stopLossPrice,
    riskRatio,
  });

  // Size against the open available at submission, never the high, low or
  // close of the fill bar. The submission validator uses the slipped price.
  // Reserve its fee and slippage estimates too, without increasing the order.
  if (!invalidSkipReason && riskConfig) {
    const direction = decision.entryContext.direction;
    const limits = resolveEntryExecutionLimits(riskConfig, direction);
    if (!limits?.maxLossValue)
      throw new Error('Delayed risk cap requires MAX_LOSS_VALUE');
    const price =
      executionPrice *
      (1 + ((direction === 'LONG' ? 1 : -1) * limits.slippageBps) / 10000);
    if (
      (direction === 'SHORT' && price >= stopLossPrice) ||
      (direction === 'LONG' && price <= stopLossPrice)
    )
      throw new Error('Invalid delayed stop');
    const { plannedLossValue } = validateEntryExecution({
      direction,
      price,
      qty: 1,
      stopLossPrice,
      takeProfitPrice: null,
      limits,
    });
    decision.orderPlan.qty = Math.min(
      decision.orderPlan.qty,
      limits.maxLossValue / plannedLossValue,
    );
  }

  decision.entryContext = {
    ...decision.entryContext,
    timestamp: executionTimestamp,
    prices: {
      ...decision.entryContext.prices,
      currentPrice: executionPrice,
      takeProfitPrice: takeProfitPrice ?? executionPrice,
      stopLossPrice,
      riskRatio,
    },
  };

  const executionResult = {
    skipReason: invalidSkipReason,
    executionCandle: buildBacktestExecutionOnlyCandle(candle, executionPrice),
    btcExecutionCandle: buildBacktestExecutionOnlyCandle(
      btcCandle,
      resolveBacktestExecutionPrice(btcCandle, backtestPriceMode ?? 'open'),
    ),
  };

  if (!decision.signal) {
    return executionResult;
  }

  decision.signal.prices = {
    ...decision.signal.prices,
    currentPrice: executionPrice,
    takeProfitPrice: takeProfitPrice ?? executionPrice,
    stopLossPrice,
    riskRatio,
  };
  decision.signal.additionalIndicators = {
    ...(decision.signal.additionalIndicators ?? {}),
    backtestExecution: {
      entryDelayBars: delayBars,
      priceMode: backtestPriceMode ?? 'open',
      signalTimestamp,
      signalPrice,
      executionTimestamp,
      executionPrice,
      executionSource: execution.source,
      ...(execution.executionInterval
        ? { executionInterval: execution.executionInterval }
        : {}),
      ...(execution.executionDelayMs != null
        ? { executionDelayMs: execution.executionDelayMs }
        : {}),
      ...(execution.primaryExecutionTimestamp != null
        ? { primaryExecutionTimestamp: execution.primaryExecutionTimestamp }
        : {}),
      ...(execution.requestedExecutionTimestamp != null
        ? { requestedExecutionTimestamp: execution.requestedExecutionTimestamp }
        : {}),
      ...(invalidSkipReason ? { skipReason: invalidSkipReason } : {}),
    },
  };

  if (invalidSkipReason) {
    decision.signal.orderStatus = 'skipped';
    decision.signal.orderSkipReason = invalidSkipReason;
  }

  return executionResult;
};
