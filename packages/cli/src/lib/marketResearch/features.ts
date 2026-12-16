export const M15 = 900_000;
export const DAY = 96 * M15;
export const BTC = 'BTCUSDT';

// Times are UTC milliseconds. A missing bar invalidates the entire trailing window.
// Compute the benchmark and breadth only after excluding instruments without warmup.
export function featureSql(start: number, includeBase = false) {
  const csv = `file('input.csv', CSV,
    'symbol String, openTime Int64, open Float64, high Float64, low Float64, close Float64, volume Nullable(Float64), turnover Nullable(Float64)')`;
  const source = includeBase
    ? `(SELECT symbol,openTime,open,high,low,close,volume,turnover
    FROM file('base-*.parquet',Parquet) WHERE openTime>=${start - DAY} AND openTime IS NOT NULL
    UNION ALL SELECT * FROM ${csv})`
    : csv;
  return `INSERT INTO FUNCTION file('features.parquet', Parquet)
 WITH history AS (
   SELECT *,
     lag(openTime,96) OVER w AS firstTime,
     lag(close,1) OVER w AS prev15, lag(close,4) OVER w AS prevHour,
     lag(close,16) OVER w AS prev4h, lag(close,96) OVER w AS prevDay,
     max(high) OVER prior AS dayHigh, min(low) OVER prior AS dayLow,
     count(turnover) OVER prior AS samples, avg(turnover) OVER prior AS usual,
     stddevPop((close/open-1)*10000) OVER prior AS dispersion
   FROM ${source}
   WINDOW w AS (PARTITION BY symbol ORDER BY openTime),
     prior AS (PARTITION BY symbol ORDER BY openTime ROWS BETWEEN 96 PRECEDING AND 1 PRECEDING)
 ), bars AS (
   SELECT *, toUInt8(firstTime>0 AND openTime-firstTime=${DAY}) AS ready,
     if(ready,(close/prevHour-1)*10000,NULL) AS ret1hBps
   FROM history WHERE openTime>=${start}
 ), market AS (
   SELECT *, countIf(ready=1) OVER tick AS eligible,
     countIf(ready=1 AND close>prev15) OVER tick AS rising,
     maxIf(ret1hBps, symbol='BTCUSDT') OVER tick AS btc1hBps
   FROM bars WINDOW tick AS (PARTITION BY openTime)
 )
 SELECT symbol,openTime,openTime+${M15} AS closeTime,open,high,low,close,volume,turnover,ready,
   if(ready,(close/prev15-1)*10000,NULL) AS ret15mBps,ret1hBps,
   if(ready,(close/prev4h-1)*10000,NULL) AS ret4hBps,
   if(ready,(close/prevDay-1)*10000,NULL) AS ret24hBps,
   if(ready,dayHigh,NULL) AS previousHigh24h, if(ready,dayLow,NULL) AS previousLow24h,
   if(ready,dispersion,NULL) AS volatilityBps,
   if(ready AND samples=96,turnover/nullIf(usual,0),NULL) AS turnoverRatio,
   btc1hBps, ret1hBps-btc1hBps AS relative1hBps, eligible,
   rising*100.0/nullIf(eligible,0) AS breadthPct
 FROM market ORDER BY openTime,symbol`;
}

export const coverageSql = `SELECT symbol,count() AS rows,sum(ready) AS usable,
 min(openTime) AS first,max(openTime) AS last
 FROM file('features.parquet',Parquet) GROUP BY symbol ORDER BY symbol`;
