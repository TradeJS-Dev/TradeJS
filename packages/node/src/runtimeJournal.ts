import { randomUUID } from 'node:crypto';
import { TTL_1M } from '@tradejs/core/constants';
import { getRuntimeStorageDayKey } from '@tradejs/core/time';
import { createRuntimeOrderLinkPrefix } from '@tradejs/core/trade';
import { logger } from '@tradejs/infra/logger';
import {
  delKey,
  deleteRuntimeTradeReference,
  getDataStrict,
  setDataStrict,
  setHashJsonFieldStrict,
  getData,
  redisKeys,
  setData,
  setHashJsonField,
} from '@tradejs/infra/redis';
import {
  Direction,
  Interval,
  RuntimeTradeRecord,
  RuntimeTradeFillSource,
  RuntimeTradeTelemetryQuality,
  RuntimeLineage,
  OrderLeverage,
  SignalAnalysis,
  MarketUniverse,
  AssetClass,
} from '@tradejs/types';

const now = () => Date.now();

const toRandomOrderSuffix = () =>
  randomUUID().replace(/-/g, '').slice(0, 12).toLowerCase();

const calculateClosedPnl = ({
  direction,
  entryPrice,
  exitPrice,
  qty,
}: Pick<RuntimeTradeRecord, 'direction' | 'qty' | 'entryPrice'> & {
  exitPrice: number;
}) => {
  const pnl =
    direction === 'LONG'
      ? (exitPrice - entryPrice) * qty
      : (entryPrice - exitPrice) * qty;

  return Number.isFinite(pnl) ? pnl : null;
};

export const createRuntimeOrderId = (strategy?: string): string => {
  const prefix = createRuntimeOrderLinkPrefix(strategy);

  if (prefix === 'tjs-') {
    return `tjs-${randomUUID().replace(/-/g, '').slice(0, 24).toLowerCase()}`;
  }

  return `${prefix}${toRandomOrderSuffix()}`;
};

export const recordRuntimeTradeOpen = async (params: {
  userName?: string;
  orderId: string;
  signalId?: string;
  strategy: string;
  symbol: string;
  interval?: Interval;
  direction: Direction;
  qty: number;
  entryPrice: number;
  entryTimestamp: number;
  orderLeverage?: OrderLeverage;
  signalTimestamp?: number | null;
  signalClosePrice?: number | null;
  arrivalSnapshotTime?: number | null;
  arrivalSource?: string | null;
  arrivalMid?: number | null;
  bid?: number | null;
  ask?: number | null;
  spreadBps?: number | null;
  orderSubmitTime?: number | null;
  orderAckTime?: number | null;
  fillAvgPrice?: number | null;
  fillSource?: RuntimeTradeFillSource | null;
  fillTime?: number | null;
  telemetryQuality?: RuntimeTradeTelemetryQuality | null;
  fee?: number | null;
  openFee?: number | null;
  totalFee?: number | null;
  aiAnalysis?: Partial<SignalAnalysis> | null;
  universe?: MarketUniverse;
  assetClass?: AssetClass;
  accountId?: string;
  deploymentId?: string;
  policyProfileId?: string;
  runtimeConfigId?: string;
  strategyRevision?: string;
  runtimeLineage?: RuntimeLineage;
  dataDecision?: RuntimeTradeRecord['dataDecision'];
}) => {
  const { userName } = params;
  if (!userName) {
    return null;
  }

  const record: RuntimeTradeRecord = {
    ...params,
    entryCount: 1,
    lastEntryPrice: params.entryPrice,
    lastEntryQty: params.qty,
    lastEntryTimestamp: params.entryTimestamp,
    status: 'active',
    currentPrice: params.entryPrice,
    currentPnl: 0,
    closedPnl: null,
    exitPrice: null,
    exitTimestamp: null,
    lastSyncedAt: now(),
  };
  const dayKey = getRuntimeStorageDayKey(record.entryTimestamp);
  const runtimeScopeId = record.deploymentId ?? record.accountId;

  try {
    await Promise.all([
      setData(redisKeys.runtimeTrade(userName, record.orderId), record, {
        expire: 0,
      }),
      setHashJsonField(
        redisKeys.runtimeTradeBucket(userName, dayKey),
        record.orderId,
        record,
        { expire: 0 },
      ),
      setData(
        redisKeys.runtimeActiveTrade(userName, record.symbol, runtimeScopeId),
        { orderId: record.orderId },
        { expire: 0 },
      ),
    ]);
  } catch (error) {
    logger.error(
      'runtime trade open journal failed: %s %s',
      record.symbol,
      (error as Error)?.message || String(error),
    );
  }

  return record;
};

