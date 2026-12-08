import type { OrderParameters } from '@nktkas/hyperliquid/api/exchange';
import { fetchWithRetry } from '@tradejs/core/http';
import type { ConnectorRuntime, TradingAccountRef } from '@tradejs/types';
import { HyperliquidConnectorCreator } from '../index';

jest.mock('@tradejs/core/http', () => ({ fetchWithRetry: jest.fn() }));

const mockOrder = jest.fn();
const mockOrderStatus = jest.fn();
const mockCancelByCloid = jest.fn();
const mockPosition = jest.fn();
const mockOpenOrders = jest.fn();
const mockUserRole = jest.fn();
const mockTransport = jest.fn();
jest.mock('@nktkas/hyperliquid', () => ({
  HttpTransport: function (options: unknown) {
    mockTransport(options);
  },
  InfoClient: function () {
    return {
      orderStatus: mockOrderStatus,
      clearinghouseState: mockPosition,
      frontendOpenOrders: mockOpenOrders,
      userRole: mockUserRole,
    };
  },
  ExchangeClient: function () {
    return { order: mockOrder, cancelByCloid: mockCancelByCloid };
  },
}));
jest.mock('@nktkas/hyperliquid/api/exchange', () => ({
  ApiRequestError: class extends Error {
    constructor(readonly response: unknown) {
      super('Exchange error');
    }
  },
}));
jest.mock('viem/accounts', () => ({
  privateKeyToAccount: () => ({ address: `0x${'2'.repeat(40)}` }),
}));

const address = `0x${'1'.repeat(40)}`;
const account: TradingAccountRef = {
  id: 'hyperliquid-test',
  label: 'Test',
  provider: 'hyperliquid',
  enabled: true,
  environment: 'testnet',
  universes: ['crypto'],
  apiKey: address,
  apiSecret: `0x${'3'.repeat(64)}`,
};
const now = 1_767_000_000_000;
const symbol = 'BTCUSDT';
const publicInfo = jest.mocked(fetchWithRetry);
const position = (size = '0.002') => ({
  assetPositions: [
    {
      position: {
        coin: 'BTC',
        szi: size,
        entryPx: '50000',
        unrealizedPnl: '0',
      },
    },
  ],
});
const emptyPosition = { assetPositions: [] };
const filled = (totalSz: string) => ({
  status: 'ok',
  response: {
    type: 'order',
    data: { statuses: [{ filled: { oid: 10, totalSz, avgPx: '50000' } }] },
  },
});
const entry = {
  symbol,
  direction: 'LONG' as const,
  price: 50000,
  qty: 0.002,
  timestamp: now,
};

async function create(overrides: Partial<TradingAccountRef> = {}) {
  const resolveTradingAccount = jest.fn(async () => ({
    ...account,
    ...overrides,
  }));
  const createCachedKline = jest.fn();
  const logger = {
    log: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  };
  const runtime: ConnectorRuntime = {
    resolveTradingAccount,
    createCachedKline,
    logger,
  };
  return HyperliquidConnectorCreator(
    {
      userName: 'test',
      accountId: account.id,
      deploymentId: 'testnet',
    },
    runtime,
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  mockUserRole.mockResolvedValue({ role: 'agent', data: { user: address } });
  mockPosition.mockResolvedValue(emptyPosition);
  mockOpenOrders.mockResolvedValue([]);
  publicInfo.mockImplementation(async (_url, init) => {
    const { type } = JSON.parse(String(init?.body));
    const payload =
      type === 'meta'
        ? { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }] }
        : {
            coin: 'BTC',
            time: now,
            levels: [[{ px: '49999', sz: '10' }], [{ px: '50000', sz: '10' }]],
          };
    return { ok: true, json: async () => payload } as Response;
  });
});

afterEach(() => jest.restoreAllMocks());

