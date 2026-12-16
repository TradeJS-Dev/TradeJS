-- Apply after upgrading candle writers. Avoid taking a lock on later releases.
-- With provider, symbol and interval fixed, the PK can scan ts in either direction.
DO $migration$
BEGIN
  IF to_regclass('public.candles_provider_symbol_interval_ts_idx') IS NULL THEN
    RETURN;
  END IF;
  PERFORM set_config('lock_timeout', '2s', true);
  LOCK TABLE ONLY public.candles IN ACCESS EXCLUSIVE MODE;
  IF to_regclass('public.candles_provider_symbol_interval_ts_idx') IS NULL THEN
    RETURN;
  END IF;

  -- Refuse a same-name custom index or a partially migrated provider key.
  IF NOT EXISTS (
    SELECT 1
      FROM pg_index pk
      JOIN pg_index series ON series.indrelid = pk.indrelid
     WHERE pk.indrelid = 'public.candles'::regclass
       AND pk.indisprimary AND pk.indisvalid AND pk.indisready
       AND pk.indkey = series.indkey
       AND pk.indclass = series.indclass
       AND pk.indcollation = series.indcollation
       AND series.indexrelid = 'public.candles_provider_symbol_interval_ts_idx'::regclass
       AND pg_get_indexdef(series.indexrelid) =
         'CREATE INDEX candles_provider_symbol_interval_ts_idx ON public.candles USING btree (provider, symbol, "interval", ts DESC)'
  ) THEN
    RAISE EXCEPTION 'Cannot verify the redundant candles index and its primary key';
  END IF;

  DROP INDEX public.candles_provider_symbol_interval_ts_idx;
END
$migration$;