export const recordRuntimeTradeIncrease = async (params: {
  userName?: string;
  strategy: string;
  symbol: string;
  direction: Direction;
  resultingQty: number;
  resultingEntryPrice: number;
  addedQty: number;
  addedEntryPrice: number;
  entryTimestamp: number;
  orderLeverage?: OrderLeverage;
  fee?: number | null;
  accountId?: string;
  deploymentId?: string;
}) => {
  const {
    userName,
    strategy,
    symbol,
    direction,
    resultingQty,
    resultingEntryPrice,
    addedQty,
    addedEntryPrice,
    entryTimestamp,
    fee,
    accountId,
    deploymentId,
  } = params;
  if (!userName) {
    return null;
  }

  const existing = await getActiveRuntimeTrade({
    userName,
    symbol,
    accountId,
    deploymentId,
  });
  if (
    !existing ||
    existing.strategy !== strategy ||
    existing.direction !== direction
  ) {
    return null;
  }

  const addedFee = typeof fee === 'number' && Number.isFinite(fee) ? fee : 0;
  const openFee = (existing.openFee ?? existing.fee ?? 0) + addedFee;
  const totalFee = (existing.totalFee ?? existing.fee ?? 0) + addedFee;
  const next: RuntimeTradeRecord = {
    ...existing,
    ...(params.orderLeverage ? { orderLeverage: params.orderLeverage } : {}),
    qty: resultingQty,
    entryPrice: resultingEntryPrice,
    entryCount: Math.max(1, existing.entryCount ?? 1) + 1,
    lastEntryPrice: addedEntryPrice,
    lastEntryQty: addedQty,
    lastEntryTimestamp: entryTimestamp,
    currentPrice: resultingEntryPrice,
    currentPnl: 0,
    fee: openFee,
    openFee,
    totalFee,
    lastSyncedAt: now(),
  };
  const dayKey = getRuntimeStorageDayKey(existing.entryTimestamp);

  try {
    await Promise.all([
      setData(redisKeys.runtimeTrade(userName, existing.orderId), next, {
        expire: 0,
      }),
      setHashJsonField(
        redisKeys.runtimeTradeBucket(userName, dayKey),
        existing.orderId,
        next,
        { expire: 0 },
      ),
    ]);
  } catch (error) {
    logger.error(
      'runtime trade increase journal failed: %s %s',
      symbol,
      (error as Error)?.message || String(error),
    );
  }

  return next;
};

export const getActiveRuntimeTrade = async (params: {
  userName?: string;
  symbol: string;
  accountId?: string;
  deploymentId?: string;
}): Promise<RuntimeTradeRecord | null> => {
  const { userName, symbol, accountId, deploymentId } = params;
  if (!userName) {
    return null;
  }

  const activeRef = (await getData(
    redisKeys.runtimeActiveTrade(userName, symbol, deploymentId ?? accountId),
    null,
  )) as { orderId?: string } | null;
  const orderId = String(activeRef?.orderId || '').trim();
  if (!orderId) {
    return null;
  }

  const existing = (await getData(
    redisKeys.runtimeTrade(userName, orderId),
    null,
  )) as RuntimeTradeRecord | null;
  if (!existing || existing.status !== 'active') {
    await delKey(
      redisKeys.runtimeActiveTrade(userName, symbol, deploymentId ?? accountId),
    );
    return null;
  }

  return existing;
};

