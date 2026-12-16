import type { KlineChartData } from '@tradejs/types';
import { logger } from '../logger';
import {
  getPool,
  normalizeCandleProvider,
  normalizeCandleSymbol,
  ensureCandlesSchema,
} from './internal';
import { queryMarketContext } from './query';

export type CandleRow = {
  provider: string;
  symbol: string;
  interval: number;
  ts: Date;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number | null;
  turnover?: number | null;
  takerBuyBaseVolume?: number | null;
  takerBuyQuoteVolume?: number | null;
  takerSellBaseVolume?: number | null;
  takerSellQuoteVolume?: number | null;
};

const CANDLE_UPSERT_MAX_ATTEMPTS = 3;
const CANDLE_DEADLOCK_RETRY_DELAY_MS = 25;

const isPostgresDeadlock = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === '40P01';

const wait = (delayMs: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, delayMs));

const normalizeAndSortCandleRows = (rows: CandleRow[]): CandleRow[] =>
  rows
    .map((row) => ({
      ...row,
      provider: normalizeCandleProvider(row.provider),
      symbol: normalizeCandleSymbol(row.symbol),
    }))
    .sort(
      (left, right) =>
        left.provider.localeCompare(right.provider) ||
        left.symbol.localeCompare(right.symbol) ||
        left.interval - right.interval ||
        left.ts.getTime() - right.ts.getTime(),
    );

export const toRows = (
  provider: string,
  symbol: string,
  interval: number,
  data: KlineChartData,
): CandleRow[] => {
  const normalizedProvider = normalizeCandleProvider(provider);
  if (!normalizedProvider) {
    throw new Error('Candle provider is required');
  }
  const normalizedSymbol = normalizeCandleSymbol(symbol);

  return data.map((i) => ({
    provider: normalizedProvider,
    symbol: normalizedSymbol,
    interval,
    ts: new Date(i.timestamp), // ms -> Date
    open: i.open,
    high: i.high,
    low: i.low,
    close: i.close,
    volume: i.volume ?? null,
    turnover: i.turnover ?? null,
    takerBuyBaseVolume: i.takerBuyBaseVolume ?? null,
    takerBuyQuoteVolume: i.takerBuyQuoteVolume ?? null,
    takerSellBaseVolume: i.takerSellBaseVolume ?? null,
    takerSellQuoteVolume: i.takerSellQuoteVolume ?? null,
  }));
};

export async function upsertCandles(rows: CandleRow[]) {
  if (!rows.length) return;
  await ensureCandlesSchema();
  const pool = getPool();
  const normalizedRows = normalizeAndSortCandleRows(rows);

  const cols = [
    'provider',
    'symbol',
    'interval',
    'ts',
    'open',
    'high',
    'low',
    'close',
    'volume',
    'turnover',
    'taker_buy_base_volume',
    'taker_buy_quote_volume',
    'taker_sell_base_volume',
    'taker_sell_quote_volume',
  ] as const;
  const maxRows = Math.floor(65_535 / cols.length);
  for (let offset = 0; offset < normalizedRows.length; offset += maxRows) {
    const chunk = normalizedRows.slice(offset, offset + maxRows);
    const valuesSql = chunk
      .map(
        (_, i) =>
          `(${cols.map((__, j) => `$${i * cols.length + j + 1}`).join(',')})`,
      )
      .join(',');
    const flat = chunk.flatMap((r) => [
      r.provider,
      r.symbol,
      r.interval,
      r.ts,
      r.open,
      r.high,
      r.low,
      r.close,
      r.volume ?? null,
      r.turnover ?? null,
      r.takerBuyBaseVolume ?? null,
      r.takerBuyQuoteVolume ?? null,
      r.takerSellBaseVolume ?? null,
      r.takerSellQuoteVolume ?? null,
    ]);
    const sql = `
    INSERT INTO candles (${cols.join(',')})
    VALUES ${valuesSql}
    ON CONFLICT (provider, symbol, interval, ts) DO UPDATE SET
      open = EXCLUDED.open,
      high = EXCLUDED.high,
      low  = EXCLUDED.low,
      close = EXCLUDED.close,
      volume = COALESCE(EXCLUDED.volume, candles.volume),
      turnover = COALESCE(EXCLUDED.turnover, candles.turnover),
      taker_buy_base_volume = COALESCE(EXCLUDED.taker_buy_base_volume, candles.taker_buy_base_volume),
      taker_buy_quote_volume = COALESCE(EXCLUDED.taker_buy_quote_volume, candles.taker_buy_quote_volume),
      taker_sell_base_volume = COALESCE(EXCLUDED.taker_sell_base_volume, candles.taker_sell_base_volume),
      taker_sell_quote_volume = COALESCE(EXCLUDED.taker_sell_quote_volume, candles.taker_sell_quote_volume)
  `;

    for (let attempt = 1; attempt <= CANDLE_UPSERT_MAX_ATTEMPTS; attempt += 1) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql, flat);
        await client.query('COMMIT');
        break;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        if (
          !isPostgresDeadlock(error) ||
          attempt === CANDLE_UPSERT_MAX_ATTEMPTS
        ) {
          throw error;
        }
        logger.warn(
          'candle upsert deadlock (40P01); retrying transaction (attempt=%s/%s rows=%s)',
          attempt + 1,
          CANDLE_UPSERT_MAX_ATTEMPTS,
          chunk.length,
        );
      } finally {
        client.release();
      }

      await wait(CANDLE_DEADLOCK_RETRY_DELAY_MS * 2 ** (attempt - 1));
    }
  }
}