it('uses mainnet public data without creating a trading client for an unbound connector', async () => {
  const connector = await HyperliquidConnectorCreator({ userName: 'test' });
  await connector.listInstruments();
  expect(publicInfo.mock.calls[0][0]).toBe('https://api.hyperliquid.xyz/info');
  expect(mockTransport).not.toHaveBeenCalled();
  await expect(connector.placeOrder(entry)).rejects.toThrow(
    'public market data only',
  );
  expect(mockOrder).not.toHaveBeenCalled();
});

it('allows a read-only mainnet account to read positions while rejecting writes', async () => {
  const connector = await create({
    environment: 'mainnet',
    readOnly: true,
    apiSecret: undefined,
  });
  mockPosition.mockResolvedValue(position('-0.002'));
  await expect(connector.getPosition(symbol)).resolves.toMatchObject({
    symbol,
    qty: 0.002,
    direction: 'SHORT',
    price: 50000,
  });
  expect(mockPosition).toHaveBeenCalledWith({ user: address });
  await expect(connector.placeOrder(entry)).rejects.toThrow(
    'account is read-only',
  );
  expect(mockOrder).not.toHaveBeenCalled();
});

it('persists the admitted order ID before sending and reconciles a partial IOC by the same ID', async () => {
  const connector = await create();
  const sent = jest.fn();
  const response = jest.fn();
  const prepareEntrySubmission = jest.fn(async () => ({ sent, response }));
  const observeEntryOrder = jest.fn();
  mockOrder.mockResolvedValue(filled('0.001'));
  expect(
    await connector.placeOrder({
      ...entry,
      orderId: 'initial',
      beforeSubmit: async () => 'admitted',
      prepareEntrySubmission,
      observeEntryOrder,
    }),
  ).toBe(true);
  expect(prepareEntrySubmission).toHaveBeenCalledWith('admitted', 0.002);
  expect(sent.mock.invocationCallOrder[0]).toBeLessThan(
    mockOrder.mock.invocationCallOrder[0],
  );
  const [action] = mockOrder.mock.calls[0];
  const [wire] = action.orders;
  expect(wire).toMatchObject({
    a: 0,
    b: true,
    p: '50250',
    s: '0.002',
    r: false,
    t: { limit: { tif: 'Ioc' } },
  });
  expect(wire.c).toMatch(/^0x[a-f0-9]{32}$/);
  expect(action).not.toHaveProperty('builder');
  expect(observeEntryOrder).toHaveBeenCalledWith(
    expect.objectContaining({
      id: 'admitted',
      status: 'cancelled',
      filledQty: 0.001,
    }),
  );
  mockOrderStatus.mockResolvedValue({
    status: 'order',
    order: {
      status: 'canceled',
      statusTimestamp: now,
      order: {
        coin: 'BTC',
        oid: 10,
        cloid: wire.c,
        origSz: '0.002',
        sz: '0.001',
      },
    },
  });
  await expect(
    connector.getEntryOrderObservation?.({ symbol, orderId: 'admitted' }),
  ).resolves.toMatchObject({
    id: 'admitted',
    status: 'cancelled',
    filledQty: 0.001,
  });
  expect(mockOrderStatus).toHaveBeenCalledWith({ user: address, oid: wire.c });
  mockCancelByCloid.mockResolvedValue({
    response: { data: { statuses: ['success'] } },
  });
  await expect(
    connector.cancelEntryOrder?.({ symbol, orderId: 'admitted' }),
  ).resolves.toBe(true);
  expect(mockCancelByCloid).toHaveBeenCalledWith({
    cancels: [{ asset: 0, cloid: wire.c }],
  });
});