export const markRuntimeTradeClosed = async (params: {
  expectedOrderId?: string;
  userName?: string;
  symbol: string;
  strategy?: string;
  exitPrice?: number | null;
  exitTimestamp?: number | null;
  closedPnl?: number | null;
  exitType?: RuntimeTradeRecord['exitType'];
  accountId?: string;
  deploymentId?: string;
}) => {
  const {
    userName,
    expectedOrderId,
    symbol,
    strategy,
    exitPrice,
    exitTimestamp,
    closedPnl,
    exitType,
    accountId,
    deploymentId,
  } = params;
  if (!userName) {
    return null;
  }

  const existing = expectedOrderId
    ? ((await getDataStrict(
        redisKeys.runtimeTrade(userName, expectedOrderId),
      )) as RuntimeTradeRecord | null)
    : await getActiveRuntimeTrade({
        userName,
        symbol,
        accountId,
        deploymentId,
      });
  if (!existing || (expectedOrderId && existing.orderId !== expectedOrderId)) {
    return null;
  }
  const orderId = existing.orderId;

  if (strategy && existing.strategy !== strategy) {
    return null;
  }

  const resolvedExitPrice =
    typeof exitPrice === 'number' && Number.isFinite(exitPrice)
      ? exitPrice
      : existing.currentPrice ?? existing.entryPrice;
  const resolvedClosedPnl =
    typeof closedPnl === 'number' && Number.isFinite(closedPnl)
      ? closedPnl
      : typeof resolvedExitPrice === 'number' &&
          Number.isFinite(resolvedExitPrice)
        ? calculateClosedPnl({
            direction: existing.direction,
            entryPrice: existing.entryPrice,
            exitPrice: resolvedExitPrice,
            qty: existing.qty,
          })
        : existing.closedPnl ?? existing.currentPnl ?? null;

  const next: RuntimeTradeRecord =
    expectedOrderId && existing.status === 'closed'
      ? existing
      : {
          ...existing,
          status: 'closed',
          currentPrice: resolvedExitPrice,
          currentPnl: resolvedClosedPnl,
          closedPnl: resolvedClosedPnl,
          exitPrice: resolvedExitPrice,
          exitTimestamp:
            typeof exitTimestamp === 'number' && Number.isFinite(exitTimestamp)
              ? exitTimestamp
              : now(),
          exitType: exitType ?? existing.exitType ?? null,
          lastSyncedAt: now(),
        };
  const dayKey = getRuntimeStorageDayKey(existing.entryTimestamp);
  const closeDayKey = getRuntimeStorageDayKey(next.exitTimestamp!);

  try {
    await Promise.all([
      (expectedOrderId ? setDataStrict : setData)(
        redisKeys.runtimeTrade(userName, orderId),
        next,
        {
          expire: TTL_1M,
        },
      ),
      (expectedOrderId ? setHashJsonFieldStrict : setHashJsonField)(
        redisKeys.runtimeTradeBucket(userName, dayKey),
        orderId,
        next,
        { expire: TTL_1M },
      ),
      (expectedOrderId ? setHashJsonFieldStrict : setHashJsonField)(
        redisKeys.runtimeClosedTradeBucket(userName, closeDayKey),
        orderId,
        next,
        { expire: TTL_1M },
      ),
      expectedOrderId
        ? deleteRuntimeTradeReference(
            redisKeys.runtimeActiveTrade(
              userName,
              symbol,
              deploymentId ?? accountId,
            ),
            expectedOrderId,
          )
        : delKey(
            redisKeys.runtimeActiveTrade(
              userName,
              symbol,
              deploymentId ?? accountId,
            ),
          ),
    ]);
  } catch (error) {
    if (expectedOrderId) throw error;
    logger.error(
      'runtime trade close journal failed: %s %s',
      symbol,
      (error as Error)?.message || String(error),
    );
  }

  return next;
};
