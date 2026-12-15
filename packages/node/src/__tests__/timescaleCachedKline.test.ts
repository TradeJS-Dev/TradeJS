import { createTimescaleCachedKline } from '../timescaleCachedKline';
import { delay } from '@tradejs/core/async';
import {
  getKlineCandlesRange,
  getDataEdges,
  toRows,
  upsertCandles,
} from '@tradejs/infra/timescale/candles';

jest.mock('@tradejs/core/async', () => ({
  delay: jest.fn(async () => undefined),
}));

jest.mock('@tradejs/infra/timescale/candles', () => ({
  getKlineCandlesRange: jest.fn(),
  getDataEdges: jest.fn(),
  upsertCandles: jest.fn(),
  toRows: jest.fn((provider, symbol, interval, data) => ({
    provider,
    symbol,
    interval,
    data,
  })),
}));

jest.mock('@tradejs/infra/logger', () => ({
  logger: {
    log: jest.fn(),
  },
}));

const mockedGetKlineCandlesRange = getKlineCandlesRange as jest.MockedFunction<
  typeof getKlineCandlesRange
>;
const mockedGetDataEdges = getDataEdges as jest.MockedFunction<
  typeof getDataEdges
>;
const mockedToRows = toRows as jest.MockedFunction<typeof toRows>;
const mockedUpsertCandles = upsertCandles as jest.MockedFunction<
  typeof upsertCandles
>;
const mockedDelay = delay as jest.MockedFunction<typeof delay>;

