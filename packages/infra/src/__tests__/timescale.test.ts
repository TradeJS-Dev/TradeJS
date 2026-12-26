jest.mock('@tradejs/infra/logger', () => ({
  logger: { warn: jest.fn() },
}));

describe('timescale candle helpers', () => {
  afterEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    jest.restoreAllMocks();
    delete process.env.PG_POOL_MAX;
    delete process.env.PG_CONNECTION_TIMEOUT_MS;
    delete process.env.MARKET_CONTEXT_SQL_TIMEOUT_MS;
    delete process.env.TRADEJS_TIMESCALE_READ_ONLY;
    delete (global as typeof globalThis & { __pgPool__?: unknown }).__pgPool__;
  });

  it('reads bounded candle batches on one read-only snapshot and releases on early return', async () => {
    const release = jest.fn();
    const query = jest.fn(async (_sql: string, _params?: unknown[]) => ({
      rows: [{ symbol: 'BTCUSDT' }],
    }));
    const connect = jest.fn(async () => ({ query, release }));
    jest.doMock('pg', () => ({ Pool: jest.fn(() => ({ connect })) }));
    const { readMarketCandleBatches } = await import(
      '@tradejs/infra/timescale/candles'
    );
    const rows = readMarketCandleBatches('bybit', ['BTCUSDT'], 15, 0, 1800000);
    expect((await rows.next()).value).toEqual([{ symbol: 'BTCUSDT' }]);
    await rows.return(undefined);
    expect(query).toHaveBeenCalledWith(
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY',
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ts<to_timestamp'),
      ['bybit', ['BTCUSDT'], 15, 0, 1800000],
    );
    expect(query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(release).toHaveBeenCalledTimes(1);
    await expect(
      readMarketCandleBatches('bybit', [], 15, 0, 1).next(),
    ).rejects.toThrow('range');
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('normalizes provider and symbol in toRows', async () => {
    const { toRows } = await import('@tradejs/infra/timescale/candles');

    const rows = toRows(' Binance ', 'btcusdt', 15, [
      {
        timestamp: 1_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
        dt: '1970-01-01T00:00:01.000Z',
      },
    ]);

    expect(rows).toEqual([
      {
        provider: 'binance',
        symbol: 'BTCUSDT',
        interval: 15,
        ts: new Date(1_000),
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
        takerBuyBaseVolume: null,
        takerBuyQuoteVolume: null,
        takerSellBaseVolume: null,
        takerSellQuoteVolume: null,
      },
    ]);
  });

  it('preserves Binance taker volume fields in toRows', async () => {
    const { toRows } = await import('@tradejs/infra/timescale/candles');

    const rows = toRows('binance', 'ETHUSDT', 15, [
      {
        timestamp: 1_000,
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
        takerBuyBaseVolume: 7,
        takerBuyQuoteVolume: 14,
        takerSellBaseVolume: 3,
        takerSellQuoteVolume: 6,
        dt: '1970-01-01T00:00:01.000Z',
      },
    ]);

    expect(rows[0]).toMatchObject({
      takerBuyBaseVolume: 7,
      takerBuyQuoteVolume: 14,
      takerSellBaseVolume: 3,
      takerSellQuoteVolume: 6,
    });
  });

  it('throws when provider is empty in toRows', async () => {
    const { toRows } = await import('@tradejs/infra/timescale/candles');

    expect(() => toRows('  ', 'BTCUSDT', 15, [])).toThrow(
      'Candle provider is required',
    );
  });

  it('initializes one series index using the primary key without recreating the descending copy', async () => {
    const query = jest.fn(async (_sql: string) => ({ rows: [] }));
    jest.doMock('pg', () => ({ Pool: jest.fn(() => ({ query })) }));
    const { getCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );
    await getCandlesRange('bybit', 'BTCUSDT', 15, 1_000, 2_000);
    const statements = query.mock.calls.map(([sql]) => sql).join('\n');
    expect(statements).toContain(
      'PRIMARY KEY (provider, symbol, interval, ts)',
    );
    expect(statements).not.toContain('candles_provider_symbol_interval_ts_idx');
  });

  it('verifies candles without schema DDL in read-only replay mode', async () => {
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    const query = jest.fn((sql: string) => {
      if (sql.includes('to_regclass')) {
        return Promise.resolve({ rows: [{ tableName: 'candles' }] });
      }
      if (sql.includes('FROM candles')) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({ query })),
    }));

    const { getCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );
    await expect(
      getCandlesRange('bybit', 'BTCUSDT', 15, 1_000, 2_000),
    ).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringMatching(/CREATE|ALTER/i),
      expect.anything(),
    );
  });

  it('reads native candle timestamps without copying rows and preserves the date-row API', async () => {
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    const rows = [
      {
        timestamp: 1234,
        symbol: 'BTCUSDT',
        interval: 15,
        open: 1.25,
        high: 2,
        low: 1,
        close: 1.5,
        volume: 0,
        turnover: null,
        takerBuyBaseVolume: null,
        takerBuyQuoteVolume: 0,
        takerSellBaseVolume: 1.125,
        takerSellQuoteVolume: null,
      },
    ];
    const query = jest.fn(async (sql: string) => ({
      rows: sql.includes('to_regclass') ? [{ tableName: 'candles' }] : rows,
    }));
    jest.doMock('pg', () => ({ Pool: jest.fn(() => ({ query })) }));
    const { getKlineCandlesRange, getCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );
    await expect(
      getKlineCandlesRange(' ByBit ', 'btcusdt', 15, 1000, 2000),
    ).resolves.toBe(rows);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'floor(extract(epoch from ts)*1000)::double precision AS timestamp, symbol, interval',
      ),
      ['bybit', 'BTCUSDT', 15, 1000, 2000],
    );
    expect(query).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /ts >= to_timestamp[\s\S]*ts <= to_timestamp[\s\S]*ORDER BY ts ASC/,
      ),
      ['bybit', 'BTCUSDT', 15, 1000, 2000],
    );
    await getCandlesRange('bybit', 'BTCUSDT', 15, 1000, 2000);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('SELECT symbol, interval, ts,'),
      ['bybit', 'BTCUSDT', 15, 1000, 2000],
    );
  });

  it('uses provider in upsert conflict key and query params', async () => {
    const client = {
      query: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(client);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await upsertCandles([
      {
        provider: 'Coinbase',
        symbol: 'btcusdt',
        interval: 15,
        ts: new Date(1_000),
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
        volume: 10,
        turnover: 20,
        takerBuyBaseVolume: 7,
        takerBuyQuoteVolume: 14,
        takerSellBaseVolume: 3,
        takerSellQuoteVolume: 6,
      },
    ]);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(client.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('ON CONFLICT (provider, symbol, interval, ts)'),
      [
        'coinbase',
        'BTCUSDT',
        15,
        new Date(1_000),
        1,
        2,
        0.5,
        1.5,
        10,
        20,
        7,
        14,
        3,
        6,
      ],
    );
    expect(client.query).toHaveBeenNthCalledWith(3, 'COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('locks candle rows in canonical conflict-key order', async () => {
    const client = {
      query: jest.fn().mockResolvedValue(undefined),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(client);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await upsertCandles([
      {
        provider: 'ByBit',
        symbol: 'ethusdt',
        interval: 15,
        ts: new Date(2_000),
        open: 2,
        high: 3,
        low: 1,
        close: 2.5,
      },
      {
        provider: 'bybit',
        symbol: 'BTCUSDT',
        interval: 15,
        ts: new Date(1_000),
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
      },
    ]);

    const params = client.query.mock.calls[1]?.[1] as unknown[];
    expect(params.slice(0, 4)).toEqual([
      'bybit',
      'BTCUSDT',
      15,
      new Date(1_000),
    ]);
    expect(params.slice(14, 18)).toEqual([
      'bybit',
      'ETHUSDT',
      15,
      new Date(2_000),
    ]);
  });

  it('retries the complete candle transaction after PostgreSQL 40P01', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), {
      code: '40P01',
    });
    const firstClient = {
      query: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(deadlock)
        .mockResolvedValueOnce(undefined),
      release: jest.fn(),
    };
    const secondClient = {
      query: jest.fn().mockResolvedValue(undefined),
      release: jest.fn(),
    };
    const connect = jest
      .fn()
      .mockResolvedValueOnce(firstClient)
      .mockResolvedValueOnce(secondClient);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await upsertCandles([
      {
        provider: 'bybit',
        symbol: 'BTCUSDT',
        interval: 15,
        ts: new Date(1_000),
        open: 1,
        high: 2,
        low: 0.5,
        close: 1.5,
      },
    ]);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(firstClient.query).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(firstClient.query).toHaveBeenNthCalledWith(3, 'ROLLBACK');
    expect(firstClient.release).toHaveBeenCalledTimes(1);
    expect(secondClient.query).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(secondClient.query).toHaveBeenNthCalledWith(3, 'COMMIT');
    expect(secondClient.query.mock.calls[1]).toEqual(
      firstClient.query.mock.calls[1],
    );
    expect(secondClient.release).toHaveBeenCalledTimes(1);
  });

  it('does not retry candle transactions for other PostgreSQL errors', async () => {
    const failure = Object.assign(new Error('connection failure'), {
      code: '08006',
    });
    const client = {
      query: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce(undefined),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(client);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await expect(
      upsertCandles([
        {
          provider: 'bybit',
          symbol: 'BTCUSDT',
          interval: 15,
          ts: new Date(1_000),
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.5,
        },
      ]),
    ).rejects.toBe(failure);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenNthCalledWith(3, 'ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('stops retrying 40P01 after three complete transactions', async () => {
    const deadlock = Object.assign(new Error('deadlock detected'), {
      code: '40P01',
    });
    const clients = Array.from({ length: 3 }, () => ({
      query: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(deadlock)
        .mockResolvedValueOnce(undefined),
      release: jest.fn(),
    }));
    const connect = jest
      .fn()
      .mockResolvedValueOnce(clients[0])
      .mockResolvedValueOnce(clients[1])
      .mockResolvedValueOnce(clients[2]);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await expect(
      upsertCandles([
        {
          provider: 'bybit',
          symbol: 'BTCUSDT',
          interval: 15,
          ts: new Date(1_000),
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.5,
        },
      ]),
    ).rejects.toBe(deadlock);

    expect(connect).toHaveBeenCalledTimes(3);
    for (const client of clients) {
      expect(client.query).toHaveBeenNthCalledWith(3, 'ROLLBACK');
      expect(client.release).toHaveBeenCalledTimes(1);
    }
  });

  it('preserves the write error when rollback also fails', async () => {
    const writeFailure = Object.assign(new Error('write failed'), {
      code: '08006',
    });
    const rollbackFailure = new Error('rollback failed');
    const client = {
      query: jest
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(writeFailure)
        .mockRejectedValueOnce(rollbackFailure),
      release: jest.fn(),
    };
    const connect = jest.fn().mockResolvedValue(client);

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect,
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { upsertCandles } = await import('@tradejs/infra/timescale/candles');

    await expect(
      upsertCandles([
        {
          provider: 'bybit',
          symbol: 'BTCUSDT',
          interval: 15,
          ts: new Date(1_000),
          open: 1,
          high: 2,
          low: 0.5,
          close: 1.5,
        },
      ]),
    ).rejects.toBe(writeFailure);

    expect(connect).toHaveBeenCalledTimes(1);
    expect(client.query).toHaveBeenNthCalledWith(3, 'ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('closes singleton pool so one-shot CLI commands can exit', async () => {
    const end = jest.fn().mockResolvedValue(undefined);
    const query = jest.fn().mockResolvedValue({ rows: [] });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn(),
        query,
        end,
      })),
    }));

    const { closeTimescalePool } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );

    await getCandlesRange('ByBit', 'btcusdt', 15, 1_000, 2_000);
    await closeTimescalePool();
    await closeTimescalePool();

    expect(end).toHaveBeenCalledTimes(1);
    expect(
      (global as typeof globalThis & { __pgPool__?: unknown }).__pgPool__,
    ).toBeUndefined();
  });

  it('uses configurable pool size and a longer connection timeout', async () => {
    process.env.PG_POOL_MAX = '17';
    process.env.PG_CONNECTION_TIMEOUT_MS = '45000';

    const query = jest.fn().mockResolvedValue({ rows: [] });
    const Pool = jest.fn().mockImplementation(() => ({
      connect: jest.fn(),
      query,
      end: jest.fn(),
    }));

    jest.doMock('pg', () => ({ Pool }));

    const { getCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );

    await getCandlesRange('ByBit', 'btcusdt', 15, 1_000, 2_000);

    expect(Pool).toHaveBeenCalledWith(
      expect.objectContaining({
        max: 17,
        connectionTimeoutMillis: 45_000,
      }),
    );
  });

  it('scopes candle reads and deletes by provider', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('pg_advisory_lock')) return { rows: [] };
      if (sql.includes('ALTER TABLE candles')) return { rows: [] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [] };
      if (sql.includes('diff_seconds')) {
        return {
          rows: [
            {
              ts: new Date(2_000),
              prev_ts: new Date(1_000),
              diff_seconds: 120,
            },
          ],
        };
      }
      if (sql.includes('SELECT symbol, interval, ts')) {
        return { rows: [{ ts: new Date(1_000) }] };
      }
      if (sql.includes('ORDER BY ts ASC')) return { rows: [{ ms: '1000' }] };
      if (sql.includes('ORDER BY ts DESC')) return { rows: [{ ms: '2000' }] };
      if (sql.includes('DELETE FROM candles')) return { rows: [] };
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const { getCandlesRange, getDataEdges, deleteCandles, findContinuityGap } =
      await import('@tradejs/infra/timescale/candles');

    await getCandlesRange('ByBit', 'btcusdt', 15, 1_000, 2_000);
    await expect(getDataEdges('ByBit', 'btcusdt', 15)).resolves.toEqual({
      min: 1_000,
      max: 2_000,
    });
    await deleteCandles('ByBit', 'btcusdt', 15);
    await expect(findContinuityGap('ByBit', 'btcusdt', 2)).resolves.toEqual({
      ts: 2_000,
      prevTs: 1_000,
      diffSeconds: 120,
    });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE provider = $1 AND symbol = $2 AND interval = $3',
      ),
      ['bybit', 'BTCUSDT', 15, 1_000, 2_000],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE provider=$1 AND symbol=$2 AND interval=$3',
      ),
      ['bybit', 'BTCUSDT', 15],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE provider=$1 AND symbol=$2 AND interval=$3',
      ),
      ['bybit', 'BTCUSDT', 15],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM candles'),
      ['bybit', 'BTCUSDT', 15],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE provider = $1 AND symbol = $2 AND interval = $3',
      ),
      ['bybit', 'BTCUSDT', 2, 120],
    );
  });

  it('loads candle edges for a symbol batch using normalized provider and symbols', async () => {
    const query = jest.fn().mockResolvedValue({
      rows: [
        { symbol: 'BTCUSDT', min_ms: '1000', max_ms: '2000' },
        { symbol: 'ETHUSDT', min_ms: null, max_ms: null },
      ],
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const { getDataEdgesForSymbols } = await import(
      '@tradejs/infra/timescale/candles'
    );

    const result = await getDataEdgesForSymbols(
      ' ByBit ',
      ['btcusdt', 'ETHUSDT', 'BTCUSDT'],
      5,
    );

    expect(result.get('BTCUSDT')).toEqual({ min: 1_000, max: 2_000 });
    expect(result.get('ETHUSDT')).toEqual({});
    expect(query).toHaveBeenCalledWith(expect.stringContaining('unnest'), [
      'bybit',
      ['BTCUSDT', 'ETHUSDT'],
      5,
    ]);
    const sqlCalls = query.mock.calls.map(([sql]) => String(sql));
    expect(
      sqlCalls.findIndex((sql) =>
        sql.includes('CREATE TABLE IF NOT EXISTS candles'),
      ),
    ).toBeLessThan(sqlCalls.findIndex((sql) => sql.includes('unnest')));
  });

  it('reads exact coverage runs for one contract through the last closed candle', async () => {
    const start = Date.UTC(2026, 8, 1);
    const step = 15 * 60_000;
    jest.spyOn(Date, 'now').mockReturnValue(start + 3 * step + 1_000);
    const rows = [
      { start, end: start + step },
      { start: start + 2 * step, end: start + 3 * step },
    ];
    const query = jest.fn().mockResolvedValue({ rows });
    const release = jest.fn();
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release }),
      })),
    }));
    const { readCandleCoverageRuns } = await import(
      '@tradejs/infra/timescale/candles'
    );

    await expect(
      readCandleCoverageRuns(
        ' ByBit ',
        ' testusdt ',
        15,
        start + 1,
        start + 4 * step,
      ),
    ).resolves.toEqual(rows);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'WHERE provider = $1 AND symbol = $2 AND interval = $3',
      ),
      [
        'bybit',
        'TESTUSDT',
        15,
        new Date(start),
        new Date(start + 3 * step),
        step,
      ],
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each([
    [180, 180],
    [365, 365],
    [366, 365],
  ])(
    'queries %i days of derivatives history up to one year',
    async (days, expectedDays) => {
      const query = jest.fn().mockResolvedValue({ rows: [] });
      jest.doMock('pg', () => ({ Pool: jest.fn(() => ({ query })) }));
      const { getDerivativesSummary } = await import(
        '@tradejs/infra/timescale/derivatives'
      );

      const summary = await getDerivativesSummary(days * 24, 200, ['BTCUSDT']);

      expect(summary.hours).toBe(expectedDays * 24);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('FROM derivatives_market'),
        [String(expectedDays * 24), 200, ['BTCUSDT']],
      );
    },
  );

  it('stores and reads derivatives backfill coverage markers', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('FROM derivatives_backfill_coverage')) {
        return {
          rows: [
            {
              symbol: 'BTCUSDT',
              interval: '1h',
              from_ms: '1000',
              to_ms: '2000',
              rows_count: '0',
            },
          ],
        };
      }
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const {
      getDerivativesBackfillCoverage,
      upsertDerivativesBackfillCoverage,
    } = await import('@tradejs/infra/timescale/derivatives');

    await upsertDerivativesBackfillCoverage([
      {
        source: 'Coinalyze',
        symbol: 'btcusdt',
        interval: '1h',
        fromMs: 1_000,
        toMs: 2_000,
        rowsCount: 0,
      },
    ]);

    await expect(
      getDerivativesBackfillCoverage({
        source: 'coinalyze',
        symbols: ['btcusdt'],
        interval: '1h',
        fromMs: 1_000,
        toMs: 2_000,
      }),
    ).resolves.toEqual([
      {
        symbol: 'BTCUSDT',
        interval: '1h',
        fromMs: 1_000,
        toMs: 2_000,
        rowsCount: 0,
      },
    ]);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO derivatives_backfill_coverage'),
      ['coinalyze', 'BTCUSDT', '1h', new Date(1_000), new Date(2_000), 0],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM derivatives_backfill_coverage'),
      ['coinalyze', ['BTCUSDT'], '1h', 1_000, 2_000],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AND from_ts <= to_timestamp($5/1000.0)'),
      ['coinalyze', ['BTCUSDT'], '1h', 1_000, 2_000],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AND to_ts >= to_timestamp($4/1000.0)'),
      ['coinalyze', ['BTCUSDT'], '1h', 1_000, 2_000],
    );
  });

  it('fills only unknown liquidations and records metric-level coverage atomically', async () => {
    const client = {
      query: jest.fn(async (sql: string) =>
        sql.includes('SELECT COUNT(*)::integer AS count')
          ? { rows: [{ count: 2 }], rowCount: 1 }
          : { rows: [], rowCount: 0 },
      ),
      release: jest.fn(),
    };
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('FROM derivatives_metric_coverage')) {
        return {
          rows: [
            {
              symbol: 'BTCUSDT',
              interval: '15m',
              from_ms: '1000',
              to_ms: '2000',
              event_rows_count: '3',
              zero_rows_count: '2',
            },
          ],
        };
      }
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(client),
        query,
      })),
    }));

    const { applyDerivativesMetricCoverage, getDerivativesMetricCoverage } =
      await import('@tradejs/infra/timescale/derivatives');

    await expect(
      applyDerivativesMetricCoverage([
        {
          source: 'Coinalyze',
          metric: 'liquidation',
          symbol: 'btcusdt',
          interval: '15m',
          fromMs: 1_000,
          toMs: 2_000,
          eventRowsCount: 3,
        },
      ]),
    ).resolves.toEqual([{ symbol: 'BTCUSDT', zeroRowsCount: 2 }]);

    await expect(
      getDerivativesMetricCoverage({
        source: 'coinalyze',
        metric: 'liquidation',
        symbols: ['btcusdt'],
        interval: '15m',
        fromMs: 1_000,
        toMs: 2_000,
      }),
    ).resolves.toEqual([
      {
        symbol: 'BTCUSDT',
        interval: '15m',
        fromMs: 1_000,
        toMs: 2_000,
        eventRowsCount: 3,
        zeroRowsCount: 2,
      },
    ]);

    expect(client.query).toHaveBeenNthCalledWith(1, 'BEGIN');
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('AND liq_long IS NULL'),
      ['BTCUSDT', '15m', 1_000, 2_000],
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO derivatives_metric_coverage'),
      [
        'coinalyze',
        'liquidation',
        'BTCUSDT',
        '15m',
        new Date(1_000),
        new Date(2_000),
        3,
        2,
      ],
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM derivatives_metric_coverage'),
      ['coinalyze', 'liquidation', ['BTCUSDT'], '15m', 1_000, 2_000],
    );
  });

  it('upserts Binance market feature rows into compact tables', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const { upsertMarketBreadthRows, upsertMarketTradeFlowRows } = await import(
      '@tradejs/infra/timescale/marketContext'
    );

    await upsertMarketTradeFlowRows([
      {
        symbol: 'BTCUSDT',
        interval: '1m',
        ts: new Date(1_000),
        trades: 2,
        buyBaseVolume: 3,
        sellBaseVolume: 1,
        buyQuoteVolume: 300,
        sellQuoteVolume: 100,
        netBaseDelta: 2,
        netQuoteDelta: 200,
        buyPressurePct: 0.75,
        source: 'binance_agg_trades',
      },
    ]);
    await upsertMarketBreadthRows([
      {
        universe: 'top30_usdt',
        interval: '15m',
        ts: new Date(3_000),
        symbolsCount: 30,
        advancers: 20,
        decliners: 8,
        unchanged: 2,
        advanceDeclineRatio: 2.5,
        pctAboveMa20: 0.6,
        pctAboveMa50: 0.5,
        equalWeightedReturn: 0.01,
        volumeWeightedReturn: 0.02,
        dispersion: 0.03,
        source: 'binance_klines',
      },
    ]);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO market_trade_flow'),
      expect.arrayContaining(['BTCUSDT', '1m', new Date(1_000), 2]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO market_breadth'),
      expect.arrayContaining(['top30_usdt', '15m', new Date(3_000), 30]),
    );
  });

  it('chunks large Binance market breadth upserts below the pg bind limit', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const { upsertMarketBreadthRows } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    const rows = Array.from({ length: 2_200 }, (_, index) => ({
      universe: 'top30_usdt',
      interval: '15m' as const,
      ts: new Date(3_000 + index * 60_000),
      symbolsCount: 30,
      advancers: 20,
      decliners: 8,
      unchanged: 2,
      advanceDeclineRatio: 2.5,
      pctAboveMa20: 0.6,
      pctAboveMa50: 0.5,
      equalWeightedReturn: 0.01,
      volumeWeightedReturn: 0.02,
      dispersion: 0.03,
      source: 'binance_klines' as const,
    }));

    await upsertMarketBreadthRows(rows);

    const insertCalls = query.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO market_breadth'),
    );
    expect(insertCalls).toHaveLength(3);
    for (const [, params] of insertCalls) {
      expect((params as unknown[]).length).toBeLessThanOrEqual(30_000);
    }
  });

  it('stores and reads CoinMarketCap aggregate context rows', async () => {
    const atMs = 10_000;
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      if (
        sql.includes('FROM market_cmc_exchange_liquidity_context') &&
        sql.includes("interval '24 hours'")
      ) {
        return { rows: [{ totalVolumeUsd: '80' }] };
      }
      if (
        sql.includes('FROM market_cmc_index_context') &&
        sql.includes("interval '24 hours'")
      ) {
        return {
          rows: [{ value: params?.[1] === 'cmc20' ? '195' : '90' }],
        };
      }
      if (
        sql.includes('FROM market_cmc_index_context') &&
        sql.includes('GROUP BY index_slug')
      ) {
        return {
          rows: [
            {
              index_slug: 'cmc100',
              first_ms: '1000',
              last_ms: '9000',
              rows: '2',
            },
            {
              index_slug: 'cmc20',
              first_ms: '1000',
              last_ms: '9000',
              rows: '2',
            },
          ],
        };
      }
      if (sql.includes('FROM market_context_backfill_coverage')) {
        return {
          rows: [
            {
              source: 'coinmarketcap_fear_greed',
              scope: 'all',
              interval: '1d',
              from_ms: '1000',
              to_ms: '2000',
              rows_count: '1',
              checked_at_ms: '2500',
            },
          ],
        };
      }
      if (
        sql.includes('FROM market_cmc_fear_greed_context') &&
        sql.includes("interval '7 days'")
      ) {
        return { rows: [{ value: 30 }] };
      }
      if (
        sql.includes('FROM market_cmc_fear_greed_context') &&
        sql.includes("interval '24 hours'")
      ) {
        return { rows: [{ value: 35 }] };
      }
      if (sql.includes('FROM market_cmc_fear_greed_context')) {
        return {
          rows: [
            {
              source: 'coinmarketcap_fear_greed',
              interval: '1d',
              ts: new Date(9_500),
              value: 42,
              classification: 'Fear',
              sentimentRegime: 'risk_off',
            },
          ],
        };
      }
      if (sql.includes('FROM market_cmc_index_context')) {
        return {
          rows: [
            {
              source: 'coinmarketcap_index',
              indexSlug: 'cmc100',
              interval: '1d',
              ts: new Date(9_000),
              value: 100,
              constituentsCount: 2,
              topConstituentSymbol: 'BTC',
              topConstituentWeightPct: 64.2,
              constituents: [{ symbol: 'BTC', weightPct: 64.2 }],
            },
            {
              source: 'coinmarketcap_index',
              indexSlug: 'cmc20',
              interval: '1d',
              ts: new Date(9_500),
              value: 200,
              constituentsCount: 2,
              topConstituentSymbol: 'BTC',
              topConstituentWeightPct: 72.4,
              constituents: [{ symbol: 'BTC', weightPct: 72.4 }],
            },
          ],
        };
      }
      if (sql.includes('FROM market_cmc_exchange_liquidity_context')) {
        return {
          rows: [
            {
              source: 'coinmarketcap_exchange_liquidity',
              interval: '1d',
              ts: new Date(9_000),
              exchangesCount: 5,
              totalVolumeUsd: '100',
              binanceVolumeUsd: '45',
              binanceVolumeShare: '0.45',
              topExchangeVolumeShare: '0.45',
              liquidityRegime: 'balanced',
            },
          ],
        };
      }
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const {
      getLatestMarketGlobalContext,
      getLatestMarketCmcExchangeLiquidityContext,
      getLatestMarketCmcFearGreedContext,
      getLatestMarketCmcIndexContexts,
      getMarketCmcIndexContextCoverage,
      getMarketContextBackfillCoverage,
      upsertMarketCmcExchangeLiquidityContextRows,
      upsertMarketCmcFearGreedContextRows,
      upsertMarketCmcIndexContextRows,
      upsertMarketContextBackfillCoverage,
    } = await import('@tradejs/infra/timescale/marketContext');

    await getLatestMarketGlobalContext({
      source: 'coinmarketcap_global',
      atMs,
      maxAgeMs: 2_000,
    });

    await upsertMarketCmcExchangeLiquidityContextRows([
      {
        source: 'coinmarketcap_exchange_liquidity',
        interval: '1d',
        ts: new Date(9_000),
        exchangesCount: 5,
        totalVolumeUsd: 100,
        binanceVolumeUsd: 45,
        binanceVolumeShare: 0.45,
        topExchangeVolumeShare: 0.45,
        liquidityRegime: 'balanced',
      },
    ]);
    await upsertMarketCmcFearGreedContextRows([
      {
        source: 'coinmarketcap_fear_greed',
        interval: '1d',
        ts: new Date(9_500),
        value: 42,
        classification: 'Fear',
        sentimentRegime: 'risk_off',
      },
    ]);
    await upsertMarketCmcIndexContextRows([
      {
        source: 'coinmarketcap_index',
        indexSlug: 'cmc100',
        interval: '1d',
        ts: new Date(9_000),
        value: 100,
        constituentsCount: 1,
        topConstituentSymbol: 'BTC',
        topConstituentWeightPct: 64.2,
        constituents: [{ symbol: 'BTC', weightPct: 64.2 }],
      },
    ]);
    await upsertMarketContextBackfillCoverage([
      {
        source: 'coinmarketcap_fear_greed',
        scope: 'all',
        interval: '1d',
        fromMs: 1_000,
        toMs: 2_000,
        rowsCount: 1,
      },
    ]);

    await expect(
      getLatestMarketCmcExchangeLiquidityContext({
        source: 'coinmarketcap_exchange_liquidity',
        interval: '1d',
        atMs,
        maxAgeMs: 2_000,
      }),
    ).resolves.toMatchObject({
      source: 'coinmarketcap_exchange_liquidity',
      ageMs: 1_000,
      stale: false,
      totalVolumeChange24hPct: 0.25,
    });
    await expect(
      getLatestMarketCmcFearGreedContext({
        source: 'coinmarketcap_fear_greed',
        interval: '1d',
        atMs,
        maxAgeMs: 1_000,
      }),
    ).resolves.toMatchObject({
      source: 'coinmarketcap_fear_greed',
      ageMs: 500,
      stale: false,
      value: 42,
      classification: 'Fear',
      sentimentRegime: 'risk_off',
      valueChange24h: 7,
      valueChange7d: 12,
    });
    const indexRows = await getLatestMarketCmcIndexContexts({
      source: 'coinmarketcap_index',
      indexSlugs: ['cmc100', 'cmc20'],
      interval: '1d',
      atMs,
      maxAgeMs: 2_000,
    });
    expect(indexRows.get('cmc100')).toMatchObject({
      source: 'coinmarketcap_index',
      indexSlug: 'cmc100',
      ageMs: 1_000,
      stale: false,
      value: 100,
      topConstituentSymbol: 'BTC',
      valueChange24hPct: (100 - 90) / 90,
    });
    expect(indexRows.get('cmc20')).toMatchObject({
      source: 'coinmarketcap_index',
      indexSlug: 'cmc20',
      ageMs: 500,
      stale: false,
      value: 200,
      topConstituentSymbol: 'BTC',
      valueChange24hPct: (200 - 195) / 195,
    });
    const causalSelectionQueries = query.mock.calls
      .map(([sql]) => String(sql))
      .filter(
        (sql) =>
          sql.includes('to_timestamp') &&
          (sql.includes('FROM market_cmc_exchange_liquidity_context') ||
            sql.includes('FROM market_cmc_fear_greed_context') ||
            sql.includes('FROM market_cmc_index_context')),
      );
    expect(causalSelectionQueries).toHaveLength(3);
    for (const sql of causalSelectionQueries) {
      expect(sql).toContain('ts + CASE interval');
      expect(sql).toContain("WHEN '1d' THEN interval '1 day'");
      expect(sql).toContain('END <= to_timestamp');
    }
    const globalCausalSelectionQuery = query.mock.calls
      .map(([sql]) => String(sql))
      .find(
        (sql) =>
          sql.includes('FROM market_global_context') &&
          sql.includes('to_timestamp'),
      );
    expect(globalCausalSelectionQuery).toContain(
      "WHEN source = 'coinmarketcap_global' THEN interval '1 day'",
    );
    expect(globalCausalSelectionQuery).toContain('END <= to_timestamp');
    await expect(
      getMarketCmcIndexContextCoverage({
        source: 'coinmarketcap_index',
        indexSlugs: ['cmc100', 'cmc20'],
        interval: '1d',
        startMs: 1_000,
        endMs: 10_000,
      }),
    ).resolves.toEqual(
      new Map([
        ['cmc100', { firstMs: 1_000, lastMs: 9_000, rows: 2 }],
        ['cmc20', { firstMs: 1_000, lastMs: 9_000, rows: 2 }],
      ]),
    );
    await expect(
      getMarketContextBackfillCoverage({
        source: 'coinmarketcap_fear_greed',
        scopes: ['all'],
        interval: '1d',
        fromMs: 1_000,
        toMs: 2_000,
      }),
    ).resolves.toEqual([
      {
        source: 'coinmarketcap_fear_greed',
        scope: 'all',
        interval: '1d',
        fromMs: 1_000,
        toMs: 2_000,
        rowsCount: 1,
        checkedAtMs: 2_500,
      },
    ]);

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'INSERT INTO market_cmc_exchange_liquidity_context',
      ),
      expect.arrayContaining([
        'coinmarketcap_exchange_liquidity',
        '1d',
        new Date(9_000),
      ]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO market_cmc_fear_greed_context'),
      expect.arrayContaining([
        'coinmarketcap_fear_greed',
        '1d',
        new Date(9_500),
        42,
        'Fear',
        'risk_off',
      ]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO market_cmc_index_context'),
      expect.arrayContaining([
        'coinmarketcap_index',
        'cmc100',
        '1d',
        new Date(9_000),
        100,
        1,
        'BTC',
        64.2,
      ]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO market_context_backfill_coverage'),
      expect.arrayContaining([
        'coinmarketcap_fear_greed',
        'all',
        '1d',
        new Date(1_000),
        new Date(2_000),
        1,
      ]),
    );
  });

  it('reads latest Binance market feature rows as-of a timestamp', async () => {
    const atMs = 10_000;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('FROM market_trade_flow')) {
        return {
          rows: [
            {
              symbol: 'BTCUSDT',
              interval: '15m',
              ts: new Date(9_000),
              trades: 3,
              buyBaseVolume: '2',
              sellBaseVolume: '1',
              buyPressurePct: '0.6667',
              source: 'binance_agg_trades',
            },
          ],
        };
      }
      if (sql.includes('FROM market_breadth')) {
        return {
          rows: [
            {
              universe: 'binance_top30_usdt',
              interval: '15m',
              ts: new Date(7_000),
              symbolsCount: 30,
              advancers: 20,
              decliners: 8,
              unchanged: 2,
              equalWeightedReturn: '0.01',
              source: 'binance_klines',
            },
          ],
        };
      }
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));

    const { getLatestMarketBreadth, getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );

    await expect(
      getLatestMarketTradeFlow({
        symbol: 'btcusdt',
        interval: '15m',
        atMs,
        maxAgeMs: 2_000,
      }),
    ).resolves.toMatchObject({
      symbol: 'BTCUSDT',
      ageMs: 1_000,
      stale: false,
      buyPressurePct: '0.6667',
    });
    await expect(
      getLatestMarketBreadth({
        universe: 'binance_top30_usdt',
        interval: '15m',
        atMs,
        maxAgeMs: 5_000,
      }),
    ).resolves.toMatchObject({
      universe: 'binance_top30_usdt',
      ageMs: 3_000,
      stale: false,
      equalWeightedReturn: '0.01',
    });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('ts <= to_timestamp($3/1000.0)'),
      ['BTCUSDT', '15m', atMs],
    );
  });

  it('destroys the checked-out client when a market-context query times out', async () => {
    process.env.MARKET_CONTEXT_SQL_TIMEOUT_MS = '5';
    const release = jest.fn();
    const client = {
      query: jest.fn(() => new Promise(() => undefined)),
      release,
    };
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(client),
        query: jest.fn().mockResolvedValue({ rows: [] }),
      })),
    }));

    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );

    await expect(
      getLatestMarketTradeFlow({
        symbol: 'BTCUSDT',
        interval: '15m',
        atMs: 10_000,
      }),
    ).rejects.toMatchObject({ name: 'TimescaleQueryTimeoutError' });
    expect(release).toHaveBeenCalledWith(expect.any(Error));
  });

  it('destroys the checked-out client when a running query is aborted', async () => {
    const controller = new AbortController();
    let markReadStarted: (() => void) | undefined;
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve;
    });
    const release = jest.fn();
    const clientQuery = jest.fn((sql: string) => {
      if (sql.includes('unnest($1::text[])')) {
        return Promise.resolve({ rows: [] });
      }
      markReadStarted?.();
      return new Promise(() => undefined);
    });
    const client = { query: clientQuery, release };
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue(client),
        query: jest.fn(),
      })),
    }));

    const { configureTimescaleMarketContextSchemaMode } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    configureTimescaleMarketContextSchemaMode('verify');

    const pending = getLatestMarketTradeFlow({
      symbol: 'BTCUSDT',
      interval: '15m',
      atMs: 10_000,
      signal: controller.signal,
    });
    await readStarted;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(release).toHaveBeenLastCalledWith(expect.any(Error));
  });

  it('does not start a market-context SQL statement for an already aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const release = jest.fn();
    const clientQuery = jest.fn((sql: string) =>
      Promise.resolve({
        rows: sql.includes('unnest($1::text[])') ? [] : [{ unexpected: true }],
      }),
    );
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query: clientQuery, release }),
        query: jest.fn(),
      })),
    }));

    const { configureTimescaleMarketContextSchemaMode } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    configureTimescaleMarketContextSchemaMode('verify');

    await expect(
      getLatestMarketTradeFlow({
        symbol: 'BTCUSDT',
        interval: '15m',
        atMs: 10_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(clientQuery).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenLastCalledWith(expect.any(Error));
  });

  it('reports missing tables in worker verify mode before reading data', async () => {
    const clientQuery = jest.fn((sql: string) =>
      Promise.resolve({
        rows: sql.includes('unnest($1::text[])')
          ? [{ tableName: 'market_breadth' }]
          : [],
      }),
    );
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({
          query: clientQuery,
          release: jest.fn(),
        }),
        query: jest.fn(),
      })),
    }));

    const { configureTimescaleMarketContextSchemaMode } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    configureTimescaleMarketContextSchemaMode('verify');

    await expect(
      getLatestMarketTradeFlow({
        symbol: 'BTCUSDT',
        interval: '15m',
        atMs: 10_000,
      }),
    ).rejects.toThrow(
      'Timescale binance schema is not prepared; missing: market_breadth',
    );
    expect(clientQuery).toHaveBeenCalledTimes(1);
  });

  it('verifies each worker schema only once per process', async () => {
    const clientQuery = jest.fn().mockResolvedValue({ rows: [] });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({
          query: clientQuery,
          release: jest.fn(),
        }),
        query: jest.fn(),
      })),
    }));

    const { configureTimescaleMarketContextSchemaMode } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    configureTimescaleMarketContextSchemaMode('verify');

    await getLatestMarketTradeFlow({
      symbol: 'BTCUSDT',
      interval: '15m',
      atMs: 10_000,
    });
    await getLatestMarketTradeFlow({
      symbol: 'ETHUSDT',
      interval: '15m',
      atMs: 20_000,
    });

    expect(
      clientQuery.mock.calls.filter(([sql]) =>
        String(sql).includes('unnest($1::text[])'),
      ),
    ).toHaveLength(1);
  });

  it('keeps worker-style market-context reads free of schema DDL', async () => {
    const poolQuery = jest.fn();
    const clientQuery = jest
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    const connect = jest.fn().mockImplementation(async () => ({
      query: clientQuery,
      release: jest.fn(),
    }));
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({ connect, query: poolQuery })),
    }));

    const { configureTimescaleMarketContextSchemaMode } = await import(
      '@tradejs/infra/timescale/client'
    );
    const { getLatestMarketTradeFlow } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    configureTimescaleMarketContextSchemaMode('verify');

    await expect(
      getLatestMarketTradeFlow({
        symbol: 'BTCUSDT',
        interval: '15m',
        atMs: 10_000,
      }),
    ).resolves.toBeNull();
    expect(poolQuery).not.toHaveBeenCalled();
    expect(clientQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('CREATE TABLE'),
      expect.anything(),
    );
  });

  it('defaults market-context schema checks to verify in read-only replay mode', async () => {
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    const poolQuery = jest.fn();
    const clientQuery = jest.fn().mockResolvedValue({ rows: [] });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({
          query: clientQuery,
          release: jest.fn(),
        }),
        query: poolQuery,
      })),
    }));

    const { ensureMarketContextSchemas } = await import(
      '@tradejs/infra/timescale/marketContext'
    );
    await ensureMarketContextSchemas(['binance']);

    expect(clientQuery).toHaveBeenCalledWith(
      expect.stringContaining('unnest($1::text[])'),
      expect.anything(),
    );
    expect(poolQuery).not.toHaveBeenCalled();
  });

  it('upserts idempotent Hyperliquid whale events with snapshot identities', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));
    const { upsertHyperliquidWhaleTradeEvents } = await import(
      '@tradejs/infra/timescale/hyperliquidWhales'
    );
    await upsertHyperliquidWhaleTradeEvents([
      {
        symbol: 'BTC',
        ts: new Date(1_000),
        tid: '7',
        price: 100,
        size: 2,
        notionalUsd: 200,
        buyerAddress: '0x1111111111111111111111111111111111111111',
        sellerAddress: null,
        buyerTracked: true,
        sellerTracked: false,
        buyerStartPosition: 0,
        buyerEndPosition: 2,
        buyerPositionAction: 'open',
        universeFingerprint: 'universe-v1',
        whaleRegistryFingerprint: 'whales-v1',
        source: 'hyperliquid_trades',
      },
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO hyperliquid_whale_trade_events'),
      expect.arrayContaining([
        'BTC',
        new Date(1_000),
        '7',
        'universe-v1',
        'whales-v1',
      ]),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        'buyer_tracked = hyperliquid_whale_trade_events.buyer_tracked OR EXCLUDED.buyer_tracked',
      ),
      expect.any(Array),
    );
  });

  it('aggregates Hyperliquid whale buckets strictly before decision time', async () => {
    const decisionTimeMs = 15 * 60_000;
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('WITH coverage_rows AS')) {
        return {
          rows: [
            {
              symbol: 'BTC',
              as_of_ts: new Date(decisionTimeMs - 60_000),
              coverage_buckets: 15,
              covered_whales: 90,
              expected_whales: 100,
              coverage_pct: '0.9',
              trades: 10,
              whale_sides: 12,
              unique_whales: 4,
              buy_notional_usd: '800',
              sell_notional_usd: '200',
              net_notional_usd: '600',
              buy_share_pct: '0.8',
              position_aware_whale_sides: 12,
              position_aware_pct: '1',
              long_entry_whales: 4,
              short_entry_whales: 1,
              long_exit_whales: 2,
              short_exit_whales: 0,
              long_entry_notional_usd: '700',
              short_entry_notional_usd: '100',
              long_exit_notional_usd: '100',
              short_exit_notional_usd: '0',
              entry_net_notional_usd: '600',
              entry_long_share_pct: '0.875',
              source: 'hyperliquid_trades',
            },
          ],
        };
      }
      return { rows: [] };
    });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));
    const { getHyperliquidWhaleFlowAggregate } = await import(
      '@tradejs/infra/timescale/hyperliquidWhales'
    );
    await expect(
      getHyperliquidWhaleFlowAggregate({
        symbol: 'BTC',
        interval: '15m',
        decisionTimeMs,
        universeFingerprint: 'universe-v1',
        whaleRegistryFingerprint: 'whales-v1',
        maxAgeMs: 60_000,
      }),
    ).resolves.toMatchObject({
      netNotionalUsd: 600,
      buySharePct: 0.8,
      positionAwarePct: 1,
      longEntryWhales: 4,
      shortEntryWhales: 1,
      entryNetNotionalUsd: 600,
      entryLongSharePct: 0.875,
      coveredWhales: 90,
      expectedWhales: 100,
      coveragePct: 0.9,
      ageMs: 0,
      stale: false,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AND ts < to_timestamp($4/1000.0)'),
      ['BTC', 'universe-v1', 'whales-v1', decisionTimeMs, 15 * 60_000, 3],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining(
        '($4::double precision - $5::double precision) / 1000.0',
      ),
      expect.any(Array),
    );
  });

  it('loads reusable Hyperliquid whale coverage and flow series', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('FROM hyperliquid_whale_coverage_1m')) {
        return {
          rows: [
            {
              ts: new Date(60_000),
              covered_whales: 90,
              expected_whales: 100,
              coverage_pct: '0.9',
            },
          ],
        };
      }
      if (sql.includes('FROM hyperliquid_whale_flow')) {
        return {
          rows: [
            {
              ts: new Date(60_000),
              trades: 2,
              whale_sides: 3,
              whale_addresses: ['0x1', '0x2'],
              buy_notional_usd: '800',
              sell_notional_usd: '200',
              position_aware_whale_sides: 3,
              long_entry_whale_addresses: ['0x1'],
              short_entry_whale_addresses: ['0x2'],
              long_exit_whale_addresses: [],
              short_exit_whale_addresses: ['0x1'],
              long_entry_notional_usd: '700',
              short_entry_notional_usd: '100',
              long_exit_notional_usd: '0',
              short_exit_notional_usd: '100',
            },
          ],
        };
      }
      return { rows: [] };
    });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn().mockResolvedValue({ query, release: jest.fn() }),
        query,
      })),
    }));
    const {
      getHyperliquidWhaleCoverageSeriesRows,
      getHyperliquidWhaleFlowSeriesRows,
    } = await import('@tradejs/infra/timescale/hyperliquidWhales');

    await expect(
      getHyperliquidWhaleCoverageSeriesRows({
        fromMs: 0,
        toMs: 120_000,
        universeFingerprint: 'universe-v1',
        whaleRegistryFingerprint: 'whales-v1',
      }),
    ).resolves.toEqual([
      {
        ts: new Date(60_000),
        coveredWhales: 90,
        expectedWhales: 100,
        coveragePct: 0.9,
      },
    ]);
    await expect(
      getHyperliquidWhaleFlowSeriesRows({
        symbol: 'BTC',
        fromMs: 0,
        toMs: 120_000,
        universeFingerprint: 'universe-v1',
        whaleRegistryFingerprint: 'whales-v1',
      }),
    ).resolves.toMatchObject([
      {
        trades: 2,
        whaleSides: 3,
        whaleAddresses: ['0x1', '0x2'],
        positionAwareWhaleSides: 3,
        longEntryWhaleAddresses: ['0x1'],
        shortEntryWhaleAddresses: ['0x2'],
      },
    ]);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('AND data_model_version = $3'),
      ['universe-v1', 'whales-v1', 3, 0, 120_000],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("AND interval = '1m'"),
      ['BTC', 'universe-v1', 'whales-v1', 0, 120_000],
    );
  });

  it('persists and reads per-wallet truncated Hyperliquid coverage', async () => {
    const checkedAt = new Date(2_000);
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('SELECT\n        status')) {
        return {
          rows: [
            {
              status: 'truncated',
              covered_from_ts: new Date(90_000),
              covered_to_ts: new Date(120_000),
              fills_count: 10_000,
              error: null,
              checked_at: checkedAt,
            },
          ],
        };
      }
      return { rows: [] };
    });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({ connect: jest.fn(), query })),
    }));
    const {
      getHyperliquidWhaleWalletCoverage,
      upsertHyperliquidWhaleWalletCoverage,
    } = await import('@tradejs/infra/timescale/hyperliquidWhales');
    const identity = {
      address: '0x1111111111111111111111111111111111111111',
      fromMs: 60_000,
      toMs: 120_000,
      universeFingerprint: 'universe-v1',
      whaleRegistryFingerprint: 'whales-v1',
    };

    await upsertHyperliquidWhaleWalletCoverage({
      ...identity,
      coveredFromMs: 90_000,
      coveredToMs: 120_000,
      status: 'truncated',
      fillsCount: 10_000,
    });
    await expect(getHyperliquidWhaleWalletCoverage(identity)).resolves.toEqual({
      status: 'truncated',
      coveredFromMs: 90_000,
      coveredToMs: 120_000,
      fillsCount: 10_000,
      error: null,
      checkedAt,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO hyperliquid_whale_wallet_coverage'),
      [
        'universe-v1',
        'whales-v1',
        identity.address,
        60_000,
        120_000,
        90_000,
        120_000,
        'truncated',
        10_000,
        null,
        3,
      ],
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM hyperliquid_whale_wallet_coverage'),
      ['universe-v1', 'whales-v1', identity.address, 60_000, 120_000, 3],
    );
  });

  it('materializes one coverage row per minute from wallet ranges', async () => {
    const query = jest.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes('INSERT INTO hyperliquid_whale_coverage_1m')) {
        const fromMs = Number(values?.[2]);
        const toMs = Number(values?.[3]);
        return { rows: [], rowCount: Math.ceil((toMs - fromMs) / 60_000) };
      }
      return { rows: [] };
    });
    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({ connect: jest.fn(), query })),
    }));
    const { rebuildHyperliquidWhaleCoverageRows } = await import(
      '@tradejs/infra/timescale/hyperliquidWhales'
    );
    const progress: unknown[] = [];
    await expect(
      rebuildHyperliquidWhaleCoverageRows({
        fromMs: 60_000,
        toMs: 240_000,
        expectedWhales: 100,
        universeFingerprint: 'universe-v1',
        whaleRegistryFingerprint: 'whales-v1',
        chunkMinutes: 2,
        onProgress: (event) => progress.push(event),
      }),
    ).resolves.toBe(3);
    const coverageCalls = query.mock.calls.filter(([sql]) =>
      sql.includes('INSERT INTO hyperliquid_whale_coverage_1m'),
    );
    expect(coverageCalls).toHaveLength(2);
    expect(coverageCalls[0]).toEqual([
      expect.stringContaining('MAX(range_end) OVER'),
      ['universe-v1', 'whales-v1', 60_000, 180_000, 100, 3],
    ]);
    expect(coverageCalls[1]).toEqual([
      expect.stringContaining('SUM(COALESCE(bucket_deltas.delta, 0)) OVER'),
      ['universe-v1', 'whales-v1', 180_000, 240_000, 100, 3],
    ]);
    expect(String(coverageCalls[0][0])).not.toContain(
      'COUNT(DISTINCT wallets.address)',
    );
    expect(String(coverageCalls[0][0])).not.toContain('RETURNING 1');
    expect(progress).toEqual([
      {
        chunkIndex: 1,
        totalChunks: 2,
        completedBuckets: 2,
        totalBuckets: 3,
        rows: 2,
      },
      {
        chunkIndex: 2,
        totalChunks: 2,
        completedBuckets: 3,
        totalBuckets: 3,
        rows: 3,
      },
    ]);
  });

  it('dry-runs and applies deprecated market context cleanup', async () => {
    const query = jest.fn(async (sql: string, params?: unknown[]) => {
      if (sql === 'SELECT to_regclass($1) AS name') {
        const table = String(params?.[0]);
        return {
          rows: [
            {
              name: [
                'market_order_book_depth',
                'onchain_flow_context',
                'market_global_context',
                'market_reference_asset_context',
                'market_cmc_breadth_context',
                'market_context_backfill_coverage',
              ].includes(table)
                ? table
                : null,
            },
          ],
        };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::int AS rows FROM market_order_book_depth',
        )
      ) {
        return { rows: [{ rows: 2 }] };
      }
      if (
        sql.includes('SELECT COUNT(*)::int AS rows FROM onchain_flow_context')
      ) {
        return { rows: [{ rows: 3 }] };
      }
      if (
        sql.includes('FROM market_global_context') &&
        sql.includes("source = 'coingecko_global'")
      ) {
        return { rows: [{ rows: 4 }] };
      }
      if (
        sql.includes('FROM market_global_context') &&
        sql.includes("source = 'coinmarketcap_global_hourly'")
      ) {
        return { rows: [{ rows: 5 }] };
      }
      if (
        sql.includes('FROM market_reference_asset_context') &&
        sql.includes("interval = '1h'")
      ) {
        return { rows: [{ rows: 6 }] };
      }
      if (
        sql.includes('FROM market_cmc_breadth_context') &&
        sql.includes("source = 'coinmarketcap_market_breadth'")
      ) {
        return { rows: [{ rows: 7 }] };
      }
      if (
        sql.includes('FROM market_context_backfill_coverage') &&
        sql.includes('deprecated_cmc_sources')
      ) {
        return { rows: [{ rows: 8 }] };
      }
      if (
        sql.includes('FROM market_context_backfill_coverage') &&
        sql.includes('coinmarketcap_global_hourly')
      ) {
        return { rows: [{ rows: 8 }] };
      }
      if (
        sql.includes('SELECT COUNT(*)::int AS rows FROM market_global_context')
      ) {
        return { rows: [{ rows: 10 }] };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::int AS rows FROM market_reference_asset_context',
        )
      ) {
        return { rows: [{ rows: 10 }] };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::int AS rows FROM market_cmc_breadth_context',
        )
      ) {
        return { rows: [{ rows: 10 }] };
      }
      if (
        sql.includes(
          'SELECT COUNT(*)::int AS rows FROM market_context_backfill_coverage',
        )
      ) {
        return { rows: [{ rows: 10 }] };
      }
      return { rows: [] };
    });

    jest.doMock('pg', () => ({
      Pool: jest.fn().mockImplementation(() => ({
        connect: jest.fn(),
        query,
      })),
    }));

    const { cleanupDeprecatedMarketContext } = await import(
      '@tradejs/infra/timescale/marketContext'
    );

    await expect(cleanupDeprecatedMarketContext()).resolves.toEqual([
      {
        kind: 'table',
        name: 'market_order_book_depth',
        rows: 2,
        action: 'drop_table',
        applied: false,
      },
      {
        kind: 'table',
        name: 'onchain_flow_context',
        rows: 3,
        action: 'drop_table',
        applied: false,
      },
      {
        kind: 'rows',
        name: 'market_global_context/source=coingecko_global',
        rows: 4,
        action: 'delete_rows',
        applied: false,
      },
      {
        kind: 'rows',
        name: 'market_global_context/source=coinmarketcap_global_hourly',
        rows: 5,
        action: 'delete_rows',
        applied: false,
      },
      {
        kind: 'rows',
        name: 'market_reference_asset_context/source=coinmarketcap_reference_asset/interval=1h',
        rows: 6,
        action: 'delete_rows',
        applied: false,
      },
      {
        kind: 'rows',
        name: 'market_cmc_breadth_context/source=coinmarketcap_market_breadth',
        rows: 7,
        action: 'delete_rows',
        applied: false,
      },
      {
        kind: 'rows',
        name: 'market_context_backfill_coverage/deprecated_cmc_sources',
        rows: 8,
        action: 'delete_rows',
        applied: false,
      },
    ]);
    expect(query).not.toHaveBeenCalledWith(
      expect.stringContaining('DROP TABLE IF EXISTS'),
    );

    jest.clearAllMocks();
    await expect(
      cleanupDeprecatedMarketContext({ apply: true }),
    ).resolves.toEqual([
      expect.objectContaining({
        kind: 'table',
        name: 'market_order_book_depth',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'table',
        name: 'onchain_flow_context',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'rows',
        name: 'market_global_context/source=coingecko_global',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'rows',
        name: 'market_global_context/source=coinmarketcap_global_hourly',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'rows',
        name: 'market_reference_asset_context/source=coinmarketcap_reference_asset/interval=1h',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'rows',
        name: 'market_cmc_breadth_context/source=coinmarketcap_market_breadth',
        applied: true,
      }),
      expect.objectContaining({
        kind: 'rows',
        name: 'market_context_backfill_coverage/deprecated_cmc_sources',
        applied: true,
      }),
    ]);
    expect(query).toHaveBeenCalledWith(
      'DROP TABLE IF EXISTS market_order_book_depth',
    );
    expect(query).toHaveBeenCalledWith(
      'DROP TABLE IF EXISTS onchain_flow_context',
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM market_global_context'),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM market_reference_asset_context'),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM market_cmc_breadth_context'),
    );
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM market_context_backfill_coverage'),
    );
  });
});
