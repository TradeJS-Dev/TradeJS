import { createHash, randomUUID } from 'node:crypto';
import type {
  ApiRequestError,
  OrderParameters,
} from '@nktkas/hyperliquid/api/exchange';
import type {
  Connector,
  ConnectorConfig,
  EntrySubmissionReceipt,
  Order,
  PortfolioOrderObservation,
  PositionPnlSnapshot,
  Tp,
  TradingAccountRef,
} from '@tradejs/types';

type Hex = `0x${string}`;
type WireOrder = OrderParameters['orders'][number];
export interface PerpAsset {
  id: number;
  name: string;
  symbol: string;
  szDecimals: number;
  maxLeverage: number;
  isDelisted?: boolean;
}

interface TradingConfig {
  account: TradingAccountRef;
  config: ConnectorConfig;
  assetFor: (symbol: string) => Promise<PerpAsset>;
  symbolFor: (coin: string) => string;
  getBook: (
    symbol: string,
    limit: number,
  ) => Promise<{
    timestamp: number;
    bids: [number, number][];
    asks: [number, number][];
  } | null>;
}

const addressPattern = /^0x[0-9a-f]{40}$/i;
const keyPattern = /^0x[0-9a-f]{64}$/i;
const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const cloid = (id: string): Hex => `0x${hash(id).slice(0, 32)}`;
const maxQuoteAgeMs = 10_000;
const maxSlippage = 0.005;
const fillPageLimit = 500;

function decimal(raw: string | null, label: string) {
  if (typeof raw !== 'string' || !/^-?\d+(\.\d+)?$/.test(raw))
    throw new Error(`Invalid Hyperliquid ${label}`);
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`Invalid Hyperliquid ${label}`);
  return value;
}

function positive(value: number, label: string) {
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`Invalid Hyperliquid ${label}`);
  return value;
}

function instrumentDecimals(asset: PerpAsset) {
  if (
    !Number.isInteger(asset.szDecimals) ||
    asset.szDecimals < 0 ||
    asset.szDecimals > 6
  )
    throw new Error('Invalid Hyperliquid instrument precision');
  return asset.szDecimals;
}

