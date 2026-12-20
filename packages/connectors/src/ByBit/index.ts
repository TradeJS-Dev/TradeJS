import _ from 'lodash';
import chalk from 'chalk';
import type { PositionV5 } from 'bybit-api';
import { delay } from '@tradejs/core/async';
import { PRELOAD_FALLBACK_DAYS } from '@tradejs/core/constants';
import { toJson } from '@tradejs/core/data';
import { round } from '@tradejs/core/math';
import { normalizeTickerData } from '@tradejs/core/tickers';
import { formatUnix, getTimestamp } from '@tradejs/core/time';
import { getClient } from './client';
import { prepareBybitLeverage, withBybitOrderLock } from './leverage';
import {
  decorateConnectorKline,
  getConnectorAccountResolver,
  getConnectorLogger,
} from '../shared/runtime';
import {
  mapKlineToChartData,
  normalizePrice,
  normalizeQty,
  normalizeEntryQty,
  getSymbolMeta,
  mapPositionData,
} from './utils';
import {
  ClosedPnlRecord,
  ConnectorLogger,
  KlineRequest,
  ConnectorCreator,
  Direction,
  ExchangeEntryRecord,
  EntryExecutionFill,
  GetClosedPnlParams,
  Interval,
  Position,
  PositionPnlSnapshot,
  Tp,
  AssetClass,
  FundingRatePoint,
  InstrumentDescriptor,
  InstrumentQuery,
  MarketUniverse,
  resolveConnectorUniverse,
} from '@tradejs/types';

const LIMIT = 1000;
const BYBIT_CATEGORY = 'linear' as const;
const BYBIT_CAPABILITIES = {
  orderSubmissionValidation: true,
  nativeFullPositionTakeProfit: true,
  supportedUniverses: ['crypto', 'tradfi'],
  defaultUniverse: 'crypto',
} as const;
const BYBIT_TRADFI_SYMBOL_TYPES = ['stock', 'commodity', 'forex'] as const;
const FUNDING_HISTORY_LIMIT = 200;
const BYBIT_RATE_LIMIT_RETCODE = 10_006;
const BYBIT_TRADING_STOP_NOT_MODIFIED_RETCODE = 34_040;
const KLINE_RATE_LIMIT_MAX_ATTEMPTS = 3;
const KLINE_RATE_LIMIT_BASE_DELAY_MS = 800;
const KLINE_RATE_LIMIT_MAX_DELAY_MS = 10_000;
const KLINE_RATE_LIMIT_RESET_BUFFER_MS = 50;
const POSITION_SNAPSHOT_TIMEOUT_MS = Math.max(
  1_000,
  Number(process.env.TRADEJS_BYBIT_POSITION_TIMEOUT_MS ?? 10_000),
);
const POSITION_SNAPSHOT_CACHE_TTL_MS = Math.max(
  250,
  Number(process.env.TRADEJS_BYBIT_POSITION_CACHE_TTL_MS ?? 1_500),
);
const INTERVAL_TO_MINUTES: Record<string, number> = {
  '1': 1,
  '3': 3,
  '5': 5,
  '15': 15,
  '30': 30,
  '60': 60,
  '120': 120,
  '240': 240,
  '360': 360,
  '720': 720,
  D: 1_440,
  W: 10_080,
  M: 43_200,
};

// These documented validation/authentication/risk failures prove that no order was accepted.
// Timeouts, internal errors, duplicate IDs and future/unknown codes require reconciliation.
const definiteOrderRejections = new Set([
  10001, 10002, 10003, 10004, 10005, 10007, 10008, 10009, 10010, 10024, 10027,
  10028, 10029, 100028, 110003, 110004, 110006, 110007, 110009, 110012, 110017,
  110018, 110019, 110020, 110021, 110023, 110126, 30208, 30209, 30228,
]);

const getLogLevel = (res: any) => (res.retCode === 0 ? 'info' : 'error');
const isTradingStopNotModified = (res: any) =>
  res?.retCode === BYBIT_TRADING_STOP_NOT_MODIFIED_RETCODE;
const isTradingStopAccepted = (res: any) =>
  res?.retCode === 0 || isTradingStopNotModified(res);
const isMaxOrderQuantityRejected = (response: {
  retCode: number;
  retMsg?: string;
}) =>
  response.retCode === 10001 &&
  typeof response.retMsg === 'string' &&
  /number of contracts exceeds maximum limit allowed/i.test(response.retMsg);

const isKlineRateLimited = (res: any) =>
  res?.retCode === BYBIT_RATE_LIMIT_RETCODE;

const mapBybitAssetClass = (symbolType: unknown): AssetClass => {
  if (symbolType === 'stock') return 'equity';
  if (symbolType === 'commodity') return 'commodity';
  if (symbolType === 'forex') return 'forex';
  return 'crypto';
};

const mapBybitInstrument = (
  item: Record<string, any>,
): InstrumentDescriptor => {
  const assetClass = mapBybitAssetClass(item.symbolType);
  return {
    provider: 'bybit',
    symbol: String(item.symbol ?? '')
      .trim()
      .toUpperCase(),
    kind: 'perpetual',
    assetClass,
    universe: assetClass === 'crypto' ? 'crypto' : 'tradfi',
    status:
      String(item.status ?? '').toLowerCase() === 'trading'
        ? 'trading'
        : 'inactive',
    baseAsset: String(item.baseCoin ?? '').trim() || undefined,
    quoteAsset: String(item.quoteCoin ?? '').trim() || undefined,
    settleAsset: String(item.settleCoin ?? '').trim() || undefined,
    displayName: String(item.displayName ?? '').trim() || undefined,
    venueMetadata: {
      category: BYBIT_CATEGORY,
      symbolType: String(item.symbolType ?? ''),
      contractType: String(item.contractType ?? ''),
      fundingInterval: Number(item.fundingInterval ?? Number.NaN),
      maxLeverage: Number(item.leverageFilter?.maxLeverage ?? Number.NaN),
      qtyStep: Number(item.lotSizeFilter?.qtyStep ?? Number.NaN),
      minOrderQty: Number(item.lotSizeFilter?.minOrderQty ?? Number.NaN),
    },
  };
};

const getOptionalStringField = (
  source: unknown,
  key: string,
): string | null => {
  if (!source || typeof source !== 'object') {
    return null;
  }

  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value : null;
};

const toFiniteNumberOrNull = (value: unknown): number | null => {
  const parsed = Number(value ?? Number.NaN);
  return Number.isFinite(parsed) ? parsed : null;
};

const sumOptionalFees = (
  values: Array<number | null | undefined>,
): number | null => {
  const finiteValues = values.filter(
    (value): value is number =>
      typeof value === 'number' && Number.isFinite(value),
  );
  return finiteValues.length
    ? Number(finiteValues.reduce((sum, value) => sum + value, 0).toFixed(12))
    : null;
};

type FundingFeeRow = {
  symbol: string;
  timestamp: number;
  fundingFee: number;
};

const FUNDING_TRANSACTION_LOG_PAGE_LIMIT = 100;
const FUNDING_TRANSACTION_LOG_MAX_PAGES = 20;
const CLOSED_PNL_PAGE_LIMIT = 100;
const CLOSED_PNL_MAX_PAGES = 20;
const EXECUTION_PAGE_LIMIT = 100;
const EXECUTION_MAX_PAGES = 20;