async function queryCandlesRange<TRow extends Record<string, unknown>>(
  provider: string,
  symbol: string,
  interval: number,
  startMs: number,
  endMs: number,
  timestampProjection: 'ts' | 'timestamp',
) {
  await ensureCandlesSchema();
  const pool = getPool();
  const normalizedProvider = normalizeCandleProvider(provider);
  const normalizedSymbol = normalizeCandleSymbol(symbol);
  const sql = `
    SELECT ${timestampProjection === 'timestamp' ? 'floor(extract(epoch from ts)*1000)::double precision AS timestamp, symbol, interval' : 'symbol, interval, ts'},
           open, high, low, close, volume, turnover,
           taker_buy_base_volume AS "takerBuyBaseVolume",
           taker_buy_quote_volume AS "takerBuyQuoteVolume",
           taker_sell_base_volume AS "takerSellBaseVolume",
           taker_sell_quote_volume AS "takerSellQuoteVolume"
    FROM candles
    WHERE provider = $1 AND symbol = $2 AND interval = $3
      AND ts >= to_timestamp($4/1000.0)
      AND ts <= to_timestamp($5/1000.0)
    ORDER BY ts ASC
  `;
  const res = await pool.query<TRow>(sql, [
    normalizedProvider,
    normalizedSymbol,
    interval,
    startMs,
    endMs,
  ]);
  return res.rows;
}

/** Database rows, including the Date-valued ts column. */
export const getCandlesRange = (
  provider: string,
  symbol: string,
  interval: number,
  startMs: number,
  endMs: number,
) =>
  queryCandlesRange<Omit<CandleRow, 'provider'>>(
    provider,
    symbol,
    interval,
    startMs,
    endMs,
    'ts',
  );

/** Return the final candle shape directly, avoiding a second object per row. */
export const getKlineCandlesRange = (
  provider: string,
  symbol: string,
  interval: number,
  startMs: number,
  endMs: number,
): Promise<KlineChartData> =>
  queryCandlesRange<KlineChartData[number]>(
    provider,
    symbol,
    interval,
    startMs,
    endMs,
    'timestamp',
  );

