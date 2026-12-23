import { ByBitConnectorCreator as createByBitConnector } from '..';
import { getClient } from '../client';
import { delay } from '@tradejs/core/async';
import { RestClientV5 } from 'bybit-api';
import type {
  Signal,
  ConnectorCreator,
  ConnectorRuntime,
} from '@tradejs/types';
import {
  getSymbolMeta,
  mapPositionData,
  normalizePrice,
  normalizeQty,
} from '../utils';

jest.mock('../client', () => ({
  getClient: jest.fn(),
}));

jest.mock('@tradejs/core/async', () => ({
  delay: jest.fn(async () => undefined),
}));

jest.mock('../utils', () => ({
  mapKlineToChartData: jest.fn((data) => data),
  normalizePrice: jest.fn((price) => ({
    priceNum: price,
    priceStr: `${price}`,
  })),
  normalizeQty: jest.fn((qty) => ({ qtyNum: qty, qtyStr: qty.toFixed(3) })),
  getSymbolMeta: jest.fn(),
  normalizeEntryQty:
    jest.requireActual<typeof import('../utils')>('../utils').normalizeEntryQty,
  mapPositionData: jest.fn(),
}));

const mockedGetClient = getClient as jest.MockedFunction<typeof getClient>;
const mockedGetSymbolMeta = getSymbolMeta as jest.MockedFunction<
  typeof getSymbolMeta
>;
const mockedDelay = delay as jest.MockedFunction<typeof delay>;
const mockedNormalizeQty = normalizeQty as jest.MockedFunction<
  typeof normalizeQty
>;
const mockedNormalizePrice = normalizePrice as jest.MockedFunction<
  typeof normalizePrice
>;
const mockedMapPositionData = mapPositionData as jest.MockedFunction<
  typeof mapPositionData
>;
const mockedGetDataEdges = jest.fn();
const mockedGetCandlesRange = jest.fn();
const mockedLoggerLog = jest.fn();

const runtime: ConnectorRuntime = {
  logger: {
    log: mockedLoggerLog,
    info: (...args) => mockedLoggerLog('info', ...args),
    warn: (...args) => mockedLoggerLog('warn', ...args),
    error: (...args) => mockedLoggerLog('error', ...args),
  },
  resolveTradingAccount: async () => null,
  createCachedKline: ({ request }) => request,
};

const ByBitConnectorCreator: ConnectorCreator = (config) =>
  createByBitConnector(config, runtime);

const createLeverageApi = (symbol = 'BTCUSDT', ...readings: string[]) => {
  let leverage = '10';
  return {
    getPositionInfo: jest.fn(async () => ({
      retCode: 0,
      result: {
        list: [
          {
            symbol,
            positionIdx: 0,
            size: '0',
            positionValue: '0',
            riskId: 1,
            leverage: readings.shift() ?? leverage,
          },
        ],
      },
    })),
    getRiskLimit: jest.fn(async () => ({
      retCode: 0,
      result: {
        list: [
          { id: 1, symbol, riskLimitValue: '1000000000', maxLeverage: '100' },
        ],
      },
    })),
    getActiveOrders: jest.fn(async () => ({
      retCode: 0,
      result: { list: [] },
    })),
    setLeverage: jest.fn(async ({ buyLeverage }: { buyLeverage: string }) => {
      leverage = buyLeverage;
      return { retCode: 0 };
    }),
  };
};