const loadFundingFeeRows = async ({
  client,
  startTime,
  endTime,
  symbol,
  logger,
}: {
  client: { getTransactionLog?: (params?: any) => Promise<any> };
  startTime: number;
  endTime: number;
  symbol?: string;
  logger: ConnectorLogger;
}): Promise<FundingFeeRow[]> => {
  if (typeof client.getTransactionLog !== 'function') {
    return [];
  }

  try {
    const rows: FundingFeeRow[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < FUNDING_TRANSACTION_LOG_MAX_PAGES; page += 1) {
      const response = await client.getTransactionLog({
        accountType: 'UNIFIED',
        category: BYBIT_CATEGORY,
        type: 'SETTLEMENT',
        startTime,
        endTime,
        limit: FUNDING_TRANSACTION_LOG_PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });

      if (response?.retCode !== 0) {
        logger.log(
          'debug',
          'funding transaction log retCode: %s, %s',
          response?.retCode,
          response?.retMsg,
        );
        return rows;
      }

      const pageRows: Array<FundingFeeRow | null> = (
        response.result?.list ?? []
      ).map((item: Record<string, unknown>) => {
        const rowSymbol = String(item.symbol ?? '').trim();
        const timestamp = Number(item.transactionTime ?? Number.NaN);
        const fundingFee = Number(item.funding ?? Number.NaN);

        if (
          !rowSymbol ||
          !Number.isFinite(timestamp) ||
          !Number.isFinite(fundingFee) ||
          (symbol && rowSymbol !== symbol)
        ) {
          return null;
        }

        return {
          symbol: rowSymbol,
          timestamp,
          fundingFee,
        } satisfies FundingFeeRow;
      });

      rows.push(
        ...pageRows.filter((item): item is FundingFeeRow => item != null),
      );

      const nextCursor = String(response.result?.nextPageCursor ?? '').trim();
      if (!nextCursor || nextCursor === cursor) {
        break;
      }
      cursor = nextCursor;
    }

    return rows;
  } catch (error) {
    logger.log('debug', 'funding transaction log failed: %s', error);
    return [];
  }
};

const sumFundingFeeForTrade = ({
  rows,
  symbol,
  entryTimestamp,
  closedAt,
}: {
  rows: FundingFeeRow[];
  symbol: string;
  entryTimestamp: number | null;
  closedAt: number;
}) => {
  if (entryTimestamp == null || !Number.isFinite(entryTimestamp)) {
    return null;
  }

  const matched = rows.filter(
    (row) =>
      row.symbol === symbol &&
      row.timestamp >= entryTimestamp &&
      row.timestamp <= closedAt,
  );
  return matched.length
    ? Number(matched.reduce((sum, row) => sum + row.fundingFee, 0).toFixed(12))
    : null;
};

const inferClosedPnlDirection = ({
  entryPrice,
  exitPrice,
  closedPnl,
}: {
  entryPrice: number;
  exitPrice: number;
  closedPnl: number;
}): Direction | null => {
  const priceDelta = exitPrice - entryPrice;
  if (!Number.isFinite(priceDelta) || priceDelta === 0) {
    return null;
  }

  if (closedPnl === 0) {
    return priceDelta > 0 ? 'LONG' : 'SHORT';
  }

  return priceDelta * closedPnl > 0 ? 'LONG' : 'SHORT';
};

const resolveKlineRetryDelayMs = (res: any, attempt: number) => {
  const resetAtRaw = Number(res?.rateLimitApi?.resetAtTimestamp);
  if (Number.isFinite(resetAtRaw) && resetAtRaw > 0) {
    return Math.max(
      KLINE_RATE_LIMIT_RESET_BUFFER_MS,
      resetAtRaw - Date.now() + KLINE_RATE_LIMIT_RESET_BUFFER_MS,
    );
  }

  const jitterMs = Math.round(Math.random() * 250);
  const backoffMs = Math.min(
    KLINE_RATE_LIMIT_MAX_DELAY_MS,
    KLINE_RATE_LIMIT_BASE_DELAY_MS * 2 ** (attempt - 1),
  );
  return backoffMs + jitterMs;
};

