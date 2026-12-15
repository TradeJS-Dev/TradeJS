-- Run with psql in an empty disposable TimescaleDB database.
\set ON_ERROR_STOP on
BEGIN;
CREATE EXTENSION IF NOT EXISTS timescaledb;
CREATE TABLE public.candles (
  provider text NOT NULL, symbol text NOT NULL, interval integer NOT NULL,
  ts timestamptz NOT NULL, close double precision NOT NULL,
  PRIMARY KEY (provider, symbol, interval, ts)
);
SELECT create_hypertable('public.candles', 'ts', chunk_time_interval => interval '7 days');
CREATE INDEX candles_provider_symbol_interval_ts_idx
  ON public.candles (provider, symbol, interval, ts DESC);
INSERT INTO public.candles VALUES
  ('bybit', 'BTCUSDT', 15, '2026-01-01 UTC', 1),
  ('bybit', 'BTCUSDT', 15, '2026-02-01 UTC', 2);
ALTER TABLE public.candles SET (
  timescaledb.compress, timescaledb.compress_segmentby = 'provider, symbol, interval'
);
SELECT compress_chunk(c) FROM show_chunks('public.candles', older_than => '2026-01-20'::timestamptz) c;

\ir ../migrations/20261215_candles_series_index.sql
\ir ../migrations/20261215_candles_series_index.sql

INSERT INTO public.candles VALUES ('bybit', 'BTCUSDT', 15, '2026-01-01 UTC', 3)
  ON CONFLICT (provider, symbol, interval, ts) DO UPDATE SET close = excluded.close;
DO $test$
BEGIN
  IF to_regclass('public.candles_provider_symbol_interval_ts_idx') IS NOT NULL
     OR (SELECT array_agg(close ORDER BY ts DESC) FROM public.candles)
        IS DISTINCT FROM ARRAY[2,3]::double precision[] THEN
    RAISE EXCEPTION 'Series migration did not preserve the candle key and ordered reads';
  END IF;
END
$test$;
ROLLBACK;