/** A bounded, repeatable read of cached bars. No schema initialization or exchange access. */
export async function* readMarketCandleBatches(
  provider: string,
  symbols: readonly string[],
  interval: number,
  startMs: number,
  endMs: number,
) {
  if (
    !symbols.length ||
    !Number.isSafeInteger(interval) ||
    interval <= 0 ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs >= endMs
  )
    throw new Error('Invalid candle export range');
  const client = await getPool().connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SET LOCAL max_parallel_workers_per_gather = 0');
    await client.query("SET LOCAL statement_timeout = '90s'");
    const step =
      interval * 60000 * Math.max(1, Math.floor(100000 / symbols.length));
    for (let from = startMs; from < endMs; from += step) {
      const { rows } = await client.query<{
        symbol: string;
        timestamp: number;
        open: number;
        high: number;
        low: number;
        close: number;
        volume: number | null;
        turnover: number | null;
      }>(
        `SELECT symbol, (extract(epoch FROM ts)*1000)::float8 AS timestamp,
                open, high, low, close, volume, turnover
           FROM candles WHERE provider=$1 AND symbol=ANY($2::text[]) AND interval=$3
            AND ts>=to_timestamp($4/1000.0) AND ts<to_timestamp($5/1000.0)
           ORDER BY ts, symbol`,
        [provider, symbols, interval, from, Math.min(endMs, from + step)],
      );
      yield rows;
    }
  } finally {
    try {
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  }
}

export async function getDataEdges(
  provider: string,
  symbol: string,
  interval: number,
) {
  await ensureCandlesSchema();
  const pool = getPool();
  const normalizedProvider = normalizeCandleProvider(provider);
  const normalizedSymbol = normalizeCandleSymbol(symbol);
  const sqlMin = `
    SELECT extract(epoch from ts)*1000 AS ms
    FROM candles
    WHERE provider=$1 AND symbol=$2 AND interval=$3
    ORDER BY ts ASC
    LIMIT 1
  `;
  const sqlMax = `
    SELECT extract(epoch from ts)*1000 AS ms
    FROM candles
    WHERE provider=$1 AND symbol=$2 AND interval=$3
    ORDER BY ts DESC
    LIMIT 1
  `;
  const [minQ, maxQ] = await Promise.all([
    pool.query(sqlMin, [normalizedProvider, normalizedSymbol, interval]),
    pool.query(sqlMax, [normalizedProvider, normalizedSymbol, interval]),
  ]);
  const minRaw = minQ.rows[0]?.ms as number | string | undefined;
  const maxRaw = maxQ.rows[0]?.ms as number | string | undefined;
  const min = Number.isFinite(Number(minRaw)) ? Number(minRaw) : undefined;
  const max = Number.isFinite(Number(maxRaw)) ? Number(maxRaw) : undefined;
  return { min, max };
}

export async function getDataEdgesForSymbols(
  provider: string,
  symbols: string[],
  interval: number,
): Promise<Map<string, { min?: number; max?: number }>> {
  const normalizedSymbols = [
    ...new Set(symbols.map(normalizeCandleSymbol).filter(Boolean)),
  ];
  const result = new Map<string, { min?: number; max?: number }>();

  for (const symbol of normalizedSymbols) {
    result.set(symbol, {});
  }

  if (!normalizedSymbols.length) {
    return result;
  }

  await ensureCandlesSchema();
  const pool = getPool();
  const normalizedProvider = normalizeCandleProvider(provider);
  const sql = `
    WITH requested(symbol) AS (
      SELECT unnest($2::text[])
    )
    SELECT
      r.symbol,
      (
        SELECT extract(epoch from c.ts)*1000
        FROM candles c
        WHERE c.provider = $1 AND c.symbol = r.symbol AND c.interval = $3
        ORDER BY c.ts ASC
        LIMIT 1
      ) AS min_ms,
      (
        SELECT extract(epoch from c.ts)*1000
        FROM candles c
        WHERE c.provider = $1 AND c.symbol = r.symbol AND c.interval = $3
        ORDER BY c.ts DESC
        LIMIT 1
      ) AS max_ms
    FROM requested r
  `;

  const response = await pool.query(sql, [
    normalizedProvider,
    normalizedSymbols,
    interval,
  ]);

  for (const row of response.rows) {
    const symbol = normalizeCandleSymbol(String(row.symbol || ''));
    if (!symbol) continue;

    const min = row.min_ms == null ? NaN : Number(row.min_ms);
    const max = row.max_ms == null ? NaN : Number(row.max_ms);
    result.set(symbol, {
      ...(Number.isFinite(min) ? { min } : {}),
      ...(Number.isFinite(max) ? { max } : {}),
    });
  }

  return result;
}