function wireDecimal(value: number, precision: number) {
  return value.toFixed(precision).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

function roundUnits(value: number, up: boolean) {
  const nearest = Math.round(value);
  // Preserve exact decimal units after binary floating-point arithmetic.
  if (Math.abs(value - nearest) <= Number.EPSILON * Math.max(value, 1) * 2)
    return nearest;
  return up ? Math.ceil(value) : Math.floor(value);
}

function pricePrecision(price: number, asset: PerpAsset) {
  return Math.max(
    0,
    Math.min(6 - instrumentDecimals(asset), 4 - Math.floor(Math.log10(price))),
  );
}

function roundPrice(price: number, asset: PerpAsset, up: boolean) {
  positive(price, 'price');
  const precision = pricePrecision(price, asset);
  const scale = 10 ** precision;
  const units = positive(roundUnits(price * scale, up), 'rounded price');
  return wireDecimal(units / scale, precision);
}

function roundSize(size: number, asset: PerpAsset) {
  const precision = instrumentDecimals(asset);
  const scale = 10 ** precision;
  const units = roundUnits(positive(size, 'size') * scale, false);
  if (!Number.isSafeInteger(units))
    throw new Error('Invalid Hyperliquid size units');
  return wireDecimal(units / scale, precision);
}

const exchangeOrderId = (id: number) => {
  if (!Number.isSafeInteger(id) || id < 0)
    throw new Error('Invalid Hyperliquid order ID');
  return String(id);
};

function isSingleOrderRejection(error: ApiRequestError) {
  const payload = error.response as
    | {
        status?: unknown;
        response?: { type?: unknown; data?: { statuses?: unknown } };
      }
    | null
    | undefined;
  const statuses = payload?.response?.data?.statuses;
  if (
    payload?.status !== 'ok' ||
    payload.response?.type !== 'order' ||
    !Array.isArray(statuses) ||
    statuses.length !== 1
  )
    return false;
  const [status] = statuses as unknown[];
  return (
    typeof status === 'object' &&
    status !== null &&
    'error' in status &&
    typeof status.error === 'string' &&
    // A duplicate client ID can refer to an already accepted order.
    !/duplicate|cloid|client.order.id/i.test(status.error)
  );
}

export async function createTrading({
  account,
  config,
  assetFor,
  symbolFor,
  getBook,
}: TradingConfig) {
  const address = account.apiKey?.toLowerCase();
  if (!address || !addressPattern.test(address))
    throw new Error('Hyperliquid requires a valid account address');
  const user = address as Hex;
  // Lazy imports preserve the connectors package's CommonJS and ESM entry points.
  const [
    { ExchangeClient, HttpTransport, InfoClient },
    { ApiRequestError },
    { privateKeyToAccount },
  ] = await Promise.all([
    import('@nktkas/hyperliquid'),
    import('@nktkas/hyperliquid/api/exchange'),
    import('viem/accounts'),
  ]);
  type Exchange = InstanceType<typeof ExchangeClient>;
  type Info = InstanceType<typeof InfoClient>;
  const transport = new HttpTransport({
    isTestnet: account.environment === 'testnet',
  });
  const info = new InfoClient({ transport });
  const writable = !account.readOnly;
  const secret = account.apiSecret;
  if (writable && (!secret || !keyPattern.test(secret)))
    throw new Error('Hyperliquid requires an API wallet key');
  const wallet = writable && secret ? privateKeyToAccount(secret as Hex) : null;
  const exchange =
    wallet &&
    new ExchangeClient({
      transport,
      wallet,
      defaultExpiresAfter: () => Date.now() + 10_000,
    });
  const getExchange = async () => {
    if (!exchange || !wallet)
      throw new Error('Hyperliquid account is read-only');
    const role = await info.userRole({ user: wallet.address });
    if (role.role !== 'agent' || role.data?.user?.toLowerCase() !== user)
      throw new Error(
        'Hyperliquid API wallet is not authorized for this account',
      );
    return exchange;
  };

  const prefix = `0x${hash(JSON.stringify([user, config.deploymentId, account.environment, 'protection'])).slice(0, 16)}`;
  const protectionId = (): Hex =>
    `${prefix}${randomUUID().replace(/-/g, '').slice(0, 16)}` as Hex;
  const getOpenOrders = async () => {
    const orders = await info.frontendOpenOrders({ user });
    if (!Array.isArray(orders))
      throw new Error('Invalid Hyperliquid open orders');
    return orders;
  };
  type OpenOrder = Awaited<ReturnType<typeof getOpenOrders>>[number];
  const isOwnedProtection = (order: OpenOrder, coin: string) =>
    order.coin === coin &&
    order.reduceOnly === true &&
    order.isTrigger === true &&
    order.cloid?.startsWith(prefix);
  const isStop = (order: OpenOrder) => order.orderType === 'Stop Market';
  const matchesProtection = (observed: OpenOrder, desired: WireOrder) =>
    'trigger' in desired.t &&
    observed.side === (desired.b ? 'B' : 'A') &&
    observed.orderType ===
      (desired.t.trigger.tpsl === 'sl'
        ? 'Stop Market'
        : 'Take Profit Market') &&
    decimal(observed.triggerPx, 'trigger price') ===
      Number(desired.t.trigger.triggerPx) &&
    decimal(observed.limitPx, 'protection limit') === Number(desired.p) &&
    decimal(observed.sz, 'protection size') === Number(desired.s);

  const cancelOpenOrders = async (
    client: Exchange,
    asset: PerpAsset,
    orders: OpenOrder[],
  ) => {
    if (!orders.length) return;
    const cancelled = await client.cancel({
      cancels: orders.map(({ oid }) => ({
        a: asset.id,
        o: Number(exchangeOrderId(oid)),
      })),
    });
    if (
      cancelled.response.data.statuses.length !== orders.length ||
      cancelled.response.data.statuses.some((status) => status !== 'success')
    )
      throw new Error('Hyperliquid protection cleanup is unconfirmed');
    const cancelledIds = new Set(orders.map(({ oid }) => oid));
    if ((await getOpenOrders()).some(({ oid }) => cancelledIds.has(oid)))
      throw new Error('Hyperliquid protection cancellation is unconfirmed');
  };
  const getPositionRows = async () => {
    const summary = await info.clearinghouseState({ user });
    if (!Array.isArray(summary?.assetPositions))
      throw new Error('Invalid Hyperliquid account positions');
    const seen = new Set<string>();
    return summary.assetPositions.flatMap(({ position }) => {
      if (
        !position ||
        typeof position.coin !== 'string' ||
        !position.coin ||
        seen.has(position.coin)
      )
        throw new Error('Invalid Hyperliquid account position');
      seen.add(position.coin);
      const signedSize = decimal(position.szi, 'position size');
      if (!signedSize) return [];
      return [
        {
          coin: position.coin,
          symbol: symbolFor(position.coin),
          qty: Math.abs(signedSize),
          price: positive(
            decimal(position.entryPx, 'entry price'),
            'entry price',
          ),
          direction: signedSize > 0 ? ('LONG' as const) : ('SHORT' as const),
          unrealizedPnl: decimal(position.unrealizedPnl, 'unrealized PnL'),
        },
      ];
    });
  };
  const getPositions = async () => {
    const rows = await getPositionRows();
    if (!rows.length) return [];
    const orders = await getOpenOrders();
    return rows.map((row) => {
      const owned = orders.filter(
        (order) =>
          isOwnedProtection(order, row.coin) &&
          order.side === (row.direction === 'LONG' ? 'A' : 'B'),
      );
      const stop = owned.find(
        (order) => isStop(order) && decimal(order.sz, 'stop size') >= row.qty,
      );
      return {
        ...row,
        ...(stop && {
          slPrice: positive(
            decimal(stop.triggerPx, 'stop price'),
            'stop price',
          ),
        }),
      };
    });
  };
  const getPosition: Connector['getPosition'] = async (symbol) => {
    const { symbol: normalized } = await assetFor(symbol);
    return (
      (await getPositions()).find(
        (position) => position.symbol === normalized,
      ) ?? null
    );
  };

  const getOrderObservation: NonNullable<
    Connector['getEntryOrderObservation']
  > = async ({ symbol, orderId }) => {
    const { name, szDecimals } = await assetFor(symbol);
    const clientId = cloid(orderId);
    const result = await info.orderStatus({ user, oid: clientId });
    if (result?.status === 'unknownOid') return null;
    if (result?.status !== 'order')
      throw new Error('Invalid Hyperliquid order response');
    const { order, status, statusTimestamp } = result.order;
    if (
      order.coin !== name ||
      order.cloid?.toLowerCase() !== clientId ||
      !Number.isSafeInteger(statusTimestamp) ||
      statusTimestamp <= 0
    )
      throw new Error('Hyperliquid order identity mismatch');
    const original = positive(
      decimal(order.origSz, 'original order size'),
      'original order size',
    );
    if (!Number.isInteger(szDecimals) || szDecimals < 0 || szDecimals > 6)
      throw new Error('Invalid Hyperliquid instrument precision');
    const remaining = decimal(order.sz, 'remaining order size');
    if (remaining < 0 || remaining > original)
      throw new Error('Invalid Hyperliquid remaining order size');
    const filledQty =
      status === 'filled'
        ? original
        : Number((original - remaining).toFixed(szDecimals));
    let observed: PortfolioOrderObservation['status'];
    if (status === 'filled') observed = 'filled';
    else if (status === 'open' || status === 'triggered')
      observed = filledQty > 0 ? 'partial' : 'pending';
    else if (/cancell?ed$/i.test(status) || status === 'internalCancel')
      observed = 'cancelled';
    else if (/rejected$/i.test(status) && filledQty === 0)
      observed = 'rejected';
    else return null;
    return {
      id: orderId,
      filledQty,
      status: observed,
      exchangeOrderId: exchangeOrderId(order.oid),
      exchangeTime: statusTimestamp,
      receivedAt: Date.now(),
    };
  };

  const submit = async (
    client: Exchange,
    order: WireOrder,
    receipt?: EntrySubmissionReceipt,
  ) => {
    await receipt?.sent(Date.now());
    let result: Awaited<ReturnType<Exchange['order']>>;
    try {
      result = await client.order({ orders: [order], grouping: 'na' });
    } catch (error) {
      const rejected =
        error instanceof ApiRequestError && isSingleOrderRejection(error);
      await receipt?.response({
        status: rejected ? 'rejected' : 'unknown',
        receivedAt: Date.now(),
      });
      if (rejected) return null;
      throw error;
    }
    const [status] = result.response?.data?.statuses ?? [];
    const receivedAt = Date.now();
    const id =
      typeof status === 'object' && status !== null
        ? 'filled' in status
          ? status.filled.oid
          : 'resting' in status
            ? status.resting.oid
            : undefined
        : undefined;
    if (
      result.status !== 'ok' ||
      result.response?.type !== 'order' ||
      result.response.data.statuses.length !== 1 ||
      id === undefined
    ) {
      await receipt?.response({ status: 'unknown', receivedAt });
      throw new Error('Hyperliquid order result is unconfirmed');
    }
    await receipt?.response({
      status: 'accepted',
      receivedAt,
      exchangeOrderId: exchangeOrderId(id),
    });
    return status;
  };

  const marketPrice = async (
    asset: PerpAsset,
    isBuy: boolean,
    signalPrice?: number,
  ) => {
    const book = await getBook(asset.symbol, 1);
    const touch = (isBuy ? book?.asks : book?.bids)?.[0]?.[0];
    const age = Date.now() - (book?.timestamp ?? 0);
    if (!touch || age < 0 || age > maxQuoteAgeMs)
      throw new Error('Hyperliquid order book quote is unavailable or stale');
    const quoteLimit = touch * (isBuy ? 1 + maxSlippage : 1 - maxSlippage);
    const signalLimit =
      signalPrice === undefined
        ? quoteLimit
        : positive(signalPrice, 'signal price') *
          (isBuy ? 1 + maxSlippage : 1 - maxSlippage);
    const limit = isBuy
      ? Math.min(quoteLimit, signalLimit)
      : Math.max(quoteLimit, signalLimit);
    const price = roundPrice(limit, asset, !isBuy);
    if (isBuy ? Number(price) < touch : Number(price) > touch)
      throw new Error('Hyperliquid quote is outside the execution price limit');
    return price;
  };

  const placeOrder: Connector['placeOrder'] = async (order: Order) => {
    const { direction, symbol, leverage, signal } = order;
    const client = await getExchange();
    const asset = await assetFor(symbol);
    if (asset.isDelisted) throw new Error('Hyperliquid instrument is delisted');
    if (order.isLimit) throw new Error('Hyperliquid supports IOC entries only');
    const current = (await getPositionRows()).find(
      (row) => row.coin === asset.name,
    );
    if (current || order.positionIntent === 'increase')
      throw new Error('Hyperliquid requires a new position');
    const open = (await getOpenOrders()).filter(
      ({ coin }) => coin === asset.name,
    );
    if (open.some((candidate) => !isOwnedProtection(candidate, asset.name)))
      throw new Error('Hyperliquid instrument has an unmanaged open order');
    await cancelOpenOrders(client, asset, open);
    const b = direction === 'LONG';
    const s = roundSize(order.qty, asset);
    const qty = positive(Number(s), 'rounded order size');
    if (leverage !== undefined) {
      if (
        !Number.isInteger(leverage) ||
        leverage < 1 ||
        leverage > asset.maxLeverage
      )
        throw new Error('Invalid Hyperliquid leverage');
      const currentAsset = await info.activeAssetData({
        user,
        coin: asset.name,
      });
      if (currentAsset.leverage.value !== leverage) {
        await client.updateLeverage({
          asset: asset.id,
          isCross: currentAsset.leverage.type === 'cross',
          leverage,
        });
      }
    }
    const p = await marketPrice(asset, b, order.price);
    const admittedId = await order.beforeSubmit?.({ qty });
    const id = admittedId ?? order.orderId ?? randomUUID();
    if (signal) {
      signal.orderId = id;
      signal.orderQty = qty;
    }
    const receipt = await order.prepareEntrySubmission?.(id, qty);
    const result = await submit(
      client,
      {
        a: asset.id,
        b,
        p,
        s,
        r: false,
        c: cloid(id),
        t: { limit: { tif: 'Ioc' } },
      },
      receipt,
    );
    if (!result) {
      await order.onRejected?.();
      return false;
    }
    if (typeof result === 'object' && 'filled' in result) {
      const filledQty = positive(
        decimal(result.filled.totalSz, 'filled size'),
        'filled size',
      );
      if (filledQty > qty)
        throw new Error('Hyperliquid fill exceeds submitted size');
      await order.observeEntryOrder?.({
        id,
        filledQty,
        status: filledQty === qty ? 'filled' : 'cancelled',
        exchangeOrderId: exchangeOrderId(result.filled.oid),
        receivedAt: Date.now(),
      });
    }
    return true;
  };

  const closePosition: Connector['closePosition'] = async ({
    symbol,
    direction,
    orderId,
  }) => {
    const client = await getExchange();
    const asset = await assetFor(symbol);
    const position = (await getPositionRows()).find(
      (row) => row.coin === asset.name,
    );
    if (!position) return true;
    if (position.direction !== direction)
      throw new Error(
        'Hyperliquid close direction does not match the position',
      );
    const b = direction === 'SHORT';
    const p = await marketPrice(asset, b);
    const s = roundSize(position.qty, asset);
    positive(Number(s), 'rounded close size');
    const result = await submit(client, {
      a: asset.id,
      b,
      p,
      s,
      r: true,
      c: cloid(orderId ?? randomUUID()),
      t: { limit: { tif: 'Ioc' } },
    });
    // The strategy exit path records closure when this function returns.
    // Keep an explicit rejection available to the recovery path, which reconciles it.
    if (!result && orderId) return false;
    if ((await getPositionRows()).some((row) => row.coin === asset.name))
      throw new Error(
        'Hyperliquid close is unconfirmed: position remains open',
      );
    return true;
  };

  const setProtection = async (
    symbol: string,
    direction: 'LONG' | 'SHORT',
    stopLoss: number | null | undefined,
    takeProfits: Tp[] | undefined,
  ) => {
    const client = await getExchange();
    const asset = await assetFor(symbol);
    const position = (await getPositionRows()).find(
      (row) => row.coin === asset.name,
    );
    if (!position || position.direction !== direction) return false;
    const b = direction === 'SHORT';
    const trigger = (
      price: number,
      qty: number,
      tpsl: 'sl' | 'tp',
    ): WireOrder => {
      const triggerPx = roundPrice(price, asset, tpsl === 'sl' ? b : !b);
      const executionLimit =
        Number(triggerPx) * (b ? 1 + maxSlippage : 1 - maxSlippage);
      return {
        a: asset.id,
        b,
        p: roundPrice(executionLimit, asset, !b),
        s: roundSize(qty, asset),
        r: true,
        c: protectionId(),
        t: { trigger: { triggerPx, tpsl, isMarket: true } },
      };
    };
    const stop =
      stopLoss == null ? [] : [trigger(stopLoss, position.qty, 'sl')];
    const profits = takeProfits?.filter(({ done }) => !done) ?? [];
    let remainingRate = 1;
    const exits = profits
      .map(({ price, rate }) => {
        if (!Number.isFinite(rate) || rate <= 0 || rate > remainingRate + 1e-12)
          throw new Error('Invalid Hyperliquid take-profit allocation');
        remainingRate -= rate;
        return trigger(price, position.qty * rate, 'tp');
      })
      .filter((order) => Number(order.s) > 0);
    const desired = [...stop, ...exits];
    const coversPosition = (order: WireOrder) =>
      Number(order.s) === position.qty;
    if (stop.length && !coversPosition(stop[0]))
      throw new Error('Hyperliquid stop size does not cover the position');
    const before = (await getOpenOrders()).filter((order) =>
      isOwnedProtection(order, asset.name),
    );
    const unchanged = new Set<number>();
    for (const order of desired) {
      const existing = before.find(
        (candidate) =>
          !unchanged.has(candidate.oid) && matchesProtection(candidate, order),
      );
      if (existing) {
        unchanged.add(existing.oid);
        continue;
      }
      const result = await client.order({ orders: [order], grouping: 'na' });
      const [status] = result.response.data.statuses;
      if (
        result.response.data.statuses.length !== 1 ||
        !(
          status === 'waitingForTrigger' ||
          (typeof status === 'object' && status !== null && 'resting' in status)
        )
      )
        throw new Error('Hyperliquid protection is unconfirmed');
    }
    const after = (await getOpenOrders()).filter((order) =>
      isOwnedProtection(order, asset.name),
    );
    const retained = new Set<number>();
    for (const order of desired) {
      const verified = after.find(
        (candidate) =>
          !retained.has(candidate.oid) && matchesProtection(candidate, order),
      );
      if (!verified)
        throw new Error('Hyperliquid protection is missing from open orders');
      retained.add(verified.oid);
    }
    const stale = after.filter(
      (order) =>
        !retained.has(order.oid) &&
        (isStop(order) ? stopLoss !== undefined : takeProfits !== undefined),
    );
    await cancelOpenOrders(client, asset, stale);
    return true;
  };

  const readFills = async (startTime: number, endTime: number) => {
    if (
      !Number.isSafeInteger(startTime) ||
      !Number.isSafeInteger(endTime) ||
      startTime < 0 ||
      endTime < startTime
    )
      throw new Error('Invalid Hyperliquid execution time window');
    type Fill = Awaited<ReturnType<Info['userFillsByTime']>>[number];
    const fills = new Map<number, Fill>();
    let cursor = startTime;
    while (cursor <= endTime) {
      const page = await info.userFillsByTime({
        user,
        startTime: cursor,
        endTime,
        aggregateByTime: false,
      });
      if (!Array.isArray(page))
        throw new Error('Invalid Hyperliquid executions');
      let lastTime = cursor;
      for (const fill of page) {
        if (
          !Number.isSafeInteger(fill.time) ||
          fill.time < cursor ||
          fill.time > endTime ||
          !Number.isSafeInteger(fill.tid)
        )
          throw new Error('Invalid Hyperliquid execution identity');
        fills.set(fill.tid, fill);
        lastTime = Math.max(lastTime, fill.time);
      }
      if (page.length < fillPageLimit) return [...fills.values()];
      // Repeat the boundary timestamp to keep all fills sharing the last millisecond.
      if (lastTime === cursor)
        throw new Error('Incomplete Hyperliquid execution pagination');
      cursor = lastTime;
    }
    return [...fills.values()];
  };

  return {
    getPositions,
    getPosition,
    getOpenPositionPnl: async () => {
      const positions = await getPositions();
      if (!positions.length) return [];
      const [meta, contexts] = await info.metaAndAssetCtxs();
      if (meta.universe.length !== contexts.length)
        throw new Error('Hyperliquid metadata and mark counts differ');
      const marks = new Map(
        meta.universe.map(({ name }, index) => [name, contexts[index].markPx]),
      );
      const observedAt = Date.now();
      return positions.map(
        ({ coin, ...position }): PositionPnlSnapshot => ({
          ...position,
          observedAt,
          currentPrice: positive(
            decimal(marks.get(coin) ?? null, 'mark price'),
            'mark price',
          ),
        }),
      );
    },
    getEntryPositionObservation: async ({ symbol }) => {
      const position = await getPosition(symbol);
      if (!position) return null;
      const asset = await assetFor(symbol);
      return {
        ...position,
        priceTickSize:
          10 ** -pricePrecision(position.slPrice ?? position.price, asset),
      };
    },
    getEntryOrderObservation: getOrderObservation,
    getEntryExecutionFills: async ({
      symbol,
      clientOrderId,
      startTime,
      endTime,
    }) => {
      const fact = await getOrderObservation({
        symbol,
        orderId: clientOrderId,
      });
      if (!fact) return { complete: false, fills: [] };
      const receivedAt = Date.now();
      const fills = (await readFills(startTime, endTime))
        .filter(
          (fill) =>
            String(fill.oid) === fact.exchangeOrderId &&
            symbolFor(fill.coin) === symbol,
        )
        .map((fill) => ({
          executionId: String(fill.tid),
          exchangeOrderId: exchangeOrderId(fill.oid),
          exchangeTime: fill.time,
          receivedAt,
          qty: positive(decimal(fill.sz, 'execution size'), 'execution size'),
          price: positive(
            decimal(fill.px, 'execution price'),
            'execution price',
          ),
        }));
      return {
        complete:
          Math.abs(
            fills.reduce((sum, fill) => sum + fill.qty, 0) - fact.filledQty,
          ) <=
          fact.filledQty * 1e-8,
        fills,
      };
    },
    getEntryExecutions: async ({ symbol, startTime, endTime, limit }) => {
      const entries = (await readFills(startTime, endTime)).flatMap((fill) => {
        const normalized = symbolFor(fill.coin);
        if (
          (symbol && symbol !== normalized) ||
          (fill.dir !== 'Open Long' && fill.dir !== 'Open Short')
        )
          return [];
        return [
          {
            symbol: normalized,
            direction:
              fill.dir === 'Open Long' ? ('LONG' as const) : ('SHORT' as const),
            qty: positive(decimal(fill.sz, 'execution size'), 'execution size'),
            entryPrice: positive(
              decimal(fill.px, 'execution price'),
              'execution price',
            ),
            entryTimestamp: fill.time,
            orderId: exchangeOrderId(fill.oid),
            openFee: decimal(fill.fee, 'execution fee'),
          },
        ];
      });
      return entries
        .sort((a, b) => b.entryTimestamp - a.entryTimestamp)
        .slice(0, limit);
    },
    cancelEntryOrder: async ({ symbol, orderId }) => {
      const client = await getExchange();
      const asset = await assetFor(symbol);
      const { response } = await client.cancelByCloid({
        cancels: [{ asset: asset.id, cloid: cloid(orderId) }],
      });
      return (
        response.data.statuses.length === 1 &&
        response.data.statuses[0] === 'success'
      );
    },
    placeOrder,
    closePosition,
    setPositionProtection: ({
      symbol,
      direction,
      stopLossPrice,
      takeProfits,
    }) => setProtection(symbol, direction, stopLossPrice, takeProfits),
    setStopLoss: ({ symbol, direction, stopLossPrice }) =>
      setProtection(symbol, direction, stopLossPrice, undefined),
    setTakeProfits: ({ symbol, direction, takeProfits }) =>
      setProtection(symbol, direction, undefined, takeProfits),
  } satisfies Pick<
    Connector,
    | 'getPosition'
    | 'getPositions'
    | 'getOpenPositionPnl'
    | 'getEntryPositionObservation'
    | 'getEntryOrderObservation'
    | 'getEntryExecutionFills'
    | 'getEntryExecutions'
    | 'cancelEntryOrder'
    | 'placeOrder'
    | 'closePosition'
    | 'setPositionProtection'
    | 'setStopLoss'
    | 'setTakeProfits'
  >;
}