describe('ByBitConnectorCreator', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Math, 'random').mockReturnValue(0);
    jest.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => {
      throw new Error('Network requests are forbidden in connector unit tests');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('validates normalized quantity after leverage preparation and before HTTP submission', async () => {
    jest.spyOn(Math, 'random').mockRestore();
    const api = createLeverageApi();
    const submitOrder = jest.fn(async () => ({ retCode: 0 }));
    const client = Object.assign(
      Object.create(RestClientV5.prototype) as RestClientV5,
      api,
      { submitOrder },
    );
    mockedGetClient.mockResolvedValue(client);
    mockedGetSymbolMeta.mockResolvedValue({
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 1,
      minOrderQty: 1,
      pricePrecision: 1,
      qtyPrecision: 0,
      maxMarketOrderQty: 5000,
      maxLimitOrderQty: 10000,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: Math.floor(qty),
      qtyStr: String(Math.floor(qty)),
    }));
    const connector = await ByBitConnectorCreator({
      userName: 'final-validation',
    });
    const beforeSubmit = jest.fn(async ({ qty }: { qty: number }) => {
      expect(qty).toBe(2);
      expect(api.getPositionInfo).toHaveBeenCalled();
      expect(submitOrder).not.toHaveBeenCalled();
      await Promise.resolve();
      throw new Error('ENTRY_RR_BELOW_MIN_AT_SUBMISSION');
    });
    await expect(
      connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 100,
        qty: 2.9,
        direction: 'LONG',
        timestamp: 1,
        beforeSubmit,
      }),
    ).rejects.toThrow('ENTRY_RR_BELOW_MIN_AT_SUBMISSION');
    expect(beforeSubmit).toHaveBeenCalledTimes(1);
    expect(submitOrder).not.toHaveBeenCalled();
  });

  it('returns empty data for unsupported interval in kline', async () => {
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '2' as any,
      end: Date.now(),
    });

    expect(result).toEqual([]);
    expect(mockedGetDataEdges).not.toHaveBeenCalled();
  });

  it('falls back to exchange kline when timescale is unavailable', async () => {
    mockedGetDataEdges.mockRejectedValue(
      new Error('connect ECONNREFUSED 127.0.0.1:5432'),
    );
    const client = {
      getKline: jest.fn().mockResolvedValue({
        result: {
          list: [{ timestamp: 2 }, { timestamp: 1 }],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
      silent: true,
    });

    expect(client.getKline).toHaveBeenCalledTimes(1);
    expect(mockedGetClient).toHaveBeenCalledWith(
      { userName: 'alice' },
      'public',
      runtime,
    );
    expect(mockedGetCandlesRange).not.toHaveBeenCalled();
    expect(result).toEqual([{ timestamp: 1 }, { timestamp: 2 }]);
  });

  it('returns null from getPosition when client is missing', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    expect(await connector.getPosition('BTCUSDT')).toBeNull();
  });

  it('reloads the private client after trading account credentials change', async () => {
    const expiredClient = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 33004,
        retMsg: 'Your api key has expired.',
      }),
    };
    const rotatedClient = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [] },
      }),
    };
    let account = {
      id: 'bybit-default',
      label: 'Bybit',
      provider: 'bybit',
      enabled: true,
      universes: ['crypto' as const],
      apiKey: 'expired-key',
      apiSecret: 'expired-secret',
      environment: 'mainnet' as const,
    };
    const rotatingRuntime: ConnectorRuntime = {
      ...runtime,
      resolveTradingAccount: jest.fn(async () => account),
    };
    mockedGetClient.mockImplementation(async () =>
      account.apiKey === 'expired-key'
        ? (expiredClient as any)
        : (rotatedClient as any),
    );

    const connector = await createByBitConnector(
      { userName: 'alice', accountId: 'bybit-default' },
      rotatingRuntime,
    );

    await connector.getPositions();
    account = {
      ...account,
      apiKey: 'rotated-key',
      apiSecret: 'rotated-secret',
    };
    await connector.getPositions();
    await connector.getPositions();

    expect(mockedGetClient).toHaveBeenCalledTimes(2);
    expect(expiredClient.getPositionInfo).toHaveBeenCalledTimes(1);
    expect(rotatedClient.getPositionInfo).toHaveBeenCalledTimes(2);
  });

  it('loads a normalized public top-of-book ticker for runtime arrival telemetry', async () => {
    const client = {
      getTickers: jest.fn().mockResolvedValue({
        retCode: 0,
        time: 1_788_058_800_123,
        result: {
          list: [
            {
              symbol: 'TACUSDT',
              bid1Price: '0.002300',
              bid1Size: '3654.1',
              ask1Price: '0.002304',
              ask1Size: '4200.5',
            },
          ],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    await expect(connector.getTopOfBookTicker?.(' tacusdt ')).resolves.toEqual({
      symbol: 'TACUSDT',
      bidPrice: 0.0023,
      bidQty: 3654.1,
      askPrice: 0.002304,
      askQty: 4200.5,
      timestamp: 1_788_058_800_123,
    });
    expect(client.getTickers).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'TACUSDT',
    });
    expect(mockedGetClient).toHaveBeenCalledWith(
      { userName: 'alice' },
      'public',
      runtime,
    );
  });

  it('maps first active position from exchange response', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ raw: true }] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      { symbol: 'BTCUSDT', price: 100, qty: 1, direction: 'LONG' } as any,
    ]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const position = await connector.getPosition('BTCUSDT');

    expect(client.getPositionInfo).toHaveBeenCalledWith(
      expect.objectContaining({ symbol: 'BTCUSDT' }),
    );
    expect(mockedGetClient).toHaveBeenCalledWith(
      { userName: 'alice' },
      'private',
      runtime,
    );
    expect(position).toEqual(
      expect.objectContaining({ symbol: 'BTCUSDT', direction: 'LONG' }),
    );
  });

  it('deduplicates concurrent getPosition requests for the same symbol', async () => {
    type PositionInfoResult = {
      retCode: number;
      result: { list: Array<{ raw: boolean }> };
    };

    let resolvePositionInfo: (value: PositionInfoResult) => void = () => {
      throw new Error(
        'Expected getPositionInfo promise resolver to be captured',
      );
    };
    const client = {
      getPositionInfo: jest.fn(
        () =>
          new Promise<PositionInfoResult>((resolve) => {
            resolvePositionInfo = resolve;
          }),
      ),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      { symbol: 'BTCUSDT', price: 100, qty: 1, direction: 'LONG' } as any,
    ]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const firstPromise = connector.getPosition('BTCUSDT');
    const secondPromise = connector.getPosition('BTCUSDT');
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(client.getPositionInfo).toHaveBeenCalledTimes(1);

    resolvePositionInfo({
      retCode: 0,
      result: { list: [{ raw: true }] },
    });

    await expect(firstPromise).resolves.toEqual(
      expect.objectContaining({ symbol: 'BTCUSDT', direction: 'LONG' }),
    );
    await expect(secondPromise).resolves.toEqual(
      expect.objectContaining({ symbol: 'BTCUSDT', direction: 'LONG' }),
    );
  });

  it('returns null from getPosition when exchange request throws', async () => {
    const client = {
      getPositionInfo: jest.fn().mockRejectedValue(new Error('socket hang up')),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const position = await connector.getPosition('BTCUSDT');

    expect(position).toBeNull();
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'error',
      'getPositionSnapshot failed: %s %s',
      'BTCUSDT',
      expect.any(Error),
    );
  });

  it('cancels only the exact client order identifier', async () => {
    const cancelOrder = jest.fn(async () => ({ retCode: 0 }));
    mockedGetClient.mockResolvedValue({
      cancelOrder,
    } as unknown as RestClientV5);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    expect(
      await connector.cancelEntryOrder!({
        symbol: 'BTCUSDT',
        orderId: 'client-id',
      }),
    ).toBe(true);
    expect(cancelOrder).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'BTCUSDT',
      orderLinkId: 'client-id',
    });
  });

  it('reads entry positions without reusing a cached flat snapshot', async () => {
    const getPositionInfo = jest.fn().mockResolvedValue({
      retCode: 0,
      result: { list: [{ symbol: 'BTCUSDT', positionIdx: 0, size: '0' }] },
    });
    mockedGetClient.mockResolvedValue({
      getPositionInfo,
    } as unknown as RestClientV5);
    mockedMapPositionData.mockReturnValue([]);
    mockedGetSymbolMeta.mockResolvedValue({
      tickSize: 0.1,
      qtyStep: 0.1,
      minOrderQty: 0.1,
      pricePrecision: 1,
      qtyPrecision: 1,
    });
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    expect(await connector.getPosition('BTCUSDT')).toBeNull();
    getPositionInfo.mockResolvedValue({
      retCode: 0,
      result: {
        list: [
          {
            symbol: 'BTCUSDT',
            positionIdx: 0,
            size: '1',
            side: 'Buy',
            avgPrice: '101',
            stopLoss: '90',
          },
        ],
      },
    });
    expect(
      await connector.getEntryPositionObservation!({ symbol: 'BTCUSDT' }),
    ).toEqual({
      symbol: 'BTCUSDT',
      qty: 1,
      price: 101,
      direction: 'LONG',
      slPrice: 90,
      priceTickSize: 0.1,
    });
    getPositionInfo.mockResolvedValue({ retCode: 10001, result: { list: [] } });
    await expect(
      connector.getEntryPositionObservation!({ symbol: 'BTCUSDT' }),
    ).rejects.toThrow('unavailable');
  });

  it('reads a filled short and its protection when Bybit returns a zero-size row on the next page', async () => {
    const symbol = 'ORDERUSDT';
    const getPositionInfo = jest
      .fn()
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          nextPageCursor: 'next',
          list: [
            {
              symbol,
              positionIdx: 0,
              size: '1250',
              avgPrice: '0.02724',
              side: 'Sell',
              stopLoss: '0.02807',
              takeProfit: '0.02646',
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [{ symbol, positionIdx: 0, size: '0' }],
          nextPageCursor: '',
        },
      });
    mockedGetClient.mockResolvedValue({
      getPositionInfo,
    } as unknown as RestClientV5);
    mockedGetSymbolMeta.mockResolvedValue({
      tickSize: 0.00001,
      qtyStep: 1,
      minOrderQty: 1,
      pricePrecision: 5,
      qtyPrecision: 0,
    });
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    await expect(
      connector.getEntryPositionObservation!({ symbol }),
    ).resolves.toEqual({
      symbol,
      qty: 1250,
      price: 0.02724,
      direction: 'SHORT',
      slPrice: 0.02807,
      tpPrice: 0.02646,
      priceTickSize: 0.00001,
    });
    expect(getPositionInfo).toHaveBeenCalledTimes(2);
    expect(getPositionInfo).toHaveBeenLastCalledWith({
      category: 'linear',
      symbol,
      cursor: 'next',
    });
  });

  it.each(['second active row', 'repeated cursor', 'failed page'] as const)(
    'rejects a paginated position observation with %s',
    async (failure) => {
      const symbol = 'ORDERUSDT';
      const row = {
        symbol,
        positionIdx: 0,
        size: '1',
        avgPrice: '0.02724',
        side: 'Sell',
      };
      const getPositionInfo = jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 0,
          result: { list: [row], nextPageCursor: 'next' },
        })
        .mockResolvedValueOnce({
          retCode: failure === 'failed page' ? 10016 : 0,
          result: {
            list: failure === 'second active row' ? [row] : [],
            nextPageCursor: failure === 'repeated cursor' ? 'next' : '',
          },
        });
      mockedGetClient.mockResolvedValue({
        getPositionInfo,
      } as unknown as RestClientV5);
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      await expect(
        connector.getEntryPositionObservation!({ symbol }),
      ).rejects.toThrow();
      expect(getPositionInfo).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    [],
    [{ symbol: 'BTCUSDT', positionIdx: 0, size: 'NaN' }],
    [{ symbol: 'BTCUSDT', positionIdx: 0, size: '' }],
    [{ symbol: 'BTCUSDT', positionIdx: 1, size: '0' }],
    [{ symbol: 'OTHER', positionIdx: 0, size: '0' }],
  ])(
    'rejects ambiguous or malformed entry position evidence %j',
    async (...rows) => {
      const getPositionInfo = jest.fn(async () => ({
        retCode: 0,
        result: { list: rows },
      }));
      mockedGetClient.mockResolvedValue({
        getPositionInfo,
      } as unknown as RestClientV5);
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      await expect(
        connector.getEntryPositionObservation!({ symbol: 'BTCUSDT' }),
      ).rejects.toThrow();
    },
  );

  it('requests supported zero-quantity reduce-only whole-position compensation', async () => {
    const submitOrder = jest.fn(async () => ({ retCode: 0 }));
    mockedGetClient.mockResolvedValue({
      submitOrder,
    } as unknown as RestClientV5);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    await connector.closePosition({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      price: 101,
      timestamp: 1000,
    });
    expect(submitOrder).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'BTCUSDT',
      side: 'Sell',
      orderType: 'Market',
      qty: '0',
      reduceOnly: true,
      closeOnTrigger: true,
    });
  });

  it.each([
    ['Filled', '1', 1, 'filled'],
    ['PartiallyFilled', '.5', 1, 'partial'],
    ['PartiallyFilledCanceled', '.5', 25, 'cancelled'],
    ['Cancelled', '0', 1, 'cancelled'],
    ['Rejected', '0', 1, 'rejected'],
    ['Deactivated', '0', 1, 'cancelled'],
    ['Cancelled', '0', 25, null],
  ] as const)(
    'observes %s with cumulative fill %s after %i hours as %s',
    async (orderStatus, cumExecQty, ageHours, status) => {
      const symbol = 'BTCUSDT';
      const orderLinkId = 'entry';
      const order = {
        symbol,
        orderLinkId,
        orderStatus,
        cumExecQty,
        orderId: 'exchange-order',
        updatedTime: '1796400000123',
      };
      const requiresFilter = ['Cancelled', 'Rejected', 'Deactivated'].includes(
        orderStatus,
      );
      const client = {
        getActiveOrders: jest.fn(async () => ({
          retCode: 0,
          result: { list: [] },
        })),
        getHistoricOrders: jest.fn(
          async ({ orderStatus: filter }: { orderStatus?: string }) => {
            const visible = requiresFilter
              ? ageHours <= 24 && filter?.split(',').includes(orderStatus)
              : !filter;
            return { retCode: 0, result: { list: visible ? [order] : [] } };
          },
        ),
      };
      mockedGetClient.mockResolvedValue(client as unknown as RestClientV5);
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const observation = await connector.getEntryOrderObservation!({
        symbol,
        orderId: orderLinkId,
      });
      expect(observation).toEqual(
        status === null
          ? null
          : {
              id: orderLinkId,
              status,
              filledQty: Number(cumExecQty),
              positionId: orderLinkId,
              exchangeOrderId: 'exchange-order',
              exchangeTime: 1796400000123,
              receivedAt: expect.any(Number),
            },
      );
      const query = { category: 'linear', symbol, orderLinkId };
      expect(client.getActiveOrders).toHaveBeenCalledWith(query);
      expect(client.getHistoricOrders.mock.calls).toEqual(
        requiresFilter
          ? [
              [query],
              [{ ...query, orderStatus: 'Cancelled,Rejected,Deactivated' }],
            ]
          : [[query]],
      );
    },
  );
  it('reads the exact entry trades across pages, preserving exchange time and missing time', async () => {
    const row = {
      symbol: 'BTCUSDT',
      orderLinkId: 'entry-client',
      orderId: 'entry-exchange',
      execType: 'Trade',
      execPrice: '101.5',
      execQty: '0.5',
    };
    const late = { ...row, execId: 'late', execTime: '1796400000250' };
    const getExecutionList = jest
      .fn()
      .mockResolvedValueOnce({
        retCode: 0,
        result: { list: [late], nextPageCursor: 'page-2' },
      })
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [
            late,
            { ...row, execId: 'no-clock', execTime: '' },
            {
              ...row,
              orderLinkId: 'unrelated',
              execId: 'unexpected',
              execTime: '1796400000100',
            },
          ],
        },
      });
    mockedGetClient.mockResolvedValue({
      getExecutionList,
    } as unknown as RestClientV5);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const window = { startTime: 1796400000000, endTime: 1796400001000 };
    const result = await connector.getEntryExecutionFills!({
      symbol: 'BTCUSDT',
      clientOrderId: 'entry-client',
      ...window,
    });
    expect(result).toEqual({
      complete: true,
      fills: [
        {
          executionId: 'late',
          exchangeOrderId: 'entry-exchange',
          exchangeTime: 1796400000250,
          receivedAt: expect.any(Number),
          qty: 0.5,
          price: 101.5,
        },
        {
          executionId: 'no-clock',
          exchangeOrderId: 'entry-exchange',
          exchangeTime: null,
          receivedAt: expect.any(Number),
          qty: 0.5,
          price: 101.5,
        },
      ],
    });
    expect(getExecutionList).toHaveBeenLastCalledWith(
      expect.objectContaining({
        orderLinkId: 'entry-client',
        execType: 'Trade',
        cursor: 'page-2',
        ...window,
      }),
    );
  });

  it('reads all position pages and rejects a failed continuation instead of returning a partial basket', async () => {
    const row = (symbol: string) => ({
      symbol,
      size: '1',
      avgPrice: '100',
      markPrice: '120',
      unrealisedPnl: '20',
      side: 'Buy',
    });
    const client = {
      getPositionInfo: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 0,
          result: { list: [row('BTCUSDT')], nextPageCursor: 'next' },
        })
        .mockResolvedValueOnce({
          retCode: 0,
          result: { list: [row('ETHUSDT')], nextPageCursor: '' },
        }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    expect(
      (await connector.getOpenPositionPnl?.())?.map((p) => p.symbol),
    ).toEqual(['BTCUSDT', 'ETHUSDT']);
    expect(client.getPositionInfo).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'next', limit: 200 }),
    );
    client.getPositionInfo
      .mockResolvedValueOnce({
        retCode: 0,
        result: { list: [row('BTCUSDT')], nextPageCursor: 'next' },
      })
      .mockResolvedValueOnce({ retCode: 10006, retMsg: 'rate limited' });
    await expect(connector.getOpenPositionPnl?.()).rejects.toThrow('10006');
  });

  it('maps open position pnl snapshots from exchange response', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              size: '1.5',
              avgPrice: '100',
              markPrice: '120',
              unrealisedPnl: '30',
              takeProfit: '130',
              stopLoss: '95',
              side: 'Buy',
            },
            {
              symbol: 'ETHUSDT',
              size: '0',
              avgPrice: '200',
              markPrice: '210',
              unrealisedPnl: '10',
              side: 'Sell',
            },
          ],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const snapshots = await connector.getOpenPositionPnl?.();

    expect(client.getPositionInfo).toHaveBeenCalledWith(
      expect.objectContaining({
        category: expect.any(String),
        settleCoin: 'USDT',
      }),
    );
    expect(snapshots).toEqual([
      {
        symbol: 'BTCUSDT',
        qty: 1.5,
        price: 100,
        currentPrice: 120,
        unrealizedPnl: 30,
        observedAt: expect.any(Number),
        direction: 'LONG',
        takeProfitPrice: 130,
        stopLossPrice: 95,
      },
    ]);
  });

  it('rejects open position pnl when Bybit returns an error', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 10001,
        retMsg: 'request failed',
        result: { list: [] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    let caughtError: unknown;

    try {
      await connector.getOpenPositionPnl?.();
    } catch (error) {
      caughtError = error;
    }

    expect((caughtError as Error)?.message).toBe(
      'Bybit positions request failed: 10001 request failed',
    );
  });

  it('paginates entry executions and attaches funding fees', async () => {
    const client = {
      getExecutionList: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            nextPageCursor: 'page-2',
            list: [
              {
                symbol: 'BTCUSDT',
                execQty: '1',
                execPrice: '100',
                execTime: '1700000000000',
                side: 'Buy',
                orderId: 'bybit-order-1',
                orderLinkId: 'tjs-order-1',
                execFee: '0.01',
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'ETHUSDT',
                execQty: '2',
                execPrice: '50',
                execTime: '1700000000100',
                side: 'Sell',
                orderId: 'bybit-order-2',
                orderLinkId: 'tjs-order-2',
                execFee: '0.02',
              },
            ],
          },
        }),
      getTransactionLog: jest.fn().mockResolvedValue({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              transactionTime: '1700000000500',
              funding: '-0.03',
            },
            {
              symbol: 'ETHUSDT',
              transactionTime: '1700000000600',
              funding: '0.01',
            },
          ],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const rows = await connector.getEntryExecutions?.({
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_100_000,
    });

    expect(client.getExecutionList).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: 'page-2',
      }),
    );
    expect(rows).toEqual([
      {
        symbol: 'BTCUSDT',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000,
        direction: 'LONG',
        orderId: 'bybit-order-1',
        orderLinkId: 'tjs-order-1',
        openFee: 0.01,
        fundingFee: -0.03,
        totalFee: -0.02,
      },
      {
        symbol: 'ETHUSDT',
        qty: 2,
        entryPrice: 50,
        entryTimestamp: 1_700_000_000_100,
        direction: 'SHORT',
        orderId: 'bybit-order-2',
        orderLinkId: 'tjs-order-2',
        openFee: 0.02,
        fundingFee: 0.01,
        totalFee: 0.03,
      },
    ]);
  });

  it('maps closed pnl snapshots from exchange response', async () => {
    const client = {
      getClosedPnL: jest.fn().mockResolvedValue({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              qty: '1',
              avgEntryPrice: '100',
              avgExitPrice: '112',
              closedPnl: '12',
              openFee: '0.1',
              closeFee: '0.2',
              createdTime: '1700000000000',
              updatedTime: '1700000001000',
              orderId: 'bybit-order-1',
              orderLinkId: 'tjs-order-1',
            },
          ],
        },
      }),
      getTransactionLog: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            nextPageCursor: 'page-2',
            list: [
              {
                symbol: 'BTCUSDT',
                transactionTime: '1700000000500',
                funding: '-0.03',
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'BTCUSDT',
                transactionTime: '1700000000750',
                funding: '-0.02',
              },
            ],
          },
        }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const rows = await connector.getClosedPnl?.({
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_100_000,
    });

    expect(client.getClosedPnL).toHaveBeenCalledWith(
      expect.objectContaining({
        category: expect.any(String),
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_100_000,
      }),
    );
    expect(client.getTransactionLog).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: 'page-2',
      }),
    );
    expect(rows).toEqual([
      {
        symbol: 'BTCUSDT',
        qty: 1,
        entryPrice: 100,
        exitPrice: 112,
        closedPnl: 12,
        closedAt: 1_700_000_001_000,
        direction: 'LONG',
        entryTimestamp: 1_700_000_000_000,
        orderId: 'bybit-order-1',
        orderLinkId: 'tjs-order-1',
        openFee: 0.1,
        closeFee: 0.2,
        fundingFee: -0.05,
        totalFee: 0.25,
      },
    ]);
  });

  it('does not request funding rows when closed pnl response is empty', async () => {
    const client = {
      getClosedPnL: jest.fn().mockResolvedValue({
        retCode: 0,
        result: {
          list: [],
        },
      }),
      getTransactionLog: jest.fn(),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const rows = await connector.getClosedPnl?.({
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_100_000,
    });

    expect(rows).toEqual([]);
    expect(client.getTransactionLog).not.toHaveBeenCalled();
  });

  it('paginates closed pnl rows', async () => {
    const client = {
      getClosedPnL: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            nextPageCursor: 'page-2',
            list: [
              {
                symbol: 'BTCUSDT',
                qty: '1',
                avgEntryPrice: '100',
                avgExitPrice: '110',
                closedPnl: '10',
                createdTime: '1700000000000',
                updatedTime: '1700000001000',
                orderId: 'bybit-order-1',
                orderLinkId: 'tjs-order-1',
              },
            ],
          },
        })
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [
              {
                symbol: 'ETHUSDT',
                qty: '2',
                avgEntryPrice: '50',
                avgExitPrice: '45',
                closedPnl: '10',
                createdTime: '1700000002000',
                updatedTime: '1700000003000',
                orderId: 'bybit-order-2',
                orderLinkId: 'tjs-order-2',
              },
            ],
          },
        }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const rows = await connector.getClosedPnl?.({
      startTime: 1_700_000_000_000,
      endTime: 1_700_000_100_000,
    });

    expect(client.getClosedPnL).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: 'page-2',
      }),
    );
    expect(rows).toEqual([
      expect.objectContaining({
        symbol: 'BTCUSDT',
        orderLinkId: 'tjs-order-1',
      }),
      expect.objectContaining({
        symbol: 'ETHUSDT',
        orderLinkId: 'tjs-order-2',
      }),
    ]);
  });

  it('rejects an order below minOrderQty without silently increasing risk', async () => {
    const client = {
      ...createLeverageApi(),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.01,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const signal = {} as any;
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 100,
      qty: 0.005,
      direction: 'LONG',
      timestamp: Date.now(),
      signal,
    } as any);

    expect(ok).toBe(false);
    expect(client.setLeverage).not.toHaveBeenCalled();
    expect(client.submitOrder).not.toHaveBeenCalled();
    expect(signal.orderQty).toBe(0.005);
    expect(signal.orderValue).toBe(0.5);
    expect(signal.orderFailureReason).toBe('QTY_BELOW_MIN_ORDER');
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'warn',
      'placeOrder: rejected qty below minOrderQty: %s',
      expect.stringContaining('"minOrderQty": 0.01'),
    );
  });

  it.each([false, true])(
    'reduces oversized entries to the permitted quantity (limit=%s)',
    async (isLimit) => {
      const client = Object.assign(
        new RestClientV5({ syncTimeBeforePrivateRequests: false }),
        createLeverageApi(),
        { submitOrder: jest.fn(async () => ({ retCode: 0 })) },
      );
      mockedGetClient.mockResolvedValue(client);
      const meta = {
        minLeverage: 1,
        maxLeverage: 100,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 1,
        minOrderQty: 1,
        pricePrecision: 1,
        qtyPrecision: 0,
        maxMarketOrderQty: 5000,
        maxLimitOrderQty: 10000,
      };
      mockedGetSymbolMeta.mockResolvedValue(meta);
      mockedNormalizeQty.mockImplementation((qty) => ({
        qtyNum: Math.floor(qty),
        qtyStr: String(Math.floor(qty)),
      }));
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const signal = {} as Signal;
      const result = await connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 1,
        qty: 48265,
        isLimit,
        direction: 'LONG',
        timestamp: 1,
        signal,
      });
      const expected = isLimit ? 10000 : 5000;
      expect(result).toBe(true);
      expect(client.submitOrder).toHaveBeenCalledWith(
        expect.objectContaining({ qty: String(expected) }),
      );
      expect(signal.orderQty).toBe(expected);
      expect(signal.orderValue).toBe(expected);
      expect(client.submitOrder).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [5000, 0, true, 2],
    [10000, 0, false, 1],
    [5000, 10001, false, 2],
  ])(
    'refreshes a rejected order limit once (new max=%s, next code=%s)',
    async (maximum, nextCode, expectedSuccess, submissions) => {
      const rejection = {
        retCode: 10001,
        retMsg:
          'The number of contracts exceeds maximum limit allowed: too large, order_qty:4826500000000 > max_qty:500000000000',
      };
      const submitOrder = jest
        .fn()
        .mockResolvedValueOnce(rejection)
        .mockResolvedValue({
          retCode: nextCode,
          retMsg: nextCode ? rejection.retMsg : 'OK',
        });
      const client = Object.assign(
        new RestClientV5({ syncTimeBeforePrivateRequests: false }),
        createLeverageApi(),
        { submitOrder },
      );
      mockedGetClient.mockResolvedValue(client);
      let current = {
        minLeverage: 1,
        maxLeverage: 100,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 1,
        minOrderQty: 1,
        pricePrecision: 1,
        qtyPrecision: 0,
        maxMarketOrderQty: 10000,
        maxLimitOrderQty: 20000,
      };
      mockedGetSymbolMeta.mockImplementation(
        async (_client, _symbol, refresh) => {
          if (refresh) current = { ...current, maxMarketOrderQty: maximum };
          return current;
        },
      );
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const signal = {} as Signal;
      const beforeSubmit = jest
        .fn()
        .mockResolvedValueOnce('quantity-retry')
        .mockResolvedValue('quantity-retry-r1');
      const onRejected = jest.fn(async () => {});
      const sent = jest.fn(async () => {});
      const response = jest.fn(async () => {});
      const prepareEntrySubmission = jest.fn(async () => ({ sent, response }));
      const success = await connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 1,
        qty: 48265,
        direction: 'LONG',
        timestamp: 1,
        signal,
        beforeSubmit,
        onRejected,
        prepareEntrySubmission,
        orderId: 'quantity-retry',
      });
      expect(onRejected).toHaveBeenNthCalledWith(1, true);
      expect(prepareEntrySubmission).toHaveBeenCalledTimes(submissions);
      expect(prepareEntrySubmission).toHaveBeenNthCalledWith(
        1,
        'quantity-retry',
        10000,
      );
      expect(prepareEntrySubmission.mock.invocationCallOrder[0]).toBeLessThan(
        submitOrder.mock.invocationCallOrder[0],
      );
      expect(sent).toHaveBeenCalledTimes(submissions);
      expect(response).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          status: 'rejected',
          code: 10001,
          receivedAt: expect.any(Number),
        }),
      );
      if (submissions === 2) {
        expect(prepareEntrySubmission).toHaveBeenNthCalledWith(
          2,
          'quantity-retry-r1',
          5000,
        );
        expect(response).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            status: expectedSuccess ? 'accepted' : 'rejected',
          }),
        );
      }
      expect(success).toBe(expectedSuccess);
      expect(submitOrder).toHaveBeenCalledTimes(submissions);
      expect(submitOrder).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          qty: '10000',
          orderLinkId: 'quantity-retry',
        }),
      );
      if (submissions === 2)
        expect(submitOrder).toHaveBeenNthCalledWith(
          2,
          expect.objectContaining({
            qty: '5000',
            orderLinkId: 'quantity-retry-r1',
          }),
        );
      expect(mockedGetSymbolMeta).toHaveBeenCalledWith(client, 'BTCUSDT', true);
      if (expectedSuccess) expect(signal.orderQty).toBe(5000);
      else expect(signal.orderFailureReason).toBe(rejection.retMsg);
    },
  );

  it('does not retry an order submission with an unknown network outcome', async () => {
    const timeout = new Error('timeout');
    const submitOrder = jest.fn().mockRejectedValue(timeout);
    const client = Object.assign(
      new RestClientV5({ syncTimeBeforePrivateRequests: false }),
      createLeverageApi(),
      { submitOrder },
    );
    mockedGetClient.mockResolvedValue(client);
    mockedGetSymbolMeta.mockResolvedValue({
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 1,
      minOrderQty: 1,
      pricePrecision: 1,
      qtyPrecision: 0,
      maxMarketOrderQty: 5000,
      maxLimitOrderQty: 10000,
    });
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    await expect(
      connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 1,
        qty: 48265,
        direction: 'LONG',
        timestamp: 1,
      }),
    ).rejects.toBe(timeout);
    expect(submitOrder).toHaveBeenCalledTimes(1);
  });

  it('clamps requested leverage to the instrument maximum', async () => {
    const client = {
      ...createLeverageApi('AAPLUSDT'),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 5,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    await connector.placeOrder({
      symbol: 'AAPLUSDT',
      price: 100,
      qty: 1,
      direction: 'LONG',
      timestamp: Date.now(),
      leverage: 20,
    } as any);

    expect(client.setLeverage).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'AAPLUSDT',
      buyLeverage: '5',
      sellLeverage: '5',
    });
  });

  it.each([
    { retCode: 0, staleReads: 1 },
    { retCode: 110043, staleReads: 2 },
  ])(
    'waits for the capped leverage before submitting once (response $retCode)',
    async ({ retCode, staleReads }) => {
      const api = createLeverageApi(
        'BTCUSDT',
        '10',
        ...Array(staleReads).fill('10'),
        '12.50',
      );
      api.setLeverage.mockResolvedValueOnce({ retCode });
      const submitOrder = jest.fn(async () => ({ retCode: 0 }));
      mockedGetClient.mockResolvedValue(
        Object.assign(new RestClientV5(), api, { submitOrder }),
      );
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        minLeverage: 1,
        maxLeverage: 12.5,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 0.001,
        minOrderQty: 0.001,
        pricePrecision: 1,
        qtyPrecision: 3,
      });
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const signal = {} as Signal;
      const beforeSubmit = jest.fn(async () => {
        expect(api.getPositionInfo).toHaveBeenCalledTimes(2 + staleReads);
        expect(signal.orderLeverage).toMatchObject({
          requested: 20,
          effective: 12.5,
          reductionReason: 'instrument_limit',
        });
      });
      await expect(
        connector.placeOrder({
          symbol: 'BTCUSDT',
          price: 100,
          qty: 1,
          direction: 'LONG',
          leverage: 20,
          timestamp: 1,
          signal,
          beforeSubmit,
        }),
      ).resolves.toBe(true);
      expect(mockedDelay).toHaveBeenCalledTimes(staleReads);
      expect(api.setLeverage).toHaveBeenCalledTimes(1);
      expect(beforeSubmit).toHaveBeenCalledTimes(1);
      expect(submitOrder).toHaveBeenCalledTimes(1);
      expect(signal.orderLeverageCheck).toEqual({
        requested: 20,
        target: 12.5,
        setRetCode: retCode,
        before: [10],
        readings: [
          ...Array(staleReads).fill({ pageSizes: [1], leverage: [10] }),
          { pageSizes: [1], leverage: [12.5] },
        ],
      });
    },
  );

  it.each([
    { setting: '20', admitted: true },
    { setting: '10', admitted: false },
  ])(
    'checks the KATUSDT split pages against the symbol setting ($setting) before submission',
    async ({ setting, admitted }) => {
      const symbol = 'KATUSDT';
      const api = createLeverageApi(symbol);
      const page = (leverage: string, nextPageCursor = '') => ({
        retCode: 0,
        result: {
          list: [{ symbol, positionIdx: 0, size: '0', leverage }],
          nextPageCursor,
        },
      });
      const getPositionInfo = jest
        .fn(async ({ cursor }: { cursor?: string }) =>
          cursor ? page('10') : page('20', 'next'),
        )
        .mockResolvedValueOnce(page('10'));
      const getFuturesLeverage = jest.fn(async () => ({
        retCode: 0,
        result: {
          category: 'linear',
          list: [{ symbol, positionIdx: 0, leverage: setting }],
        },
      }));
      const submitOrder = jest.fn(async () => ({ retCode: 0 }));
      mockedGetClient.mockResolvedValue(
        Object.assign(new RestClientV5(), api, {
          getPositionInfo,
          getFuturesLeverage,
          submitOrder,
        }),
      );
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        minLeverage: 1,
        maxLeverage: 20,
        leverageStep: 0.01,
        tickSize: 0.000001,
        qtyStep: 1,
        minOrderQty: 1,
        pricePrecision: 6,
        qtyPrecision: 0,
      });
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const signal = {} as Signal;
      const beforeSubmit = jest.fn(async () => {
        expect(signal.orderLeverage).toMatchObject({ effective: 20 });
      });
      await expect(
        connector.placeOrder({
          symbol,
          price: 0.002379,
          qty: 10740,
          direction: 'SHORT',
          leverage: 20,
          timestamp: 1,
          signal,
          beforeSubmit,
        }),
      ).resolves.toBe(admitted);
      expect(api.setLeverage).toHaveBeenCalledTimes(1);
      expect(getFuturesLeverage).toHaveBeenCalledTimes(1);
      expect(getFuturesLeverage).toHaveBeenCalledWith({
        category: 'linear',
        symbol,
      });
      expect(signal.orderLeverageCheck).toMatchObject({
        before: [10],
        readings: Array(3).fill({ pageSizes: [1, 1], leverage: [20, 10] }),
        positionsFlat: true,
        futuresLeverage: { retCode: 0, leverage: Number(setting) },
      });
      expect(beforeSubmit).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(submitOrder).toHaveBeenCalledTimes(admitted ? 1 : 0);
      if (!admitted) {
        expect(signal.orderLeverage).toBeUndefined();
        expect(signal.orderFailureReason).toBe('BYBIT_LEVERAGE_NOT_CONFIRMED');
      }
    },
  );

  it.each([0, 110043, 110036, 110086])(
    'only submits an entry with confirmed leverage (response %s)',
    async (code) => {
      const api = createLeverageApi();
      if (code !== 0) api.setLeverage.mockResolvedValue({ retCode: code });
      const client = Object.assign(
        new RestClientV5({ syncTimeBeforePrivateRequests: false }),
        api,
        { submitOrder: jest.fn(async () => ({ retCode: 0 })) },
      );
      mockedGetClient.mockResolvedValue(client);
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        maxLimitOrderQty: 1000000,
        minLeverage: 1,
        maxLeverage: 100,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 0.001,
        minOrderQty: 0.001,
        pricePrecision: 1,
        qtyPrecision: 3,
      });
      const connector = await ByBitConnectorCreator({
        userName: 'alice',
        accountId: 'copy-account',
      });
      const signal = {} as Signal;
      const success = await connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 100,
        qty: 1,
        direction: 'LONG',
        leverage: 20,
        timestamp: 1,
        signal,
      });
      expect(success).toBe(code === 0);
      if (code === 110043) {
        expect(client.setLeverage).toHaveBeenCalledTimes(1);
        expect(mockedDelay.mock.calls).toEqual([[150], [350]]);
        expect(signal.orderFailureReason).toBe('BYBIT_LEVERAGE_NOT_CONFIRMED');
        expect(signal.orderLeverageCheck).toEqual({
          requested: 20,
          target: 20,
          setRetCode: 110043,
          before: [10],
          readings: Array(3).fill({ pageSizes: [1], leverage: [10] }),
        });
      } else {
        expect(mockedDelay).not.toHaveBeenCalled();
        expect(signal.orderLeverageCheck).toBeUndefined();
      }
      if (code === 0) {
        expect(client.submitOrder).toHaveBeenCalledWith(
          expect.objectContaining({ qty: '1.000' }),
        );
        expect(signal.orderLeverage).toMatchObject({
          requested: 20,
          effective: 20,
        });
        expect(signal.orderQty).toBe(1);
        expect(signal.orderValue).toBe(100);
      } else {
        expect(client.submitOrder).not.toHaveBeenCalled();
        expect(signal.orderFailureReason).toMatch(/^BYBIT_/);
        expect(signal.orderLeverage).toBeUndefined();
      }
    },
  );

  it.each(['before setting leverage', 'when confirming leverage'] as const)(
    'blocks an entry if Bybit returns no positions %s',
    async (stage) => {
      const symbol = 'FIDAUSDT';
      const api = createLeverageApi(symbol);
      const empty = { retCode: 0, result: { list: [] } };
      if (stage === 'before setting leverage') {
        api.getPositionInfo.mockResolvedValue(empty);
      } else {
        api.setLeverage.mockImplementationOnce(async () => {
          api.getPositionInfo.mockResolvedValue(empty);
          return { retCode: 0 };
        });
      }
      const submitOrder = jest.fn();
      mockedGetClient.mockResolvedValue(
        Object.assign(new RestClientV5(), api, { submitOrder }),
      );
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        minOrderQty: 1,
        qtyStep: 1,
        qtyPrecision: 0,
        tickSize: 0.00001,
        pricePrecision: 5,
        minLeverage: 1,
        maxLeverage: 20,
        leverageStep: 0.01,
      });
      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const signal = {} as Signal;
      const accepted = await connector.placeOrder({
        symbol,
        price: 0.01265,
        qty: 1075,
        direction: 'LONG',
        leverage: 20,
        timestamp: 1,
        signal,
      });
      expect(accepted).toBe(false);
      expect(signal.orderFailureReason).toBe(
        'BYBIT_LEVERAGE_POSITION_UNAVAILABLE',
      );
      expect(signal.orderLeverage).toBeUndefined();
      expect(api.setLeverage).toHaveBeenCalledTimes(
        stage === 'when confirming leverage' ? 1 : 0,
      );
      expect(submitOrder).not.toHaveBeenCalled();
    },
  );

  it('submits market order without TP/SL in the entry request', async () => {
    const client = {
      ...createLeverageApi(),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 100,
      qty: 1,
      direction: 'LONG',
      orderId: 'tjs-order-1',
      timestamp: Date.now(),
    } as any);

    expect(ok).toBe(true);
    expect(mockedGetClient).toHaveBeenNthCalledWith(
      1,
      { userName: 'alice' },
      'private',
      runtime,
    );
    expect(mockedGetClient).toHaveBeenNthCalledWith(
      2,
      { userName: 'alice' },
      'public',
      runtime,
    );
    expect(client.setLeverage).toHaveBeenCalledTimes(1);
    expect(client.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        side: 'Buy',
        orderType: 'Market',
        qty: '1.000',
        orderLinkId: 'tjs-order-1',
      }),
    );
  });

  it('sets partial take profits in separate calls', async () => {
    const client = {
      setTradingStop: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setTakeProfits({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      takeProfits: [
        { price: 110, rate: 0.5 },
        { price: 120, rate: 0.5 },
      ],
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).toHaveBeenCalledTimes(2);
    expect(client.setTradingStop).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tpslMode: 'Partial',
        tpSize: '0.500',
        takeProfit: '110.0',
      }),
    );
  });

  it('treats unchanged take-profit as successful no-op', async () => {
    const client = {
      setTradingStop: jest
        .fn()
        .mockResolvedValue({ retCode: 34040, retMsg: 'not modified' }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setTakeProfits({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      takeProfits: [{ price: 120, rate: 1 }],
    });

    expect(ok).toBe(true);
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'debug',
      'tp unchanged: %s %s price=%s rate=%s',
      'BTCUSDT',
      'LONG',
      '120.0',
      1,
    );
  });

  it('sets stop loss in a separate call', async () => {
    const client = {
      setTradingStop: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setStopLoss({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      stopLossPrice: 95,
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        tpslMode: 'Full',
        stopLoss: '95.0',
      }),
    );
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'info',
      'sl updated: %s %s stopLoss=%s',
      'BTCUSDT',
      'LONG',
      '95.0',
    );
  });

  it('treats unchanged stop loss as successful no-op', async () => {
    const client = {
      setTradingStop: jest
        .fn()
        .mockResolvedValue({ retCode: 34040, retMsg: 'not modified' }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setStopLoss({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      stopLossPrice: 95,
    });

    expect(ok).toBe(true);
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'debug',
      'sl unchanged: %s %s stopLoss=%s',
      'BTCUSDT',
      'LONG',
      '95.0',
    );
  });

  it('returns false from closePosition when exchange returns non-zero retCode', async () => {
    const client = {
      submitOrder: jest.fn().mockResolvedValue({ retCode: 10001 }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const ok = await connector.closePosition({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      price: 0,
      timestamp: 0,
    });

    expect(ok).toBe(false);
  });

  it('returns null from getPosition when exchange retCode is non-zero', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 10001,
        result: { list: [] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const position = await connector.getPosition('BTCUSDT');

    expect(position).toBeNull();
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'error',
      'position retCode: %s, %s',
      'BTCUSDT',
      10001,
    );
  });

  it('returns null from getPosition when mapped positions are empty', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ raw: true }] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const position = await connector.getPosition('BTCUSDT');

    expect(position).toBeNull();
    expect(mockedLoggerLog).not.toHaveBeenCalledWith(
      'info',
      'position retCode: %s, %s',
      'BTCUSDT',
      0,
    );
  });

  it('logs compact position snapshots at debug level', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ raw: true }] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      { symbol: 'BTCUSDT', price: 100, qty: 1, direction: 'LONG' } as any,
    ]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const position = await connector.getPosition('BTCUSDT');

    expect(position).toEqual(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        direction: 'LONG',
      }),
    );
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'debug',
      'position: %s %s qty=%s price=%s',
      'BTCUSDT',
      'LONG',
      1,
      100,
    );
  });

  it('returns empty list from getPositions when client is missing', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const positions = await connector.getPositions();

    expect(positions).toEqual([]);
  });

  it('returns empty list from getPositions when exchange retCode is non-zero', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 10001,
        result: { list: [] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const positions = await connector.getPositions();

    expect(positions).toEqual([]);
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'error',
      'positions retCode: %s, %s',
      10001,
    );
  });

  it('returns empty list from getPositions when mapped data is empty', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ raw: true }] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const positions = await connector.getPositions();

    expect(positions).toEqual([]);
    expect(mockedLoggerLog).not.toHaveBeenCalledWith(
      'info',
      'positions retCode: %s, %s',
      0,
    );
  });

  it('returns mapped positions from getPositions on success', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ raw: true }] },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      { symbol: 'BTCUSDT', price: 100, qty: 1, direction: 'LONG' } as any,
    ]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const positions = await connector.getPositions();

    expect(positions).toEqual([
      expect.objectContaining({
        symbol: 'BTCUSDT',
        direction: 'LONG',
      }),
    ]);
  });

  it('returns false from placeOrder when client is missing', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 100,
      qty: 1,
      direction: 'LONG',
      timestamp: Date.now(),
    } as any);

    expect(ok).toBe(false);
  });

  it.each([
    [10001, 'symbol is invalid'],
    [110007, 'ab not enough for new order'],
    [
      110126,
      'You must sign the required agreement before trading this contract.',
    ],
  ])(
    'reports Bybit code %s as a definitive rejection',
    async (retCode, retMsg) => {
      const client = {
        ...createLeverageApi(),
        submitOrder: jest.fn().mockResolvedValue({ retCode, retMsg }),
      };
      mockedGetClient.mockResolvedValue(client as any);
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        maxLimitOrderQty: 1000000,
        minLeverage: 1,
        maxLeverage: 100,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 0.001,
        minOrderQty: 0.001,
        pricePrecision: 1,
        qtyPrecision: 3,
      });
      mockedNormalizeQty.mockImplementation((qty) => ({
        qtyNum: qty,
        qtyStr: qty.toFixed(3),
      }));
      mockedNormalizePrice.mockImplementation((price) => ({
        priceNum: price,
        priceStr: price.toFixed(1),
      }));
      const signal = {} as Signal;
      const onRejected = jest.fn();

      const connector = await ByBitConnectorCreator({ userName: 'alice' });
      const ok = await connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 100,
        qty: 1,
        direction: 'LONG',
        timestamp: Date.now(),
        signal,
        onRejected,
      });

      expect(ok).toBe(false);
      expect(client.setLeverage).toHaveBeenCalledTimes(1);
      expect(client.submitOrder).toHaveBeenCalledTimes(1);
      expect(onRejected).toHaveBeenCalledTimes(1);
      expect(onRejected).toHaveBeenCalledWith();
      expect(signal.orderFailureCode).toBe(retCode);
      expect(signal.orderFailureReason).toBe(retMsg);
    },
  );

  it('submits limit order without immediate TP/SL binding', async () => {
    const client = {
      ...createLeverageApi(),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 100,
      qty: 1,
      direction: 'LONG',
      isLimit: true,
      timestamp: Date.now(),
    } as any);

    expect(ok).toBe(true);
    expect(client.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        orderType: 'Limit',
        price: '100.0',
      }),
    );
  });

  it('allows an explicit same-direction position increase', async () => {
    const client = {
      ...createLeverageApi(),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      {
        symbol: 'BTCUSDT',
        qty: 1,
        price: 100,
        direction: 'LONG',
      },
    ]);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 99,
      qty: 0.5,
      direction: 'LONG',
      positionIntent: 'increase',
      timestamp: Date.now(),
    });

    expect(ok).toBe(true);
    expect(client.getPositionInfo).toHaveBeenCalled();
    expect(client.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({ side: 'Buy', qty: '0.500' }),
    );
  });

  it('rejects a grid increase when the exchange position direction differs', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [{ symbol: 'BTCUSDT' }] },
      }),
      setLeverage: jest.fn(),
      submitOrder: jest.fn(),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([
      {
        symbol: 'BTCUSDT',
        qty: 1,
        price: 100,
        direction: 'SHORT',
      },
    ]);
    const signal = {} as any;

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 99,
      qty: 0.5,
      direction: 'LONG',
      positionIntent: 'increase',
      timestamp: Date.now(),
      signal,
    });

    expect(ok).toBe(false);
    expect(signal.orderFailureReason).toBe('POSITION_DIRECTION_MISMATCH');
    expect(client.submitOrder).not.toHaveBeenCalled();
  });

  it('rejects a grid increase when no exchange position exists', async () => {
    const client = {
      getPositionInfo: jest.fn().mockResolvedValue({
        retCode: 0,
        result: { list: [] },
      }),
      setLeverage: jest.fn(),
      submitOrder: jest.fn(),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedMapPositionData.mockReturnValue([]);
    const signal = {} as any;

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.placeOrder({
      symbol: 'BTCUSDT',
      price: 99,
      qty: 0.5,
      direction: 'LONG',
      positionIntent: 'increase',
      timestamp: Date.now(),
      signal,
    });

    expect(ok).toBe(false);
    expect(signal.orderFailureReason).toBe('POSITION_NOT_FOUND');
    expect(client.submitOrder).not.toHaveBeenCalled();
  });

  it('uses full TP mode for single take-profit with rate=1', async () => {
    const client = {
      setTradingStop: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setTakeProfits({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      takeProfits: [{ price: 120, rate: 1 }],
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).toHaveBeenCalledWith(
      expect.objectContaining({
        tpslMode: 'Full',
        tpSize: undefined,
        takeProfit: '120.0',
      }),
    );
  });

  it('sets full-position TP and SL atomically using last price triggers', async () => {
    const client = {
      setTradingStop: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setPositionProtection?.({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      takeProfits: [{ price: 120, rate: 1 }],
      stopLossPrice: 95,
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).toHaveBeenCalledTimes(1);
    expect(client.setTradingStop).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'BTCUSDT',
      tpslMode: 'Full',
      takeProfit: '120.0',
      stopLoss: '95.0',
      tpTriggerBy: 'LastPrice',
      slTriggerBy: 'LastPrice',
      tpOrderType: 'Market',
      slOrderType: 'Market',
      positionIdx: 0,
    });
  });

  it('preserves stepped partial take profits and uses last price triggers', async () => {
    const client = {
      setTradingStop: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setPositionProtection?.({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 2,
      takeProfits: [
        { price: 110, rate: 0.25 },
        { price: 120, rate: 0.75 },
      ],
      stopLossPrice: 95,
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).toHaveBeenCalledTimes(3);
    expect(client.setTradingStop).toHaveBeenNthCalledWith(1, {
      category: 'linear',
      symbol: 'BTCUSDT',
      tpSize: '0.500',
      tpslMode: 'Partial',
      takeProfit: '110.0',
      tpTriggerBy: 'LastPrice',
      tpOrderType: 'Market',
      positionIdx: 0,
    });
    expect(client.setTradingStop).toHaveBeenNthCalledWith(2, {
      category: 'linear',
      symbol: 'BTCUSDT',
      tpSize: '1.500',
      tpslMode: 'Partial',
      takeProfit: '120.0',
      tpTriggerBy: 'LastPrice',
      tpOrderType: 'Market',
      positionIdx: 0,
    });
    expect(client.setTradingStop).toHaveBeenNthCalledWith(3, {
      category: 'linear',
      symbol: 'BTCUSDT',
      tpslMode: 'Full',
      stopLoss: '95.0',
      slTriggerBy: 'LastPrice',
      positionIdx: 0,
    });
  });

  it('skips TP when computed TP size is below min order qty', async () => {
    const client = {
      setTradingStop: jest.fn(),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.5,
      pricePrecision: 1,
      qtyPrecision: 3,
    });
    mockedNormalizeQty.mockImplementation((qty) => ({
      qtyNum: qty,
      qtyStr: qty.toFixed(3),
    }));
    mockedNormalizePrice.mockImplementation((price) => ({
      priceNum: price,
      priceStr: price.toFixed(1),
    }));

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const ok = await connector.setTakeProfits({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      takeProfits: [{ price: 120, rate: 0.1 }],
    });

    expect(ok).toBe(true);
    expect(client.setTradingStop).not.toHaveBeenCalled();
  });

  it('returns false from closePosition when client is missing', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const ok = await connector.closePosition({
      symbol: 'BTCUSDT',
      direction: 'LONG',
      price: 0,
      timestamp: 0,
    });

    expect(ok).toBe(false);
  });

  it('invalidates cached position snapshot after a successful placeOrder', async () => {
    const client = {
      ...createLeverageApi(),
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    mockedGetSymbolMeta.mockResolvedValue({
      maxMarketOrderQty: 1000000,
      maxLimitOrderQty: 1000000,
      minLeverage: 1,
      maxLeverage: 100,
      leverageStep: 0.01,
      tickSize: 0.1,
      qtyStep: 0.001,
      minOrderQty: 0.001,
    } as any);
    mockedNormalizeQty.mockReturnValue({ qtyNum: 1, qtyStr: '1.000' } as any);
    mockedMapPositionData
      .mockReturnValueOnce([])
      .mockReturnValueOnce([
        { symbol: 'BTCUSDT', price: 100, qty: 1, direction: 'LONG' } as any,
      ]);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    expect(await connector.getPosition('BTCUSDT')).toBeNull();

    await expect(
      connector.placeOrder({
        symbol: 'BTCUSDT',
        price: 100,
        qty: 1,
        direction: 'LONG',
        timestamp: Date.now(),
      } as any),
    ).resolves.toBe(true);

    await expect(connector.getPosition('BTCUSDT')).resolves.toEqual(
      expect.objectContaining({ symbol: 'BTCUSDT', direction: 'LONG' }),
    );
    expect(client.getPositionInfo).toHaveBeenCalledTimes(4);
  });

  it('returns true from closePosition and uses opposite side', async () => {
    const client = {
      submitOrder: jest.fn().mockResolvedValue({ retCode: 0 }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const ok = await connector.closePosition({
      symbol: 'BTCUSDT',
      direction: 'SHORT',
      price: 0,
      timestamp: 0,
    });

    expect(ok).toBe(true);
    expect(client.submitOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        side: 'Buy',
        reduceOnly: true,
      }),
    );
  });

  it('returns empty list from getTickers when client is missing', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const tickers = await connector.getTickers();

    expect(tickers).toEqual([]);
  });

  it('normalizes exchange ticker payload in getTickers', async () => {
    const client = {
      getTickers: jest.fn().mockResolvedValue({
        result: {
          list: [
            {
              symbol: 'BTCUSDT',
              lastPrice: '101',
              indexPrice: '100',
              markPrice: '100.5',
              prevPrice24h: '95',
              price24hPcnt: '0.05',
              highPrice24h: '110',
              lowPrice24h: '90',
              prevPrice1h: '99',
              openInterest: '10',
              openInterestValue: '1000',
              turnover24h: '999',
              volume24h: '123456',
              fundingRate: '0.0001',
              nextFundingTime: '1700000000000',
              predictedDeliveryPrice: '0',
              basisRate: '0',
              deliveryFeeRate: '0',
              deliveryTime: '1700000000001',
              ask1Size: '1',
              bid1Price: '100',
              ask1Price: '101',
              bid1Size: '2',
              basis: '0',
              preOpenPrice: '0',
              preQty: '0',
            },
          ],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const tickers = await connector.getTickers();

    expect(mockedGetClient).toHaveBeenCalledWith(
      { userName: 'alice' },
      'public',
      runtime,
    );
    expect(tickers).toHaveLength(1);
    expect(tickers[0]).toEqual(
      expect.objectContaining({
        symbol: 'BTCUSDT',
        lastPrice: 101,
        volume24h: 123456,
      }),
    );
  });

  it('rejects unknown delistings when the public client is unavailable', async () => {
    mockedGetClient.mockResolvedValue(null);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    await expect(connector.listDelistings?.()).rejects.toThrow(
      'Bybit delistings client is unavailable',
    );
  });

  it('reads confirmed perpetual delisting times from every closed instruments page', async () => {
    const getInstrumentsInfo = jest
      .fn()
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'AGIUSDT',
              status: 'Closed',
              contractType: 'LinearPerpetual',
              deliveryTime: '1794560400000',
            },
            {
              symbol: 'FUTUREUSDT',
              status: 'Closed',
              contractType: 'LinearFutures',
              deliveryTime: '1794560400000',
            },
          ],
          nextPageCursor: 'page-2',
        },
      })
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'OTHERUSDT',
              status: 'Closed',
              contractType: 'LinearPerpetual',
              deliveryTime: '1794560400000',
            },
            {
              symbol: 'UNKNOWNUSDT',
              status: 'Closed',
              contractType: 'LinearPerpetual',
              deliveryTime: '0',
            },
          ],
          nextPageCursor: '',
        },
      });
    mockedGetClient.mockResolvedValue({ getInstrumentsInfo } as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    await expect(connector.listDelistings?.()).resolves.toEqual(
      new Map([
        ['AGIUSDT', 1794560400000],
        ['OTHERUSDT', 1794560400000],
      ]),
    );
    expect(getInstrumentsInfo).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        category: 'linear',
        status: 'Closed',
        cursor: 'page-2',
      }),
    );
  });

  it('discovers native Bybit TradFi instruments through linear symbol types', async () => {
    const getInstrumentsInfo = jest.fn(async ({ symbolType }) => ({
      retCode: 0,
      result: {
        list: [
          {
            symbol: `${String(symbolType).toUpperCase()}USDT`,
            symbolType,
            status: 'Trading',
            contractType: 'LinearPerpetual',
            leverageFilter: { maxLeverage: '5' },
            lotSizeFilter: { qtyStep: '0.01', minOrderQty: '0.1' },
          },
        ],
        nextPageCursor: '',
      },
    }));
    mockedGetClient.mockResolvedValue({ getInstrumentsInfo } as any);
    const connector = await ByBitConnectorCreator({
      userName: 'alice',
      universe: 'tradfi',
    });

    const instruments = await connector.listInstruments({
      universe: 'tradfi',
    });

    expect(getInstrumentsInfo).toHaveBeenCalledTimes(3);
    expect(instruments.map(({ assetClass }) => assetClass).sort()).toEqual([
      'commodity',
      'equity',
      'forex',
    ]);
    expect(instruments.every(({ kind }) => kind === 'perpetual')).toBe(true);
    expect(
      instruments.every(
        ({ venueMetadata }) =>
          venueMetadata?.qtyStep === 0.01 && venueMetadata?.minOrderQty === 0.1,
      ),
    ).toBe(true);

    await expect(
      connector.listInstruments({
        universe: 'tradfi',
        assetClasses: ['equity'],
        symbols: [' stockusdt '],
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        symbol: 'STOCKUSDT',
        assetClass: 'equity',
      }),
    ]);
    expect(getInstrumentsInfo).toHaveBeenCalledTimes(3);
  });

  it('paginates historical funding backwards from endTime', async () => {
    const getFundingRateHistory = jest
      .fn()
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'AAPLUSDT',
              fundingRateTimestamp: '300',
              fundingRate: '0.003',
            },
            {
              symbol: 'AAPLUSDT',
              fundingRateTimestamp: '200',
              fundingRate: '0.002',
            },
          ],
        },
      })
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [
            {
              symbol: 'AAPLUSDT',
              fundingRateTimestamp: '100',
              fundingRate: '0.001',
            },
          ],
        },
      });
    mockedGetClient.mockResolvedValue({ getFundingRateHistory } as any);
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    const funding = await connector.getFundingRateHistory!({
      symbol: 'AAPLUSDT',
      startTime: 150,
      endTime: 300,
      limit: 2,
    });

    expect(getFundingRateHistory).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ endTime: 199 }),
    );
    expect(funding).toEqual([
      { symbol: 'AAPLUSDT', timestamp: 200, rate: 0.002 },
      { symbol: 'AAPLUSDT', timestamp: 300, rate: 0.003 },
    ]);
  });

  it('loads account-specific maker and taker fee rates', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(123_456);
    const getFeeRate = jest.fn(async () => ({
      retCode: 0,
      result: {
        list: [
          {
            symbol: 'AAPLUSDT',
            makerFeeRate: '0.0002',
            takerFeeRate: '0.00055',
          },
        ],
      },
    }));
    mockedGetClient.mockResolvedValue({ getFeeRate } as any);
    const connector = await ByBitConnectorCreator({
      userName: 'alice',
      accountId: 'tradfi-main',
      universe: 'tradfi',
    });

    await expect(connector.getTradingFeeRate?.(' aaplusdt ')).resolves.toEqual({
      symbol: 'AAPLUSDT',
      makerRate: 0.0002,
      takerRate: 0.00055,
      source: 'exchange-account',
      capturedAt: 123_456,
    });
    expect(getFeeRate).toHaveBeenCalledWith({
      category: 'linear',
      symbol: 'AAPLUSDT',
    });
  });

  it('getState/setState merges state incrementally', async () => {
    const connector = await ByBitConnectorCreator({ userName: 'alice' });

    expect(await connector.getState()).toEqual({});

    await connector.setState({ a: 1 });
    await connector.setState({ b: 2 });

    expect(await connector.getState()).toEqual({ a: 1, b: 2 });
  });

  it('returns [] in kline when end is not greater than start', async () => {
    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      start: 2000,
      end: 2000,
    });

    expect(result).toEqual([]);
    expect(mockedGetDataEdges).not.toHaveBeenCalled();
  });

  it('fallback request returns [] when normalized end is not greater than start', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    mockedGetClient.mockResolvedValue({
      getKline: jest.fn(),
    } as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      start: Date.now() + 60_000,
      end: undefined as any,
      silent: true,
    });

    expect(result).toEqual([]);
  });

  it('fallback request returns [] when exchange responds without kline list', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    const client = {
      getKline: jest.fn().mockResolvedValue({
        retCode: 10001,
        retMsg: 'symbol is invalid',
        result: {},
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
    });

    expect(result).toEqual([]);
    expect(client.getKline).toHaveBeenCalledTimes(1);
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'error',
      'empty kline.list for %s %s%s',
      'BTCUSDT',
      '15',
      ': symbol is invalid (retCode: 10001)',
    );
  });

  it('does not emit per-request kline info logs outside TTY by default', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    const client = {
      getKline: jest.fn().mockResolvedValue({
        result: {
          list: [{ timestamp: 2 }, { timestamp: 1 }],
        },
      }),
    };
    mockedGetClient.mockResolvedValue(client as any);
    const originalIsTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: false,
    });

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
    });

    expect(result).toEqual([{ timestamp: 1 }, { timestamp: 2 }]);
    expect(mockedLoggerLog).not.toHaveBeenCalledWith(
      'info',
      '%s %s %s %s',
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );

    Object.defineProperty(process.stdout, 'isTTY', {
      configurable: true,
      value: originalIsTTY,
    });
  });

  it('fallback request catches exchange errors and returns []', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    const client = {
      getKline: jest.fn().mockRejectedValue(new Error('exchange timeout')),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
      silent: true,
    });

    expect(result).toEqual([]);
  });

  it('retries getKline on retCode 10006 using rate-limit reset timestamp', async () => {
    process.env.TIMESCALE_KLINE_RETRIES = '0';
    const now = Date.now();
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    const client = {
      getKline: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 10006,
          retMsg: 'Too many visits. Exceeded the API Rate Limit.',
          result: {},
          rateLimitApi: {
            remainingRequests: 0,
            maxRequests: 10,
            resetAtTimestamp: now + 400,
          },
        })
        .mockResolvedValueOnce({
          result: {
            list: [{ timestamp: 2 }, { timestamp: 1 }],
          },
        }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
      silent: true,
    });

    expect(result).toEqual([{ timestamp: 1 }, { timestamp: 2 }]);
    expect(client.getKline).toHaveBeenCalledTimes(2);
    expect(mockedDelay).toHaveBeenCalledTimes(1);
    const waitMs = mockedDelay.mock.calls[0]?.[0] ?? 0;
    expect(waitMs).toBeGreaterThanOrEqual(350);
    expect(waitMs).toBeLessThanOrEqual(1_000);
    expect(mockedLoggerLog).toHaveBeenCalledWith(
      'warn',
      'kline rate limited for %s %s: attempt=%s/%s waitMs=%s',
      'BTCUSDT',
      '15',
      1,
      3,
      waitMs,
    );
  });

  it('retries getKline on retCode 10006 with exponential backoff when reset timestamp is missing', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));
    const client = {
      getKline: jest
        .fn()
        .mockResolvedValueOnce({
          retCode: 10006,
          retMsg: 'Too many visits. Exceeded the API Rate Limit.',
          result: {},
        })
        .mockResolvedValueOnce({
          result: {
            list: [{ timestamp: 2 }, { timestamp: 1 }],
          },
        }),
    };
    mockedGetClient.mockResolvedValue(client as any);

    const connector = await ByBitConnectorCreator({ userName: 'alice' });
    const result = await connector.kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: Date.now(),
      silent: true,
    });

    expect(result).toEqual([{ timestamp: 1 }, { timestamp: 2 }]);
    expect(client.getKline).toHaveBeenCalledTimes(2);
    expect(mockedDelay).toHaveBeenCalledWith(800);
  });
  it.each([10000, 10016, 10014, 110072, 123456])(
    'keeps an ambiguous entry outcome %s out of the rejection callback',
    async (code) => {
      const client = {
        ...createLeverageApi(),
        submitOrder: jest
          .fn()
          .mockResolvedValue({ retCode: code, retMsg: 'ambiguous' }),
      };
      mockedGetClient.mockResolvedValue(client as any);
      mockedGetSymbolMeta.mockResolvedValue({
        maxMarketOrderQty: 1000000,
        maxLimitOrderQty: 1000000,
        minLeverage: 1,
        maxLeverage: 100,
        leverageStep: 0.01,
        tickSize: 0.1,
        qtyStep: 0.001,
        minOrderQty: 0.001,
        pricePrecision: 1,
        qtyPrecision: 3,
      });
      mockedNormalizeQty.mockImplementation((qty) => ({
        qtyNum: qty,
        qtyStr: qty.toFixed(3),
      }));
      mockedNormalizePrice.mockImplementation((price) => ({
        priceNum: price,
        priceStr: price.toFixed(1),
      }));
      const connector = await ByBitConnectorCreator({
        userName: 'ambiguous-entry',
      });
      const beforeSubmit = jest.fn(async () => 'admitted-client-id');
      const onRejected = jest.fn();
      await expect(
        connector.placeOrder({
          symbol: 'BTCUSDT',
          price: 100,
          qty: 1,
          direction: 'LONG',
          timestamp: 1000,
          orderId: 'client-id',
          beforeSubmit,
          onRejected,
        }),
      ).rejects.toThrow(`BYBIT_ORDER_SUBMISSION_UNCONFIRMED:${code}`);
      expect(beforeSubmit).toHaveBeenCalledTimes(1);
      expect(onRejected).not.toHaveBeenCalled();
      expect(client.submitOrder).toHaveBeenCalledTimes(1);
    },
  );

  it.each([10000, 10016, 10014, 110072, 123456])(
    'does not label an ambiguous close outcome %s as definite false',
    async (code) => {
      const client = {
        submitOrder: jest.fn().mockResolvedValue({ retCode: code }),
      };
      mockedGetClient.mockResolvedValue(client as any);
      const connector = await ByBitConnectorCreator({
        userName: 'ambiguous-close',
      });
      await expect(
        connector.closePosition({
          symbol: 'BTCUSDT',
          direction: 'LONG',
          price: 100,
          timestamp: 1000,
          orderId: 'close-id',
        }),
      ).rejects.toThrow(`BYBIT_CLOSE_SUBMISSION_UNCONFIRMED:${code}`);
    },
  );
});

it('rejects a non-adjacent repeated delisting cursor instead of returning partial evidence', async () => {
  const getInstrumentsInfo = jest
    .fn()
    .mockResolvedValueOnce({
      retCode: 0,
      result: { list: [], nextPageCursor: 'a' },
    })
    .mockResolvedValueOnce({
      retCode: 0,
      result: { list: [], nextPageCursor: 'b' },
    })
    .mockResolvedValue({
      retCode: 0,
      result: { list: [], nextPageCursor: 'a' },
    });
  mockedGetClient.mockResolvedValue({ getInstrumentsInfo } as any);
  const connector = await ByBitConnectorCreator({ userName: 'alice' });
  await expect(connector.listDelistings?.()).rejects.toThrow('did not advance');
  expect(getInstrumentsInfo).toHaveBeenCalledTimes(3);
});