describe('createTimescaleCachedKline', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedGetDataEdges.mockReset();
    mockedGetKlineCandlesRange.mockReset();
    delete process.env.TIMESCALE_KLINE_RETRIES;
    delete process.env.TIMESCALE_KLINE_RETRY_DELAY_MS;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([0, -1, 1234])(
    'reads explicit cache bounds directly and clamps start=%i at zero',
    async (start) => {
      const request = jest.fn();
      const kline = createTimescaleCachedKline({
        provider: 'bybit',
        request,
        intervalToMinutes: () => 15,
      });
      mockedGetKlineCandlesRange.mockResolvedValueOnce([]);

      await expect(
        kline({
          symbol: 'ETHUSDT',
          interval: '15',
          start,
          end: 9876,
          cacheOnly: true,
        }),
      ).resolves.toEqual([]);
      expect(mockedGetDataEdges).not.toHaveBeenCalled();
      expect(mockedGetKlineCandlesRange).toHaveBeenCalledTimes(1);
      expect(mockedGetKlineCandlesRange).toHaveBeenCalledWith(
        'bybit',
        'ETHUSDT',
        15,
        Math.max(start, 0),
        9876,
      );
      expect(request).not.toHaveBeenCalled();
      expect(mockedUpsertCandles).not.toHaveBeenCalled();
    },
  );

  it('anchors the fallback window at the latest cached candle when start is omitted', async () => {
    const intervalMs = 15 * 60_000;
    mockedGetDataEdges.mockResolvedValueOnce({ min: 1, max: 4 * intervalMs });
    mockedGetKlineCandlesRange.mockResolvedValueOnce([]);
    const kline = createTimescaleCachedKline({
      provider: 'bybit',
      request: jest.fn(),
      intervalToMinutes: () => 15,
      cacheFallbackWindow: 2,
    });
    await kline({
      symbol: 'ETHUSDT',
      interval: '15',
      end: 5 * intervalMs,
      cacheOnly: true,
    });
    expect(mockedGetKlineCandlesRange).toHaveBeenCalledWith(
      'bybit',
      'ETHUSDT',
      15,
      2 * intervalMs,
      5 * intervalMs,
    );
  });

  it('retries a bounded cache read without fetching exchange data on failure', async () => {
    const request = jest.fn();
    const kline = createTimescaleCachedKline({
      provider: 'bybit',
      request,
      intervalToMinutes: () => 15,
    });
    mockedGetKlineCandlesRange.mockRejectedValue(new Error('connection lost'));
    await expect(
      kline({
        symbol: 'ETHUSDT',
        interval: '15',
        start: 0,
        end: 9876,
        cacheOnly: true,
      }),
    ).resolves.toEqual([]);
    expect(mockedGetDataEdges).not.toHaveBeenCalled();
    expect(mockedGetKlineCandlesRange).toHaveBeenCalledTimes(3);
    expect(request).not.toHaveBeenCalled();
  });

  it('reads cache using provider-aware Timescale queries', async () => {
    mockedGetDataEdges.mockResolvedValue({ min: undefined, max: 2_000 });
    mockedGetKlineCandlesRange.mockResolvedValue([
      {
        timestamp: 1_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
      } as any,
    ]);

    const request = jest.fn();
    const kline = createTimescaleCachedKline({
      provider: 'binance',
      request,
      intervalToMinutes: () => 15,
    });

    const result = await kline({
      symbol: 'BTCUSDT',
      interval: '15',
      end: 2_000,
      cacheOnly: true,
    });

    expect(result).toBe(await mockedGetKlineCandlesRange.mock.results[0].value);
    expect(result).toEqual([
      expect.objectContaining({
        timestamp: 1_000,
        close: 1.5,
      }),
    ]);
    expect(mockedGetDataEdges).toHaveBeenCalledWith('binance', 'BTCUSDT', 15);
    expect(mockedGetKlineCandlesRange).toHaveBeenCalledWith(
      'binance',
      'BTCUSDT',
      15,
      0,
      2_000,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it('writes older/newer/tail candles with provider-aware rows', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(600_000);
    mockedGetDataEdges.mockResolvedValue({ min: 300_000, max: 300_000 });
    mockedGetKlineCandlesRange.mockResolvedValue([
      {
        timestamp: 300_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.2,
        volume: 10,
        turnover: 20,
      } as any,
    ]);
    mockedUpsertCandles.mockResolvedValue(undefined as any);

    const request = jest
      .fn()
      .mockResolvedValueOnce([
        {
          timestamp: 240_000,
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.1,
          volume: 10,
          turnover: 20,
          dt: new Date(240_000).toISOString(),
        },
      ])
      .mockResolvedValueOnce([
        {
          timestamp: 540_000,
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.3,
          volume: 10,
          turnover: 20,
          dt: new Date(540_000).toISOString(),
        },
      ])
      .mockResolvedValueOnce([
        {
          timestamp: 600_000,
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.4,
          volume: 10,
          turnover: 20,
          dt: new Date(600_000).toISOString(),
        },
      ]);

    const kline = createTimescaleCachedKline({
      provider: 'coinbase',
      request,
      intervalToMinutes: () => 1,
    });

    const result = await kline({
      symbol: 'BTCUSDT',
      interval: '1',
      start: 60_000,
      end: 600_000,
      silent: true,
    });

    expect(mockedToRows).toHaveBeenNthCalledWith(
      1,
      'coinbase',
      'BTCUSDT',
      1,
      expect.any(Array),
    );
    expect(mockedToRows).toHaveBeenNthCalledWith(
      2,
      'coinbase',
      'BTCUSDT',
      1,
      expect.any(Array),
    );
    expect(mockedToRows).toHaveBeenNthCalledWith(
      3,
      'coinbase',
      'BTCUSDT',
      1,
      expect.any(Array),
    );
    expect(mockedUpsertCandles).toHaveBeenCalledTimes(3);
    expect(result).toBe(await mockedGetKlineCandlesRange.mock.results[0].value);
    expect(mockedGetKlineCandlesRange).toHaveBeenCalledWith(
      'coinbase',
      'BTCUSDT',
      1,
      60_000,
      600_000,
    );
  });

  it('streams warmOnly exchange pages into Timescale without one large accumulated upsert', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(600_000);
    mockedGetDataEdges.mockResolvedValue({ min: undefined, max: undefined });
    mockedUpsertCandles.mockResolvedValue(undefined as any);

    const firstPage = [
      {
        timestamp: 60_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.1,
        volume: 10,
        turnover: 20,
        dt: new Date(60_000).toISOString(),
      },
      {
        timestamp: 120_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.2,
        volume: 10,
        turnover: 20,
        dt: new Date(120_000).toISOString(),
      },
    ];
    const secondPage = [
      {
        timestamp: 180_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.3,
        volume: 10,
        turnover: 20,
        dt: new Date(180_000).toISOString(),
      },
    ];
    const request = jest
      .fn()
      .mockResolvedValueOnce(firstPage)
      .mockResolvedValueOnce(secondPage);

    const kline = createTimescaleCachedKline({
      provider: 'bybit',
      request,
      intervalToMinutes: () => 1,
      limit: 2,
    });

    await expect(
      kline({
        symbol: 'BTCUSDT',
        interval: '1',
        start: 60_000,
        end: 240_000,
        warmOnly: true,
        silent: true,
      }),
    ).resolves.toEqual([]);

    expect(request).toHaveBeenCalledTimes(2);
    expect(mockedToRows).toHaveBeenNthCalledWith(
      1,
      'bybit',
      'BTCUSDT',
      1,
      firstPage,
    );
    expect(mockedToRows).toHaveBeenNthCalledWith(
      2,
      'bybit',
      'BTCUSDT',
      1,
      secondPage,
    );
    expect(mockedUpsertCandles).toHaveBeenCalledTimes(2);
    expect(mockedGetKlineCandlesRange).not.toHaveBeenCalled();
  });

  it('retries a transient Timescale failure before using exchange fallback', async () => {
    mockedGetDataEdges
      .mockRejectedValueOnce(
        new Error('timeout exceeded when trying to connect'),
      )
      .mockResolvedValueOnce({ min: 60_000, max: 120_000 });
    mockedGetKlineCandlesRange.mockResolvedValue([
      {
        timestamp: 60_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
      } as any,
    ]);

    const request = jest.fn();

    const kline = createTimescaleCachedKline({
      provider: 'binance',
      request,
      intervalToMinutes: () => 1,
    });

    await expect(
      kline({
        symbol: 'BTCUSDT',
        interval: '1',
        start: 60_000,
        end: 120_000,
        silent: true,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        timestamp: 60_000,
        close: 1.5,
      }),
    ]);

    expect(mockedGetDataEdges).toHaveBeenCalledTimes(2);
    expect(mockedDelay).toHaveBeenCalledWith(1_000);
    expect(request).not.toHaveBeenCalled();
  });

  it('falls back to exchange request when Timescale retries are exhausted', async () => {
    mockedGetDataEdges.mockRejectedValue(new Error('db down'));

    const request = jest.fn().mockResolvedValue([
      {
        timestamp: 1_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
        dt: new Date(1_000).toISOString(),
      },
    ]);

    process.env.TIMESCALE_KLINE_RETRY_DELAY_MS = '0';

    const kline = createTimescaleCachedKline({
      provider: 'binance',
      request,
      intervalToMinutes: () => 15,
    });

    await expect(
      kline({
        symbol: 'BTCUSDT',
        interval: '15',
        end: 2_000,
        silent: true,
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        timestamp: 1_000,
        close: 1.5,
      }),
    ]);

    expect(mockedGetDataEdges).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledTimes(1);
    expect(mockedGetKlineCandlesRange).not.toHaveBeenCalled();
    expect(mockedUpsertCandles).not.toHaveBeenCalled();
  });
});