export const ByBitConnectorCreator: ConnectorCreator = async (
  config,
  runtime,
) => {
  const logger = getConnectorLogger(runtime);
  const resolveTradingAccount = getConnectorAccountResolver(runtime);
  let state: Record<string, unknown> = {};
  const universe = resolveConnectorUniverse(
    BYBIT_CAPABILITIES,
    config.universe,
  );
  let publicClientPromise: Promise<
    Awaited<ReturnType<typeof getClient>>
  > | null = null;
  let privateClientPromise: Promise<
    Awaited<ReturnType<typeof getClient>>
  > | null = null;
  let privateClientInitialized = false;
  let privateClientAccountSnapshot: {
    id: string;
    apiKey?: string;
    apiSecret?: string;
    environment: 'mainnet' | 'testnet';
  } | null = null;
  const positionSnapshotCache = new Map<
    string,
    { expiresAt: number; value: Position | null }
  >();
  const inflightPositionSnapshots = new Map<string, Promise<Position | null>>();

  const getPublicClient = async () => {
    publicClientPromise ??= getClient(config, 'public', runtime);
    return publicClientPromise;
  };

  const getPrivateClient = async () => {
    const account = await resolveTradingAccount({
      userName: config.userName,
      accountId: config.accountId,
      provider: 'bybit',
      universe: config.universe,
    });
    const nextSnapshot = account
      ? {
          id: account.id,
          apiKey: account.apiKey,
          apiSecret: account.apiSecret,
          environment: account.environment,
        }
      : null;
    const credentialsChanged =
      privateClientInitialized &&
      (privateClientAccountSnapshot?.id !== nextSnapshot?.id ||
        privateClientAccountSnapshot?.apiKey !== nextSnapshot?.apiKey ||
        privateClientAccountSnapshot?.apiSecret !== nextSnapshot?.apiSecret ||
        privateClientAccountSnapshot?.environment !==
          nextSnapshot?.environment);

    if (!privateClientInitialized || credentialsChanged) {
      if (
        privateClientInitialized &&
        privateClientAccountSnapshot?.environment !== nextSnapshot?.environment
      ) {
        publicClientPromise = null;
      }
      privateClientPromise = getClient(config, 'private', runtime);
      privateClientAccountSnapshot = nextSnapshot;
      privateClientInitialized = true;
      positionSnapshotCache.clear();
      inflightPositionSnapshots.clear();
    }

    try {
      return await privateClientPromise;
    } catch (error) {
      privateClientPromise = null;
      privateClientInitialized = false;
      throw error;
    }
  };

  const instrumentCache = new Map<
    MarketUniverse,
    { expiresAt: number; promise: Promise<InstrumentDescriptor[]> }
  >();

  const fetchInstrumentGroup = async (
    symbolType?: (typeof BYBIT_TRADFI_SYMBOL_TYPES)[number],
  ): Promise<InstrumentDescriptor[]> => {
    const client = await getPublicClient();
    if (!client) return [];
    if (typeof client.getInstrumentsInfo !== 'function') {
      if (universe === 'tradfi' || symbolType) {
        throw new Error('Bybit instrument discovery is unavailable');
      }
      return [];
    }

    const instruments: InstrumentDescriptor[] = [];
    let cursor: string | undefined;

    for (;;) {
      const response = await client.getInstrumentsInfo({
        category: BYBIT_CATEGORY,
        limit: LIMIT,
        ...(symbolType ? { symbolType } : {}),
        ...(cursor ? { cursor } : {}),
      } as any);

      if (response.retCode !== 0) {
        throw new Error(
          `Bybit instruments failed: ${response.retCode} ${response.retMsg}`,
        );
      }

      for (const raw of (response.result?.list ?? []) as Array<
        Record<string, any>
      >) {
        const instrument = mapBybitInstrument(raw);
        if (instrument.symbol) instruments.push(instrument);
      }

      const nextCursor = String(response.result?.nextPageCursor ?? '').trim();
      if (!nextCursor || nextCursor === cursor) break;
      cursor = nextCursor;
    }

    return instruments;
  };

  const listDelistings = async () => {
    const client = await getPublicClient();
    const delistings = new Map<string, number>();
    if (!client) throw new Error('Bybit delistings client is unavailable');

    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    const deadline = Date.now() + 30_000;
    let pages = 0;
    do {
      if (++pages > 100 || Date.now() >= deadline)
        throw new Error('Bybit delistings exceeded the page or time budget');
      const response = await withTimeout(
        client.getInstrumentsInfo({
          category: BYBIT_CATEGORY,
          status: 'Closed',
          limit: LIMIT,
          cursor,
        }),
        Math.min(10_000, Math.max(1, deadline - Date.now())),
        'Bybit delistings',
      );
      if (response.retCode !== 0) {
        throw new Error(
          `Bybit delistings failed: ${response.retCode} ${response.retMsg}`,
        );
      }

      for (const item of response.result.list) {
        const symbol = item.symbol.trim().toUpperCase();
        const timestamp = toFiniteNumberOrNull(item.deliveryTime);
        if (
          symbol &&
          item.status === 'Closed' &&
          item.contractType === 'LinearPerpetual' &&
          timestamp !== null &&
          Number.isSafeInteger(timestamp) &&
          timestamp > 0
        ) {
          delistings.set(symbol, timestamp);
        }
      }

      const nextCursor = response.result.nextPageCursor;
      if (nextCursor && seenCursors.has(nextCursor)) {
        throw new Error('Bybit delistings pagination did not advance');
      }
      if (nextCursor) seenCursors.add(nextCursor);
      cursor = nextCursor;
    } while (cursor);

    return delistings;
  };

  const loadInstrumentUniverse = (
    requestedUniverse: MarketUniverse,
  ): Promise<InstrumentDescriptor[]> => {
    const cached = instrumentCache.get(requestedUniverse);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.promise;
    }

    const promise =
      requestedUniverse === 'tradfi'
        ? Promise.all(
            BYBIT_TRADFI_SYMBOL_TYPES.map((symbolType) =>
              fetchInstrumentGroup(symbolType),
            ),
          ).then((groups) => {
            const bySymbol = new Map<string, InstrumentDescriptor>();
            for (const instrument of groups.flat()) {
              bySymbol.set(instrument.symbol, instrument);
            }
            return [...bySymbol.values()];
          })
        : fetchInstrumentGroup().then((instruments) =>
            instruments.filter(
              (instrument) => instrument.universe === 'crypto',
            ),
          );

    instrumentCache.set(requestedUniverse, {
      expiresAt: Date.now() + 5 * 60_000,
      promise,
    });
    promise.catch(() => instrumentCache.delete(requestedUniverse));
    return promise;
  };

  const listInstruments = async (query: InstrumentQuery = {}) => {
    const requestedUniverse = resolveConnectorUniverse(
      BYBIT_CAPABILITIES,
      query?.universe ?? universe,
    );
    const [assetClasses, symbols] = [
      query?.assetClasses?.length ? new Set(query.assetClasses) : null,
      query?.symbols?.length
        ? new Set(query.symbols.map((symbol) => symbol.trim().toUpperCase()))
        : null,
    ];

    return (await loadInstrumentUniverse(requestedUniverse)).filter(
      (instrument) =>
        (!assetClasses || assetClasses.has(instrument.assetClass)) &&
        (!symbols || symbols.has(instrument.symbol)),
    );
  };

  const withTimeout = async <T>(
    promise: Promise<T>,
    timeoutMs: number,
    label: string,
  ): Promise<T> => {
    let timeoutHandle: NodeJS.Timeout | null = null;

    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  };

  const setCachedPositionSnapshot = (
    symbol: string,
    value: Position | null,
  ) => {
    positionSnapshotCache.set(symbol, {
      value,
      expiresAt: Date.now() + POSITION_SNAPSHOT_CACHE_TTL_MS,
    });
  };

  const getCachedPositionSnapshot = (
    symbol: string,
  ): Position | null | undefined => {
    const cached = positionSnapshotCache.get(symbol);
    if (!cached) {
      return undefined;
    }

    if (cached.expiresAt <= Date.now()) {
      positionSnapshotCache.delete(symbol);
      return undefined;
    }

    return cached.value;
  };

  const invalidatePositionSnapshot = (symbol?: string) => {
    if (typeof symbol === 'string' && symbol.length > 0) {
      positionSnapshotCache.delete(symbol);
      inflightPositionSnapshots.delete(symbol);
      return;
    }

    positionSnapshotCache.clear();
    inflightPositionSnapshots.clear();
  };

  /** -------------------- low-level fetch from exchange -------------------- */
  const request = async ({
    symbol,
    interval,
    start,
    end,
    silent,
  }: KlineRequest) => {
    // Fallback к PRELOAD_FALLBACK_DAYS, если не передали явный старт
    const normalizedStart = round(
      start || getTimestamp(PRELOAD_FALLBACK_DAYS),
      0,
    );
    const normalizedEnd = round(end || Date.now());

    try {
      const client = await getPublicClient();
      if (!client) return [];

      if (normalizedEnd <= normalizedStart) {
        return [];
      }

      for (
        let attempt = 1;
        attempt <= KLINE_RATE_LIMIT_MAX_ATTEMPTS;
        attempt += 1
      ) {
        const kline = await client.getKline({
          category: BYBIT_CATEGORY,
          symbol,
          interval,
          start: normalizedStart,
          end: normalizedEnd,
          limit: LIMIT,
        });

        if (isKlineRateLimited(kline)) {
          if (attempt < KLINE_RATE_LIMIT_MAX_ATTEMPTS) {
            const waitMs = resolveKlineRetryDelayMs(kline, attempt);
            logger.log(
              'warn',
              'kline rate limited for %s %s: attempt=%s/%s waitMs=%s',
              symbol,
              interval,
              attempt,
              KLINE_RATE_LIMIT_MAX_ATTEMPTS,
              waitMs,
            );
            await delay(waitMs);
            continue;
          }
        }

        if (!kline?.result?.list) {
          const responseError =
            typeof kline?.retMsg === 'string' && kline.retMsg !== 'OK'
              ? `${kline.retMsg}${
                  typeof kline?.retCode === 'number'
                    ? ` (retCode: ${kline.retCode})`
                    : ''
                }`
              : typeof kline?.retCode === 'number' && kline.retCode !== 0
                ? `retCode: ${kline.retCode}`
                : '';

          logger.log(
            'error',
            'empty kline.list for %s %s%s',
            symbol,
            interval,
            responseError ? `: ${responseError}` : '',
          );
          return [];
        }

        if (
          !silent &&
          (process.stdout.isTTY ||
            process.env.TRADEJS_LOG_KLINE_REQUESTS === '1')
        ) {
          logger.log(
            'info',
            '%s %s %s %s',
            chalk.yellow(formatUnix(normalizedEnd)),
            chalk.cyan(symbol),
            chalk.cyan(interval),
            chalk.yellow(kline.result.list.length),
          );
        }

        // reverse() -> по возрастанию времени
        return mapKlineToChartData(kline.result.list.reverse());
      }

      return [];
    } catch (error) {
      logger.log(
        'error',
        'request kline: %s %s %s',
        normalizedStart,
        normalizedEnd,
        error,
      );
      return [];
    }
  };

  /** -------------------- small helpers -------------------- */
  const intervalToMinutes = (interval: Interval): number | null => {
    return INTERVAL_TO_MINUTES[String(interval)] ?? null;
  };

  const fetchPositionSnapshot = async (
    symbol: string,
  ): Promise<Position | null> => {
    try {
      const client = await getPrivateClient();

      if (!client) {
        return null;
      }

      const positionRes = await withTimeout(
        client.getPositionInfo({
          symbol,
          category: BYBIT_CATEGORY,
        }),
        POSITION_SNAPSHOT_TIMEOUT_MS,
        `bybit getPositionInfo ${symbol}`,
      );

      if (positionRes.retCode !== 0) {
        logger.log(
          getLogLevel(positionRes),
          'position retCode: %s, %s',
          symbol,
          positionRes.retCode,
        );
        return null;
      }

      const positions = mapPositionData(positionRes.result.list);

      if (!positions || _.isEmpty(positions)) {
        return null;
      }

      const position = positions[0] as Position;

      logger.log(
        'debug',
        'position: %s %s qty=%s price=%s',
        position.symbol,
        position.direction,
        position.qty,
        position.price,
      );

      return {
        ...position,
      };
    } catch (error) {
      logger.log('error', 'getPositionSnapshot failed: %s %s', symbol, error);
      return null;
    }
  };

  const getPositionSnapshot = async (
    symbol: string,
  ): Promise<Position | null> => {
    const cached = getCachedPositionSnapshot(symbol);
    if (cached !== undefined) {
      return cached;
    }

    const inflight = inflightPositionSnapshots.get(symbol);
    if (inflight) {
      return inflight;
    }

    const nextSnapshotPromise = fetchPositionSnapshot(symbol)
      .then((position) => {
        setCachedPositionSnapshot(symbol, position);
        return position;
      })
      .finally(() => {
        inflightPositionSnapshots.delete(symbol);
      });

    inflightPositionSnapshots.set(symbol, nextSnapshotPromise);
    return nextSnapshotPromise;
  };

  const setTakeProfits = async ({
    symbol,
    direction,
    qty,
    takeProfits,
  }: {
    symbol: string;
    direction: Direction;
    qty?: number;
    takeProfits: Tp[];
  }) => {
    const client = await getPrivateClient();
    const marketDataClient = await getPublicClient();

    if (!client || !marketDataClient) {
      return false;
    }

    if (!Array.isArray(takeProfits) || takeProfits.length === 0) {
      return true;
    }

    const meta = await getSymbolMeta(marketDataClient, symbol);
    const positionQty = qty ?? (await getPositionSnapshot(symbol))?.qty ?? 0;

    if (!Number.isFinite(positionQty) || positionQty <= 0) {
      logger.log(
        'warn',
        'setTakeProfits: missing position qty: %s',
        toJson({ symbol, qty, positionQty, takeProfits }, true),
      );
      return false;
    }

    const isLong = direction === 'LONG';

    for (const tp of takeProfits) {
      const tpSizeRaw = positionQty * tp.rate;
      const { qtyNum: tpSizeNum, qtyStr: tpSizeStr } = normalizeQty(
        tpSizeRaw,
        meta,
      );

      if (!tpSizeNum || tpSizeNum < meta.minOrderQty) {
        logger.log(
          'warn',
          'tp skipped: size too small %s',
          toJson(
            { symbol, tp, tpSizeNum, minOrderQty: meta.minOrderQty },
            true,
          ),
        );
        continue;
      }

      const tpPriceNorm = normalizePrice(
        tp.price,
        isLong ? 'TP_LONG' : 'TP_SHORT',
        meta,
      );
      const isFullMode = takeProfits.length === 1 && tp.rate === 1;

      const tpRes = await client.setTradingStop({
        category: BYBIT_CATEGORY,
        symbol,
        tpSize: isFullMode ? undefined : tpSizeStr,
        tpslMode: isFullMode ? 'Full' : 'Partial',
        takeProfit: tpPriceNorm.priceStr,
        tpTriggerBy: 'LastPrice',
        tpOrderType: 'Market',
        positionIdx: 0,
      });

      if (isTradingStopNotModified(tpRes)) {
        logger.log(
          'debug',
          'tp unchanged: %s %s price=%s rate=%s',
          symbol,
          direction,
          tpPriceNorm.priceStr,
          tp.rate,
        );
      } else if (tpRes.retCode === 0) {
        logger.log(
          'info',
          'tp updated: %s %s price=%s rate=%s',
          symbol,
          direction,
          tpPriceNorm.priceStr,
          tp.rate,
        );
      } else {
        logger.log(
          'error',
          'tp failed: %s %s price=%s rate=%s %s',
          symbol,
          direction,
          tpPriceNorm.priceStr,
          tp.rate,
          toJson(tpRes, true),
        );
      }

      if (!isTradingStopAccepted(tpRes)) {
        return false;
      }
    }

    return true;
  };

  const setStopLoss = async ({
    symbol,
    direction,
    stopLossPrice,
  }: {
    symbol: string;
    direction: Direction;
    stopLossPrice: number | null;
  }) => {
    const client = await getPrivateClient();
    const marketDataClient = await getPublicClient();

    if (!client || !marketDataClient) {
      return false;
    }

    if (typeof stopLossPrice !== 'number' || !Number.isFinite(stopLossPrice)) {
      return true;
    }

    const meta = await getSymbolMeta(marketDataClient, symbol);
    const isLong = direction === 'LONG';
    const slNormalized = normalizePrice(
      stopLossPrice,
      isLong ? 'SL_LONG' : 'SL_SHORT',
      meta,
    );

    const slRes = await client.setTradingStop({
      category: BYBIT_CATEGORY,
      symbol,
      tpslMode: 'Full',
      stopLoss: slNormalized.priceStr,
      slTriggerBy: 'LastPrice',
      positionIdx: 0,
    });

    if (isTradingStopNotModified(slRes)) {
      logger.log(
        'debug',
        'sl unchanged: %s %s stopLoss=%s',
        symbol,
        direction,
        slNormalized.priceStr,
      );
    } else if (slRes.retCode === 0) {
      logger.log(
        'info',
        'sl updated: %s %s stopLoss=%s',
        symbol,
        direction,
        slNormalized.priceStr,
      );
    } else {
      logger.log(
        'error',
        'sl failed: %s %s stopLoss=%s %s',
        symbol,
        direction,
        slNormalized.priceStr,
        toJson(slRes, true),
      );
    }

    return isTradingStopAccepted(slRes);
  };

  const setPositionProtection = async ({
    symbol,
    direction,
    qty,
    takeProfits,
    stopLossPrice,
  }: {
    symbol: string;
    direction: Direction;
    qty?: number;
    takeProfits: Tp[];
    stopLossPrice: number | null;
  }) => {
    const hasFullTakeProfit =
      takeProfits.length === 1 && takeProfits[0]?.rate === 1;
    const hasStopLoss =
      typeof stopLossPrice === 'number' && Number.isFinite(stopLossPrice);

    if (hasFullTakeProfit && hasStopLoss) {
      const client = await getPrivateClient();
      const marketDataClient = await getPublicClient();

      if (!client || !marketDataClient) {
        return false;
      }

      const meta = await getSymbolMeta(marketDataClient, symbol);
      const isLong = direction === 'LONG';
      const takeProfit = normalizePrice(
        takeProfits[0].price,
        isLong ? 'TP_LONG' : 'TP_SHORT',
        meta,
      );
      const stopLoss = normalizePrice(
        stopLossPrice,
        isLong ? 'SL_LONG' : 'SL_SHORT',
        meta,
      );
      const protectionRes = await client.setTradingStop({
        category: BYBIT_CATEGORY,
        symbol,
        tpslMode: 'Full',
        takeProfit: takeProfit.priceStr,
        stopLoss: stopLoss.priceStr,
        tpTriggerBy: 'LastPrice',
        slTriggerBy: 'LastPrice',
        tpOrderType: 'Market',
        slOrderType: 'Market',
        positionIdx: 0,
      });

      if (isTradingStopNotModified(protectionRes)) {
        logger.log(
          'debug',
          'position protection unchanged: %s %s takeProfit=%s stopLoss=%s',
          symbol,
          direction,
          takeProfit.priceStr,
          stopLoss.priceStr,
        );
      } else if (protectionRes.retCode === 0) {
        logger.log(
          'info',
          'position protection updated: %s %s takeProfit=%s stopLoss=%s',
          symbol,
          direction,
          takeProfit.priceStr,
          stopLoss.priceStr,
        );
      } else {
        logger.log(
          'error',
          'position protection failed: %s %s takeProfit=%s stopLoss=%s %s',
          symbol,
          direction,
          takeProfit.priceStr,
          stopLoss.priceStr,
          toJson(protectionRes, true),
        );
      }

      return isTradingStopAccepted(protectionRes);
    }

    const takeProfitsOk = await setTakeProfits({
      symbol,
      direction,
      qty,
      takeProfits,
    });
    if (!takeProfitsOk) {
      return false;
    }

    return setStopLoss({ symbol, direction, stopLossPrice });
  };

  /** -------------------- public API -------------------- */
  return {
    capabilities: BYBIT_CAPABILITIES,
    universe,
    accountId: config.accountId,
    deploymentId: config.deploymentId,
    listInstruments,
    listDelistings,

    getState: async () => state,

    setState: async (newState: object) => {
      state = { ...state, ...newState };
    },

    kline: decorateConnectorKline(runtime, {
      provider: 'bybit',
      request,
      intervalToMinutes,
      limit: LIMIT,
    }),

    getPosition: async (symbol) => getPositionSnapshot(symbol),

    getPositions: async () => {
      const client = await getPrivateClient();

      if (!client) {
        return [];
      }

      const positionRes = await client.getPositionInfo({
        category: BYBIT_CATEGORY,
        settleCoin: 'USDT',
      });

      if (positionRes.retCode !== 0) {
        logger.log(
          getLogLevel(positionRes),
          'positions retCode: %s, %s',
          positionRes.retCode,
        );
        return [];
      }

      const positions = mapPositionData(positionRes.result.list);

      if (!positions || _.isEmpty(positions)) {
        return [];
      }

      return positions;
    },

    cancelEntryOrder: async ({ symbol, orderId }) => {
      const client = await getPrivateClient();
      if (!client) throw new Error('Bybit private client is unavailable');
      const result = await withTimeout(
        client.cancelOrder({
          category: BYBIT_CATEGORY,
          symbol,
          orderLinkId: orderId,
        }),
        POSITION_SNAPSHOT_TIMEOUT_MS,
        `bybit cancel entry ${symbol}`,
      );
      return result.retCode === 0;
    },

    getEntryPositionObservation: async ({ symbol }) => {
      const client = await getPrivateClient();
      const marketClient = await getPublicClient();
      if (!client || !marketClient)
        throw new Error('Bybit client is unavailable');
      let cursor: string | undefined;
      const seen = new Set<string>();
      let sawPositionRow = false;
      let p: PositionV5 | undefined;
      do {
        const result = await withTimeout(
          client.getPositionInfo({
            category: BYBIT_CATEGORY,
            symbol,
            ...(cursor ? { cursor } : {}),
          }),
          POSITION_SNAPSHOT_TIMEOUT_MS,
          `bybit entry position ${symbol}`,
        );
        if (result.retCode !== 0 || !Array.isArray(result.result?.list))
          throw new Error('Bybit entry position observation unavailable');
        for (const row of result.result.list) {
          const qty = Number(row.size);
          if (
            row.symbol !== symbol ||
            row.positionIdx !== 0 ||
            typeof row.size !== 'string' ||
            !row.size.trim() ||
            !Number.isFinite(qty) ||
            qty < 0
          )
            throw new Error('Invalid Bybit entry position observation');
          sawPositionRow = true;
          // Bybit can return a zero-size row on a separate page for the same symbol.
          if (qty === 0) continue;
          if (p) throw new Error('Ambiguous Bybit entry position');
          p = row;
        }
        cursor = result.result.nextPageCursor || undefined;
        if (cursor) {
          if (seen.has(cursor) || seen.size >= 19)
            throw new Error('Incomplete Bybit entry position pagination');
          seen.add(cursor);
        }
      } while (cursor);
      if (!sawPositionRow)
        throw new Error('Bybit entry position observation unavailable');
      if (!p) return null;
      const price = Number(p.avgPrice);
      if (
        !Number.isFinite(price) ||
        price <= 0 ||
        !['Buy', 'Sell'].includes(p.side)
      )
        throw new Error('Invalid Bybit entry position');
      const meta = await withTimeout(
        getSymbolMeta(marketClient, symbol),
        POSITION_SNAPSHOT_TIMEOUT_MS,
        `bybit entry metadata ${symbol}`,
      );
      if (!Number.isFinite(meta.tickSize) || meta.tickSize <= 0)
        throw new Error('Invalid Bybit entry price tick');
      const slPrice = p.stopLoss ? Number(p.stopLoss) : undefined;
      const tpPrice = p.takeProfit ? Number(p.takeProfit) : undefined;
      if (slPrice !== undefined && (!Number.isFinite(slPrice) || slPrice < 0))
        throw new Error('Invalid Bybit entry stop');
      if (tpPrice !== undefined && (!Number.isFinite(tpPrice) || tpPrice < 0))
        throw new Error('Invalid Bybit entry take profit');
      return {
        symbol,
        qty: Number(p.size),
        price,
        direction: p.side === 'Buy' ? 'LONG' : 'SHORT',
        slPrice,
        tpPrice,
        priceTickSize: meta.tickSize,
      };
    },

    getEntryOrderObservation: async ({ symbol, orderId }) => {
      const client = await getPrivateClient();
      if (!client) throw new Error('Bybit private client is unavailable');
      const query = { category: BYBIT_CATEGORY, symbol, orderLinkId: orderId };
      const active = await withTimeout(
        client.getActiveOrders(query),
        POSITION_SNAPSHOT_TIMEOUT_MS,
        `bybit entry orders ${symbol}`,
      );
      if (active.retCode !== 0)
        throw new Error(`Bybit order observation failed: ${active.retCode}`);
      let receivedAt = Date.now();
      let order = active.result.list.find(
        (o) => o.orderLinkId === orderId && o.symbol === symbol,
      );
      // Keep the unfiltered lookup for fills. Bybit only exposes these
      // three terminal statuses for 24 hours and requires an explicit filter.
      const historyQueries = [
        query,
        { ...query, orderStatus: 'Cancelled,Rejected,Deactivated' },
      ];
      for (const historyQuery of historyQueries) {
        if (order) break;
        const history = await withTimeout(
          // @ts-expect-error The Bybit API accepts comma-separated statuses; the SDK types only one.
          client.getHistoricOrders(historyQuery),
          POSITION_SNAPSHOT_TIMEOUT_MS,
          `bybit entry history ${symbol}`,
        );
        if (history.retCode !== 0)
          throw new Error(`Bybit order history failed: ${history.retCode}`);
        receivedAt = Date.now();
        order = history.result.list.find(
          (o) => o.orderLinkId === orderId && o.symbol === symbol,
        );
      }
      if (!order) return null; // No authoritative status is available.
      const filledQty = Number(order.cumExecQty);
      if (
        typeof order.cumExecQty !== 'string' ||
        !order.cumExecQty.trim() ||
        !Number.isFinite(filledQty) ||
        filledQty < 0 ||
        (order.orderStatus === 'Filled' && filledQty === 0)
      )
        throw new Error('Invalid Bybit cumulative execution quantity');
      const status =
        order.orderStatus === 'Filled'
          ? 'filled'
          : order.orderStatus === 'Rejected'
            ? 'rejected'
            : ['Cancelled', 'PartiallyFilledCanceled', 'Deactivated'].includes(
                  order.orderStatus,
                )
              ? 'cancelled'
              : filledQty > 0
                ? 'partial'
                : 'pending';
      const exchangeTime = Number(order.updatedTime);
      return {
        id: orderId,
        status,
        filledQty,
        positionId: orderId,
        exchangeOrderId: order.orderId || undefined,
        exchangeTime:
          exchangeTime > 0 && Number.isSafeInteger(exchangeTime)
            ? exchangeTime
            : undefined,
        receivedAt,
      };
    },

    getOpenPositionPnl: async () => {
      const client = await getPrivateClient();

      if (!client) {
        throw new Error('Bybit private client is unavailable');
      }

      const observedAt = Date.now();
      const rows: Array<Record<string, unknown>> = [];
      let cursor: string | undefined;
      const seen = new Set<string>();
      do {
        const response = await client.getPositionInfo({
          category: BYBIT_CATEGORY,
          settleCoin: 'USDT',
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        if (response.retCode !== 0)
          throw new Error(
            `Bybit positions request failed: ${response.retCode} ${response.retMsg ?? ''}`.trim(),
          );
        rows.push(
          ...(response.result.list as unknown as Array<
            Record<string, unknown>
          >),
        );
        cursor = response.result.nextPageCursor || undefined;
        if (cursor) {
          if (seen.has(cursor))
            throw new Error('Bybit position pagination repeated cursor');
          seen.add(cursor);
        }
      } while (cursor);
      return rows
        .map<PositionPnlSnapshot | null>((item) => {
          const qty = Number(item.size ?? Number.NaN);
          const entryPrice = Number(item.avgPrice ?? Number.NaN);
          const currentPrice = Number(item.markPrice ?? Number.NaN);
          const unrealizedPnl = Number(item.unrealisedPnl ?? Number.NaN);
          const takeProfitPrice = toFiniteNumberOrNull(item.takeProfit);
          const stopLossPrice = toFiniteNumberOrNull(item.stopLoss);
          const side = String(item.side ?? '');

          if (qty === 0) return null;
          if (
            !Number.isFinite(qty) ||
            qty <= 0 ||
            !Number.isFinite(entryPrice) ||
            !Number.isFinite(currentPrice) ||
            !Number.isFinite(unrealizedPnl) ||
            (side !== 'Buy' && side !== 'Sell')
          ) {
            throw new Error('Invalid active Bybit position snapshot');
          }

          return {
            symbol: String(item.symbol ?? ''),
            qty,
            price: entryPrice,
            currentPrice,
            observedAt,
            unrealizedPnl,
            direction: (side === 'Buy' ? 'LONG' : 'SHORT') as Direction,
            ...(takeProfitPrice != null && takeProfitPrice > 0
              ? { takeProfitPrice }
              : {}),
            ...(stopLossPrice != null && stopLossPrice > 0
              ? { stopLossPrice }
              : {}),
          } satisfies PositionPnlSnapshot;
        })
        .filter(
          (item): item is PositionPnlSnapshot =>
            item != null && item.symbol.length > 0,
        );
    },

    getClosedPnl: async ({
      startTime,
      endTime,
      symbol,
      limit = 100,
    }: GetClosedPnlParams): Promise<ClosedPnlRecord[]> => {
      const client = await getPrivateClient();
      if (!client) {
        return [];
      }

      const closedPnlRows: Array<Record<string, unknown>> = [];
      let cursor: string | undefined;
      const pageLimit = Math.min(
        Math.max(1, Math.trunc(limit)),
        CLOSED_PNL_PAGE_LIMIT,
      );

      for (let page = 0; page < CLOSED_PNL_MAX_PAGES; page += 1) {
        const response = await client.getClosedPnL({
          category: BYBIT_CATEGORY,
          startTime,
          endTime,
          symbol,
          limit: pageLimit,
          ...(cursor ? { cursor } : {}),
        });

        if (response.retCode !== 0) {
          logger.log(
            'error',
            'closedPnl retCode: %s, %s',
            response.retCode,
            response.retMsg,
          );
          return [];
        }

        closedPnlRows.push(...((response.result?.list ?? []) as any[]));

        const nextCursor = String(response.result?.nextPageCursor ?? '').trim();
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }

      if (!closedPnlRows.length) {
        return [];
      }

      const fundingRows = await loadFundingFeeRows({
        client,
        startTime,
        endTime,
        symbol,
        logger,
      });

      return closedPnlRows
        .map((item) => {
          const qty = Number(item.qty ?? item.closedSize ?? Number.NaN);
          const entryPrice = Number(item.avgEntryPrice ?? Number.NaN);
          const exitPrice = Number(item.avgExitPrice ?? Number.NaN);
          const closedPnl = Number(item.closedPnl ?? Number.NaN);
          const closedAt = Number(
            item.updatedTime ?? item.createdTime ?? Number.NaN,
          );
          const entryTimestamp = Number(item.createdTime ?? Number.NaN);
          const orderId =
            typeof item.orderId === 'string' && item.orderId.trim()
              ? item.orderId
              : null;
          const orderLinkId = getOptionalStringField(item, 'orderLinkId');
          const openFee = toFiniteNumberOrNull(item.openFee);
          const closeFee = toFiniteNumberOrNull(item.closeFee);
          const fundingFee = sumFundingFeeForTrade({
            rows: fundingRows,
            symbol: String(item.symbol ?? ''),
            entryTimestamp: Number.isFinite(entryTimestamp)
              ? entryTimestamp
              : null,
            closedAt,
          });
          const totalFee = sumOptionalFees([openFee, closeFee, fundingFee]);
          const direction =
            Number.isFinite(entryPrice) && Number.isFinite(exitPrice)
              ? inferClosedPnlDirection({
                  entryPrice,
                  exitPrice,
                  closedPnl,
                })
              : null;

          if (
            !String(item.symbol ?? '').trim() ||
            !Number.isFinite(qty) ||
            !Number.isFinite(closedPnl) ||
            !Number.isFinite(closedAt)
          ) {
            return null;
          }

          return {
            symbol: String(item.symbol),
            qty,
            entryPrice: Number.isFinite(entryPrice) ? entryPrice : null,
            exitPrice: Number.isFinite(exitPrice) ? exitPrice : null,
            closedPnl,
            closedAt,
            ...(direction ? { direction } : {}),
            ...(Number.isFinite(entryTimestamp) ? { entryTimestamp } : {}),
            ...(orderId ? { orderId } : {}),
            ...(orderLinkId ? { orderLinkId } : {}),
            ...(openFee != null ? { openFee } : {}),
            ...(closeFee != null ? { closeFee } : {}),
            ...(fundingFee != null ? { fundingFee } : {}),
            ...(totalFee != null ? { totalFee } : {}),
          } as ClosedPnlRecord;
        })
        .filter((item): item is NonNullable<typeof item> => item != null);
    },

    getEntryExecutionFills: async ({
      symbol,
      clientOrderId,
      startTime,
      endTime,
    }) => {
      const client = await getPrivateClient();
      if (!client) throw new Error('Bybit private client is unavailable');
      const fills = new Map<string, EntryExecutionFill>();
      const seenCursors = new Set<string>();
      let cursor: string | undefined;
      let complete = true;
      for (let page = 0; page < EXECUTION_MAX_PAGES; page += 1) {
        const response = await withTimeout(
          client.getExecutionList({
            category: BYBIT_CATEGORY,
            symbol,
            orderLinkId: clientOrderId,
            startTime,
            endTime,
            execType: 'Trade',
            limit: EXECUTION_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          }),
          POSITION_SNAPSHOT_TIMEOUT_MS,
          `bybit entry fills ${symbol}`,
        );
        const receivedAt = Date.now();
        if (response.retCode !== 0 || !Array.isArray(response.result?.list))
          throw new Error(`Bybit entry fills failed: ${response.retCode}`);
        for (const row of response.result.list) {
          if (
            row.orderLinkId !== clientOrderId ||
            row.symbol !== symbol ||
            row.execType !== 'Trade'
          )
            continue;
          const qty = Number(row.execQty);
          const price = Number(row.execPrice);
          const time = Number(row.execTime);
          if (
            !row.execId ||
            !row.orderId ||
            !Number.isFinite(qty) ||
            qty <= 0 ||
            !Number.isFinite(price) ||
            price <= 0
          ) {
            complete = false;
            continue;
          }
          if (!fills.has(row.execId))
            fills.set(row.execId, {
              executionId: row.execId,
              exchangeOrderId: row.orderId,
              exchangeTime:
                time > 0 && Number.isSafeInteger(time) ? time : null,
              receivedAt,
              qty,
              price,
            });
        }
        cursor = response.result.nextPageCursor;
        if (!cursor) return { fills: [...fills.values()], complete };
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      }
      return { fills: [...fills.values()], complete: false };
    },

    getEntryExecutions: async ({
      startTime,
      endTime,
      symbol,
      limit = 100,
    }: GetClosedPnlParams): Promise<ExchangeEntryRecord[]> => {
      const client = await getPrivateClient();
      if (!client) {
        return [];
      }

      const executionRows: Array<Record<string, unknown>> = [];
      let cursor: string | undefined;
      const pageLimit = Math.min(
        Math.max(1, Math.trunc(limit)),
        EXECUTION_PAGE_LIMIT,
      );

      for (let page = 0; page < EXECUTION_MAX_PAGES; page += 1) {
        const response = await client.getExecutionList({
          category: BYBIT_CATEGORY,
          settleCoin: 'USDT',
          startTime,
          endTime,
          symbol,
          limit: pageLimit,
          ...(cursor ? { cursor } : {}),
        });

        if (response.retCode !== 0) {
          logger.log(
            'error',
            'entryExecutions retCode: %s, %s',
            response.retCode,
            response.retMsg,
          );
          return [];
        }

        executionRows.push(...((response.result?.list ?? []) as any[]));

        const nextCursor = String(response.result?.nextPageCursor ?? '').trim();
        if (!nextCursor || nextCursor === cursor) {
          break;
        }
        cursor = nextCursor;
      }

      if (!executionRows.length) {
        return [];
      }

      const fundingRows = await loadFundingFeeRows({
        client,
        startTime,
        endTime,
        symbol,
        logger,
      });

      return executionRows
        .map((item) => {
          const qty = Number(item.execQty ?? item.orderQty ?? Number.NaN);
          const entryPrice = Number(item.execPrice ?? Number.NaN);
          const entryTimestamp = Number(item.execTime ?? Number.NaN);
          const side = String(item.side ?? '');
          const orderId =
            typeof item.orderId === 'string' && item.orderId.trim()
              ? item.orderId
              : null;
          const orderLinkId =
            typeof item.orderLinkId === 'string' && item.orderLinkId.trim()
              ? item.orderLinkId
              : null;
          const openFee = toFiniteNumberOrNull(item.execFeeV2 ?? item.execFee);
          const fundingFee = sumFundingFeeForTrade({
            rows: fundingRows,
            symbol: String(item.symbol ?? ''),
            entryTimestamp: entryTimestamp,
            closedAt: endTime,
          });
          const totalFee = sumOptionalFees([openFee, fundingFee]);

          if (
            !String(item.symbol ?? '').trim() ||
            !Number.isFinite(qty) ||
            !Number.isFinite(entryTimestamp) ||
            !Number.isFinite(entryPrice) ||
            (side !== 'Buy' && side !== 'Sell') ||
            !orderLinkId
          ) {
            return null;
          }

          return {
            symbol: String(item.symbol),
            qty,
            entryPrice,
            entryTimestamp,
            direction: side === 'Buy' ? 'LONG' : 'SHORT',
            ...(orderId ? { orderId } : {}),
            ...(orderLinkId ? { orderLinkId } : {}),
            ...(openFee != null ? { openFee } : {}),
            ...(fundingFee != null ? { fundingFee } : {}),
            ...(totalFee != null ? { totalFee } : {}),
          } as ExchangeEntryRecord;
        })
        .filter((item): item is NonNullable<typeof item> => item != null)
        .sort((left, right) => left.entryTimestamp - right.entryTimestamp);
    },

    placeOrder: async ({
      symbol,
      price,
      qty,
      direction,
      isLimit,
      positionIntent,
      orderId,
      signal,
      leverage,
      beforeSubmit,
      onRejected,
      prepareEntrySubmission,
    }) => {
      return withBybitOrderLock(
        JSON.stringify([
          config.userName,
          config.accountId ?? 'default',
          symbol,
        ]),
        async () => {
          if (signal) {
            signal.orderLeverage = undefined;
            signal.orderLeverageCheck = undefined;
          }
          invalidatePositionSnapshot(symbol);
          const client = await getPrivateClient();
          const marketDataClient = await getPublicClient();

          if (!client || !marketDataClient) {
            if (signal) {
              signal.orderFailureReason = 'BYBIT_CLIENT_UNAVAILABLE';
            }
            return false;
          }

          const isLong = direction === 'LONG';

          if (positionIntent === 'increase') {
            const currentPosition = await getPositionSnapshot(symbol);
            if (!currentPosition || currentPosition.direction !== direction) {
              const failureReason = currentPosition
                ? 'POSITION_DIRECTION_MISMATCH'
                : 'POSITION_NOT_FOUND';
              if (signal) {
                signal.orderFailureReason = failureReason;
              }
              logger.log(
                'warn',
                'placeOrder: rejected position increase: %s',
                toJson(
                  {
                    symbol,
                    direction,
                    currentDirection: currentPosition?.direction ?? null,
                    failureReason,
                  },
                  true,
                ),
              );
              return false;
            }
          }

          let quantityCeiling = qty;
          let quantityRejection = '';
          for (let attempt = 0; attempt < 2; attempt += 1) {
            if (signal) {
              signal.orderLeverage = undefined;
              signal.orderLeverageCheck = undefined;
            }
            const meta = await getSymbolMeta(
              marketDataClient,
              symbol,
              attempt > 0,
            );

            let normalizedQty: ReturnType<typeof normalizeEntryQty>;
            try {
              normalizedQty = normalizeEntryQty(
                quantityCeiling,
                meta,
                isLimit === true,
              );
            } catch (error) {
              const reason =
                error instanceof Error
                  ? error.message
                  : 'BYBIT_ORDER_QTY_UNAVAILABLE';
              if (signal) signal.orderFailureReason = reason;
              logger.log(
                'warn',
                'placeOrder: quantity preparation failed: %s %s',
                symbol,
                reason,
              );
              return false;
            }
            if (attempt > 0 && normalizedQty.qtyNum >= quantityCeiling) {
              if (signal) signal.orderFailureReason = quantityRejection;
              return false;
            }
            const isQtyBelowMin = normalizedQty.qtyNum < meta.minOrderQty;

            if (isQtyBelowMin) {
              if (signal) {
                signal.orderQty = normalizedQty.qtyNum;
                signal.orderValue = normalizedQty.qtyNum * price;
                signal.orderFailureReason = 'QTY_BELOW_MIN_ORDER';
              }
              logger.log(
                'warn',
                'placeOrder: rejected qty below minOrderQty: %s',
                toJson(
                  {
                    symbol,
                    qty,
                    normalizedOrderQty: normalizedQty.qtyNum,
                    minOrderQty: meta.minOrderQty,
                  },
                  true,
                ),
              );
              return false;
            }
            if (normalizedQty.qtyNum < qty) {
              logger.log(
                'info',
                'placeOrder: quantity reduced: %s',
                toJson({
                  symbol,
                  requestedQty: qty,
                  orderQty: normalizedQty.qtyNum,
                  maxOrderQty: isLimit
                    ? meta.maxLimitOrderQty
                    : meta.maxMarketOrderQty,
                  orderType: isLimit ? 'Limit' : 'Market',
                }),
              );
            }
            const orderQty = normalizedQty.qtyNum;
            const orderQtyStr = normalizedQty.qtyStr;
            if (signal) {
              signal.orderQty = orderQty;
              signal.orderValue = orderQty * price;
            }

            const entryNormalized = isLimit
              ? normalizePrice(price, 'ENTRY', meta)
              : undefined;

            logger.log(
              'info',
              'placeOrder: %s',
              toJson(
                {
                  symbol,
                  price,
                  qty,
                  direction,
                  orderQty,
                  orderQtyStr,
                },
                true,
              ),
            );

            try {
              const orderLeverage = await prepareBybitLeverage({
                client,
                marketClient: marketDataClient,
                symbol,
                requested: leverage ?? 10,
                direction,
                qty: orderQty,
                price,
                onCheck: (check) => {
                  if (signal) signal.orderLeverageCheck = check;
                },
              });
              if (signal) signal.orderLeverage = orderLeverage;
              logger.log(
                'info',
                'placeOrder:leverage %s %s',
                symbol,
                toJson(orderLeverage),
              );
            } catch (error) {
              const reason =
                error instanceof Error && error.message.startsWith('BYBIT_')
                  ? error.message
                  : 'BYBIT_LEVERAGE_UNAVAILABLE';
              if (signal) signal.orderFailureReason = reason;
              logger.log(
                'warn',
                'placeOrder: leverage preparation failed: %s %s',
                symbol,
                reason,
              );
              return false;
            }

            const admittedOrderId = await beforeSubmit?.({ qty: orderQty });
            if (typeof admittedOrderId === 'string') {
              orderId = admittedOrderId;
              if (signal) signal.orderId = orderId;
            }
            const submission = {
              category: BYBIT_CATEGORY,
              symbol,
              price: entryNormalized?.priceStr || undefined,
              side: isLong ? ('Buy' as const) : ('Sell' as const),
              orderType: isLimit ? ('Limit' as const) : ('Market' as const),
              qty: orderQtyStr,
              orderFilter: 'Order' as const,
              orderLinkId: orderId?.trim() ? orderId : undefined,
            };
            if (prepareEntrySubmission && !submission.orderLinkId) {
              throw new Error('ENTRY_LIFECYCLE_CLIENT_ORDER_ID_REQUIRED');
            }
            const receipt = submission.orderLinkId
              ? await prepareEntrySubmission?.(submission.orderLinkId, orderQty)
              : undefined;
            const sentAt = Date.now();
            const request = client.submitOrder(submission).then(
              async (response) => {
                const receivedAt = Date.now();
                const exchangeTime = Number(response.time);
                await receipt?.response({
                  receivedAt,
                  ...(exchangeTime > 0 && Number.isSafeInteger(exchangeTime)
                    ? { exchangeTime }
                    : {}),
                  exchangeOrderId: response.result?.orderId || undefined,
                  code: response.retCode,
                  status:
                    response.retCode === 0
                      ? 'accepted'
                      : definiteOrderRejections.has(response.retCode) ||
                          isMaxOrderQuantityRejected(response)
                        ? 'rejected'
                        : 'unknown',
                });
                return response;
              },
              async (error: unknown) => {
                await receipt?.response({
                  receivedAt: Date.now(),
                  status: 'unknown',
                });
                throw error;
              },
            );
            const [orderRes] = await Promise.all([
              request,
              receipt?.sent(sentAt),
            ]);

            logger.log(
              getLogLevel(orderRes),
              'placeOrder:response: %s',
              toJson(orderRes, true),
            );

            if (orderRes.retCode !== 0) {
              if (attempt === 0 && isMaxOrderQuantityRejected(orderRes)) {
                await onRejected?.(true);
                quantityCeiling = orderQty;
                quantityRejection = orderRes.retMsg;
                continue;
              }
              if (signal) {
                signal.orderFailureCode = orderRes.retCode;
                signal.orderFailureReason =
                  typeof orderRes.retMsg === 'string' && orderRes.retMsg.trim()
                    ? orderRes.retMsg.trim()
                    : `BYBIT_RETCODE_${orderRes.retCode}`;
              }
              if (!definiteOrderRejections.has(orderRes.retCode)) {
                throw new Error(
                  `BYBIT_ORDER_SUBMISSION_UNCONFIRMED:${orderRes.retCode}`,
                );
              }
              await onRejected?.();
              return false;
            }

            if (signal) {
              signal.orderFailureCode = undefined;
              signal.orderFailureReason = undefined;
            }
            invalidatePositionSnapshot(symbol);
            return true;
          }
          return false;
        },
      );
    },

    setPositionProtection,

    setTakeProfits,

    setStopLoss,

    closePosition: async ({ symbol, direction, orderId }) => {
      invalidatePositionSnapshot(symbol);
      const client = await getPrivateClient();

      if (!client) {
        return false;
      }

      const closeRes = await client.submitOrder({
        category: BYBIT_CATEGORY,
        symbol,
        side: direction === 'LONG' ? 'Sell' : 'Buy',
        orderType: 'Market',
        qty: '0',
        reduceOnly: true,
        closeOnTrigger: true,
        ...(orderId ? { orderLinkId: orderId } : {}),
      });

      logger.log(
        getLogLevel(closeRes),
        'closePosition: %s, %s, %s',
        symbol,
        direction,
        toJson(closeRes, true),
      );

      if (closeRes.retCode !== 0) {
        if (!definiteOrderRejections.has(closeRes.retCode)) {
          throw new Error(
            `BYBIT_CLOSE_SUBMISSION_UNCONFIRMED:${closeRes.retCode}`,
          );
        }
        return false;
      }

      invalidatePositionSnapshot(symbol);
      return true;
    },

    getFundingRateHistory: async (rateRequest) => {
      const client = await getPublicClient();
      if (!client) return [];

      const safeLimit = Math.min(
        FUNDING_HISTORY_LIMIT,
        Math.max(1, Math.trunc(rateRequest.limit ?? FUNDING_HISTORY_LIMIT)),
      );
      const byTimestamp = new Map<number, FundingRatePoint>();
      let cursorEnd = Math.trunc(rateRequest.endTime);

      while (
        Number.isFinite(cursorEnd) &&
        cursorEnd >= (rateRequest.startTime ?? 0)
      ) {
        const response = await client.getFundingRateHistory({
          category: BYBIT_CATEGORY,
          symbol: rateRequest.symbol.trim().toUpperCase(),
          endTime: cursorEnd,
          limit: safeLimit,
        });

        if (response.retCode !== 0) {
          throw new Error(
            `Bybit funding history failed: ${response.retCode} ${response.retMsg}`,
          );
        }

        const page = (response.result?.list ?? []) as unknown as Array<
          Record<string, unknown>
        >;
        if (!page.length) break;

        let oldestTimestamp = Number.POSITIVE_INFINITY;
        for (const item of page) {
          const timestamp = Number(item.fundingRateTimestamp);
          const rate = Number(item.fundingRate);
          if (!Number.isFinite(timestamp) || !Number.isFinite(rate)) continue;
          oldestTimestamp = Math.min(oldestTimestamp, timestamp);
          if (timestamp >= (rateRequest.startTime ?? 0)) {
            byTimestamp.set(timestamp, {
              symbol: String(item.symbol ?? rateRequest.symbol),
              timestamp,
              rate,
            });
          }
        }

        if (
          page.length < safeLimit ||
          !Number.isFinite(oldestTimestamp) ||
          oldestTimestamp <= (rateRequest.startTime ?? 0)
        ) {
          break;
        }

        const nextEnd = oldestTimestamp - 1;
        if (nextEnd >= cursorEnd) break;
        cursorEnd = nextEnd;
      }

      return [...byTimestamp.values()].sort(
        (left, right) => left.timestamp - right.timestamp,
      );
    },

    getTradingFeeRate: async (symbol) => {
      const client = await getPrivateClient();
      if (!client) return null;

      const normalizedSymbol = symbol.trim().toUpperCase();
      const response = await client.getFeeRate({
        category: BYBIT_CATEGORY,
        symbol: normalizedSymbol,
      });
      if (response.retCode !== 0) return null;

      const row = (response.result?.list ?? []).find(
        (item) => String(item.symbol ?? '').toUpperCase() === normalizedSymbol,
      );
      const makerRate = Number(row?.makerFeeRate);
      const takerRate = Number(row?.takerFeeRate);
      if (!Number.isFinite(makerRate) || !Number.isFinite(takerRate)) {
        return null;
      }

      return {
        symbol: normalizedSymbol,
        makerRate,
        takerRate,
        source: 'exchange-account',
        capturedAt: Date.now(),
      };
    },

    getTopOfBookTicker: async (symbol) => {
      const client = await getPublicClient();
      const normalizedSymbol = String(symbol ?? '')
        .trim()
        .toUpperCase();
      if (!client || !normalizedSymbol) return null;

      const response = await client.getTickers({
        category: BYBIT_CATEGORY,
        symbol: normalizedSymbol,
      });
      if (response.retCode !== 0) return null;

      const row = response.result?.list?.find(
        (item) => String(item.symbol ?? '').toUpperCase() === normalizedSymbol,
      );
      const bidPrice = toFiniteNumberOrNull(row?.bid1Price);
      const bidQty = toFiniteNumberOrNull(row?.bid1Size);
      const askPrice = toFiniteNumberOrNull(row?.ask1Price);
      const askQty = toFiniteNumberOrNull(row?.ask1Size);
      if (
        bidPrice == null ||
        bidPrice <= 0 ||
        bidQty == null ||
        bidQty < 0 ||
        askPrice == null ||
        askPrice <= 0 ||
        askQty == null ||
        askQty < 0
      ) {
        return null;
      }

      return {
        symbol: normalizedSymbol,
        bidPrice,
        bidQty,
        askPrice,
        askQty,
        timestamp: toFiniteNumberOrNull(response.time) ?? Date.now(),
      };
    },

    getTickers: async (query = {}) => {
      const client = await getPublicClient();

      if (!client) {
        return [];
      }

      const requestedUniverse = resolveConnectorUniverse(
        BYBIT_CAPABILITIES,
        query.universe ?? universe,
      );
      const instruments = await listInstruments({
        ...query,
        universe: requestedUniverse,
      });
      const allowedSymbols = instruments.length
        ? new Set(instruments.map((instrument) => instrument.symbol))
        : null;

      const data = await client.getTickers({
        category: BYBIT_CATEGORY,
      });

      return data.result.list
        .filter(
          (item) =>
            allowedSymbols == null ||
            allowedSymbols.has(String(item.symbol ?? '')),
        )
        .map((item) => normalizeTickerData(item as any));
    },
  };
};
