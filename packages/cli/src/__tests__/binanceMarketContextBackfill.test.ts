import {
  buildBreadthBackfillChunks,
  buildTradeFlowBackfillChunks,
  filterMissingBreadthBackfillChunks,
  loadBreadthCandles,
  resolveBinanceMarketContextBackfillWindow,
  shouldBackfillBinanceMarketContextForReplay,
  shouldBackfillBinanceMarketContextForSignals,
} from '../lib/binanceMarketContextBackfill';

describe('loadBreadthCandles', () => {
  it('limits requests and restores the basket order even when the first request finishes last', async () => {
    const symbols = ['SOL', 'ETH', 'BNB', 'XRP', 'ADA', 'LINK'];
    const started: string[] = [];
    const finished: string[] = [];
    let active = 0;
    let peak = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const result = await loadBreadthCandles(symbols, async (symbol) => {
      started.push(symbol);
      peak = Math.max(peak, ++active);
      await (symbol === 'SOL' ? gate : Promise.resolve());
      if (symbol === 'LINK') releaseFirst();
      finished.push(symbol);
      active -= 1;
      return symbol === 'ADA'
        ? []
        : [
            {
              dt: symbol,
              timestamp: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1,
              turnover: 1,
            },
          ];
    });
    expect(peak).toBe(4);
    expect(started).toEqual(symbols);
    expect(finished.at(-1)).toBe('SOL');
    expect(Object.keys(result)).toEqual(symbols);
    expect(Object.values(result).map((rows) => rows[0]?.dt)).toEqual([
      'SOL',
      'ETH',
      'BNB',
      'XRP',
      undefined,
      'LINK',
    ]);
  });

  it('drains in-flight requests and rejects without scheduling another ticker', async () => {
    const failure = new Error('Binance unavailable');
    const completed: string[] = [];
    await expect(
      loadBreadthCandles(['A', 'B', 'C', 'D', 'E'], async (symbol) => {
        if (symbol === 'A') throw failure;
        await new Promise((resolve) => setTimeout(resolve, 0));
        completed.push(symbol);
        return [];
      }),
    ).rejects.toBe(failure);
    expect(completed).toEqual(['B', 'C', 'D']);
  });
});

describe('resolveBinanceMarketContextBackfillWindow', () => {
  it('uses explicit preload start for both trade flow and breadth windows', () => {
    const startMs = Date.parse('2026-04-01T00:00:00.000Z');
    const endMs = Date.parse('2026-04-02T00:00:00.000Z');
    const preloadStartMs = Date.parse('2026-02-01T00:00:00.000Z');

    expect(
      resolveBinanceMarketContextBackfillWindow({
        startMs,
        endMs,
        preloadStartMs,
      }),
    ).toEqual({
      breadthStartMs: preloadStartMs,
      tradeFlowStartMs: preloadStartMs,
      endMs,
    });
  });

  it('falls back to short breadth lookback when no preload start is provided', () => {
    const startMs = Date.parse('2026-04-01T00:00:00.000Z');
    const endMs = Date.parse('2026-04-02T00:00:00.000Z');

    expect(
      resolveBinanceMarketContextBackfillWindow({
        startMs,
        endMs,
      }),
    ).toEqual({
      breadthStartMs: startMs - 3 * 86_400_000,
      tradeFlowStartMs: startMs,
      endMs,
    });
  });
});

describe('buildBreadthBackfillChunks', () => {
  it('splits long breadth backfills into bounded windows with warmup', () => {
    const day = 86_400_000;
    const chunks = buildBreadthBackfillChunks({
      startMs: 1_000,
      endMs: 1_000 + day * 5 - 1,
      intervalMs: 900_000,
      chunkDays: 2,
    });

    expect(chunks).toEqual([
      {
        startMs: 1_000,
        endMs: 1_000 + day * 2 - 1,
        fetchStartMs: 1_000,
      },
      {
        startMs: 1_000 + day * 2,
        endMs: 1_000 + day * 4 - 1,
        fetchStartMs: 1_000,
      },
      {
        startMs: 1_000 + day * 4,
        endMs: 1_000 + day * 5 - 1,
        fetchStartMs: 1_000 + day * 2,
      },
    ]);
  });
});

describe('filterMissingBreadthBackfillChunks', () => {
  it('skips breadth chunks already covered in Timescale', () => {
    const chunks = [
      {
        startMs: 1_000,
        endMs: 1_000 + 86_400_000 - 1,
        fetchStartMs: 1_000,
      },
      {
        startMs: 1_000 + 86_400_000,
        endMs: 1_000 + 86_400_000 * 2 - 1,
        fetchStartMs: 1_000,
      },
    ];

    expect(
      filterMissingBreadthBackfillChunks({
        chunks,
        coverage: {
          firstMs: 1_000,
          lastMs: 1_000 + 86_400_000 - 1,
          rows: 96,
        },
        intervalMs: 900_000,
      }),
    ).toEqual([chunks[1]]);
  });
});

describe('buildTradeFlowBackfillChunks', () => {
  it('splits long trade-flow backfills into bounded windows', () => {
    const day = 86_400_000;
    const chunks = buildTradeFlowBackfillChunks({
      startMs: 1_000,
      endMs: 1_000 + day * 5 - 1,
      intervalMs: 900_000,
      chunkDays: 2,
    });

    expect(chunks).toEqual([
      {
        startMs: 1_000,
        endMs: 1_000 + day * 2 - 1,
      },
      {
        startMs: 1_000 + day * 2,
        endMs: 1_000 + day * 4 - 1,
      },
      {
        startMs: 1_000 + day * 4,
        endMs: 1_000 + day * 5 - 1,
      },
    ]);
  });
});

describe('shouldBackfillBinanceMarketContextForReplay', () => {
  const originalEnabled = process.env.BINANCE_MARKET_CONTEXT_BACKFILL_ENABLED;

  beforeEach(() => {
    delete process.env.BINANCE_MARKET_CONTEXT_BACKFILL_ENABLED;
  });

  afterAll(() => {
    if (originalEnabled === undefined) {
      delete process.env.BINANCE_MARKET_CONTEXT_BACKFILL_ENABLED;
    } else {
      process.env.BINANCE_MARKET_CONTEXT_BACKFILL_ENABLED = originalEnabled;
    }
  });

  it('uses the same cache-only default as signals', () => {
    expect(
      shouldBackfillBinanceMarketContextForReplay({ cacheOnly: false }),
    ).toBe(shouldBackfillBinanceMarketContextForSignals({ cacheOnly: false }));

    expect(
      shouldBackfillBinanceMarketContextForReplay({ cacheOnly: true }),
    ).toBe(shouldBackfillBinanceMarketContextForSignals({ cacheOnly: true }));
  });

  it('can be disabled explicitly by env flag', () => {
    process.env.BINANCE_MARKET_CONTEXT_BACKFILL_ENABLED = 'false';

    expect(
      shouldBackfillBinanceMarketContextForReplay({ cacheOnly: false }),
    ).toBe(false);
  });
});