export async function waitForDbReady(
  attempts = 20,
  delayMs = 1_000,
): Promise<void> {
  const pool = getPool();
  let lastError: unknown;

  for (let i = 0; i < attempts; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  throw lastError;
}

export async function deleteCandles(
  provider: string,
  symbol: string,
  interval: number,
) {
  const pool = getPool();
  const normalizedProvider = normalizeCandleProvider(provider);
  const normalizedSymbol = normalizeCandleSymbol(symbol);
  const sql = `
    DELETE FROM candles
    WHERE provider = $1 AND symbol = $2 AND interval = $3
  `;
  await pool.query(sql, [normalizedProvider, normalizedSymbol, interval]);
}

export async function findContinuityGap(
  provider: string,
  symbol: string,
  interval: number,
) {
  const pool = getPool();
  const normalizedProvider = normalizeCandleProvider(provider);
  const normalizedSymbol = normalizeCandleSymbol(symbol);
  const expectedSeconds = interval * 60;
  const sql = `
    WITH ordered AS (
      SELECT
        ts,
        LAG(ts) OVER (ORDER BY ts) AS prev_ts
      FROM candles
      WHERE provider = $1 AND symbol = $2 AND interval = $3
    )
    SELECT
      ts,
      prev_ts,
      EXTRACT(EPOCH FROM (ts - prev_ts))::int AS diff_seconds
    FROM ordered
    WHERE prev_ts IS NOT NULL
      AND EXTRACT(EPOCH FROM (ts - prev_ts))::int <> $4
    ORDER BY ts ASC
    LIMIT 1
  `;
  const res = await pool.query(sql, [
    normalizedProvider,
    normalizedSymbol,
    interval,
    expectedSeconds,
  ]);
  const row = res.rows[0];
  if (!row) return null;
  return {
    ts: new Date(row.ts).getTime(),
    prevTs: new Date(row.prev_ts).getTime(),
    diffSeconds: row.diff_seconds as number,
  };
}

/** Shared narrow read for point-in-time reference-market calculations. */
export async function getReferenceCandlePrices(
  provider: string,
  symbols: readonly string[],
  intervals: readonly number[],
  startMs: number,
  endMs: number,
) {
  await ensureCandlesSchema();
  const result = await queryMarketContext<{
    symbol: string;
    interval: number;
    timestamp: number;
    close: number;
    volume: number | null;
  }>(
    `SELECT symbol, interval,
            floor(extract(epoch FROM ts)*1000)::double precision AS timestamp,
            close, volume
       FROM candles
      WHERE provider = $1 AND symbol = ANY($2::text[]) AND interval = ANY($3::int[])
        AND ts >= to_timestamp($4/1000.0) AND ts < to_timestamp($5/1000.0)`,
    [normalizeCandleProvider(provider), symbols, intervals, startMs, endMs],
  );
  return result.rows;
}

/** Exact runs of aligned, closed candles, represented as half-open time ranges. */
export async function readCandleCoverageRuns(
  provider: string,
  symbol: string,
  interval: number,
  start: number,
  end: number,
): Promise<{ start: number; end: number }[]> {
  const step = interval * 60_000;
  const { rows } = await queryMarketContext<{ start: number; end: number }>(
    `WITH aligned AS (
       SELECT (extract(epoch FROM ts) * 1000)::bigint AS ms
       FROM candles
       WHERE provider = $1 AND symbol = $2 AND interval = $3
         AND ts >= $4 AND ts < $5
         AND mod(extract(epoch FROM ts) * 1000, $6::numeric) = 0
     ), runs AS (
       SELECT ms, ms - row_number() OVER (ORDER BY ms) * $6::bigint AS run
       FROM aligned
     )
     SELECT min(ms)::double precision AS start,
            (max(ms) + $6::bigint)::double precision AS "end"
     FROM runs GROUP BY run ORDER BY start`,
    [
      normalizeCandleProvider(provider),
      normalizeCandleSymbol(symbol),
      interval,
      new Date(Math.floor(start / step) * step),
      new Date(
        Math.min(Math.ceil(end / step), Math.floor(Date.now() / step)) * step,
      ),
      step,
    ],
  );
  return rows;
}