it('never retries or reports rejection after an unknown submission outcome', async () => {
  const connector = await create();
  const response = jest.fn();
  const onRejected = jest.fn();
  mockOrder.mockRejectedValue(new Error('socket timeout'));
  await expect(
    connector.placeOrder({
      ...entry,
      orderId: 'existing',
      onRejected,
      prepareEntrySubmission: async () => ({ sent: async () => {}, response }),
    }),
  ).rejects.toThrow('socket timeout');
  expect(response).toHaveBeenCalledWith({ status: 'unknown', receivedAt: now });
  expect(onRejected).not.toHaveBeenCalled();
  expect(mockOrder).toHaveBeenCalledTimes(1);
  mockOrderStatus.mockResolvedValue({ status: 'unknownOid' });
  await expect(
    connector.getEntryOrderObservation?.({ symbol, orderId: 'existing' }),
  ).resolves.toBeNull();
});

it('refuses writes signed by a wallet linked to another account', async () => {
  const connector = await create();
  mockUserRole.mockResolvedValue({
    role: 'agent',
    data: { user: `0x${'9'.repeat(40)}` },
  });
  await expect(connector.placeOrder(entry)).rejects.toThrow(
    'not authorized for this account',
  );
  expect(mockOrder).not.toHaveBeenCalled();
});

it('places a reduce-only stop for the actual position and verifies it on the exchange', async () => {
  const connector = await create();
  mockPosition.mockResolvedValue(position('0.001'));
  const exchangeProtection: unknown[] = [];
  mockOpenOrders.mockImplementation(async () => [...exchangeProtection]);
  mockOrder.mockImplementation(async ({ orders }) => {
    const [order] = orders;
    exchangeProtection.push({
      coin: 'BTC',
      oid: 22,
      side: 'A',
      orderType: 'Stop Market',
      isTrigger: true,
      triggerPx: order.t.trigger.triggerPx,
      limitPx: order.p,
      sz: order.s,
      reduceOnly: true,
      cloid: order.c,
    });
    return {
      status: 'ok',
      response: { type: 'order', data: { statuses: ['waitingForTrigger'] } },
    };
  });
  const protection = {
    symbol,
    direction: 'LONG' as const,
    stopLossPrice: 49123.8,
    takeProfits: [],
    qty: 0.002,
  };
  await expect(connector.setPositionProtection?.(protection)).resolves.toBe(
    true,
  );
  expect(mockOrder).toHaveBeenCalledWith({
    grouping: 'na',
    orders: [
      expect.objectContaining({
        s: '0.001',
        b: false,
        r: true,
        t: { trigger: { triggerPx: '49123', tpsl: 'sl', isMarket: true } },
      }),
    ],
  });
  await expect(
    connector.getEntryPositionObservation?.({ symbol }),
  ).resolves.toMatchObject({
    qty: 0.001,
    slPrice: 49123,
    priceTickSize: 1,
  });
  await expect(connector.setPositionProtection?.(protection)).resolves.toBe(
    true,
  );
  expect(mockOrder).toHaveBeenCalledTimes(1);
});

it('reports closure only after a fresh position snapshot shows the symbol is flat', async () => {
  const connector = await create();
  mockOrder.mockResolvedValue(filled('0.001'));
  mockPosition
    .mockResolvedValueOnce(position())
    .mockResolvedValueOnce(position('0.001'));
  await expect(connector.closePosition(entry)).rejects.toThrow(
    'position remains open',
  );
  expect(mockOrder).toHaveBeenCalledWith({
    grouping: 'na',
    orders: [expect.objectContaining({ s: '0.002', b: false, r: true })],
  });
  mockPosition
    .mockResolvedValueOnce(position('0.001'))
    .mockResolvedValueOnce(emptyPosition);
  await expect(connector.closePosition(entry)).resolves.toBe(true);
});

it.each([
  {
    environment: 'testnet',
    host: 'api.hyperliquid-testnet.xyz',
    takeProfitVisible: true,
  },
  {
    environment: 'mainnet',
    host: 'api.hyperliquid.xyz',
    takeProfitVisible: true,
  },
  {
    environment: 'mainnet',
    host: 'api.hyperliquid.xyz',
    takeProfitVisible: false,
  },
] as const)(
  'runs the $environment lifecycle when take-profit visibility is $takeProfitVisible',
  async ({ environment, host, takeProfitVisible }) => {
    const connector = await create({ environment });
    expect(mockTransport).toHaveBeenCalledWith({
      isTestnet: environment === 'testnet',
    });
    let accountPosition: ReturnType<typeof position> = emptyPosition;
    const protectionOrders: Array<{
      coin: string;
      oid: number;
      side: 'A' | 'B';
      orderType: 'Stop Market' | 'Take Profit Market';
      isTrigger: boolean;
      triggerPx: string;
      limitPx: string;
      sz: string;
      reduceOnly: boolean;
      cloid?: string;
    }> = [];
    mockPosition.mockImplementation(async () => accountPosition);
    mockOpenOrders.mockImplementation(async () =>
      protectionOrders.filter(
        ({ orderType }) =>
          takeProfitVisible || orderType !== 'Take Profit Market',
      ),
    );
    mockOrder.mockImplementation(async ({ orders }: OrderParameters) => {
      expect(orders).toHaveLength(1);
      const [order] = orders;
      if ('trigger' in order.t) {
        expect(accountPosition).toEqual(position());
        expect(order).toMatchObject({ s: '0.002', r: true, b: false });
        const { triggerPx, tpsl, isMarket } = order.t.trigger;
        expect(isMarket).toBe(true);
        protectionOrders.push({
          coin: 'BTC',
          oid: 22 + protectionOrders.length,
          side: order.b ? 'B' : 'A',
          orderType: tpsl === 'sl' ? 'Stop Market' : 'Take Profit Market',
          isTrigger: true,
          triggerPx: String(triggerPx),
          limitPx: String(order.p),
          sz: String(order.s),
          reduceOnly: order.r,
          cloid: order.c,
        });
        return {
          status: 'ok',
          response: {
            type: 'order',
            data: { statuses: ['waitingForTrigger'] },
          },
        };
      }

      expect(order.t).toEqual({ limit: { tif: 'Ioc' } });
      if (order.r) {
        expect(order).toMatchObject({ s: '0.002', b: false });
        expect(protectionOrders).toHaveLength(2);
        accountPosition = position('0');
      } else {
        expect(order).toMatchObject({ s: '0.002', b: true });
        expect(accountPosition).toEqual(emptyPosition);
        accountPosition = position();
      }
      return filled('0.002');
    });

    await expect(connector.getPosition(symbol)).resolves.toBeNull();
    await expect(connector.placeOrder(entry)).resolves.toBe(true);
    await expect(connector.getPosition(symbol)).resolves.toMatchObject({
      qty: 0.002,
      direction: 'LONG',
    });
    const protection = connector.setPositionProtection!({
      symbol,
      direction: 'LONG',
      stopLossPrice: 49123.8,
      takeProfits: [{ price: 51000.2, rate: 1 }],
    });

    if (!takeProfitVisible) {
      await expect(protection).rejects.toThrow(
        'protection is missing from open orders',
      );
      return;
    }

    await expect(protection).resolves.toBe(true);
    expect(await mockOpenOrders({ user: address })).toEqual([
      expect.objectContaining({ orderType: 'Stop Market', triggerPx: '49123' }),
      expect.objectContaining({
        orderType: 'Take Profit Market',
        triggerPx: '51001',
      }),
    ]);

    await expect(
      connector.closePosition({ ...entry, orderId: 'test-close' }),
    ).resolves.toBe(true);
    await expect(connector.getPosition(symbol)).resolves.toBeNull();
    await expect(connector.getPositions()).resolves.toEqual([]);
    expect(mockOrder).toHaveBeenCalledTimes(4);
    expect(new Set(publicInfo.mock.calls.map(([url]) => url))).toEqual(
      new Set([`https://${host}/info`]),
    );
  },
);
