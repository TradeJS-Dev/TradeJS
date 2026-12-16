import { M15 } from './features';

export const horizons = [1, 4, 16];
export const fields = [
  'ret15mBps',
  'ret1hBps',
  'ret4hBps',
  'ret24hBps',
  'turnoverRatio',
  'volatilityBps',
  'btc1hBps',
  'relative1hBps',
  'breadthPct',
  'fromHighBps',
  'fromLowBps',
  'turnover',
] as const;
type Field = (typeof fields)[number];
type Filter = { field: Field; op: '>' | '<' | '>=' | '<='; value: number };
export type Rule = { name: string; side: 'LONG' | 'SHORT'; where: Filter[] };

export const defaults: Rule[] = [
  {
    name: 'breakout-up',
    side: 'LONG',
    where: [{ field: 'fromHighBps', op: '>', value: 0 }],
  },
  {
    name: 'breakout-down',
    side: 'SHORT',
    where: [{ field: 'fromLowBps', op: '<', value: 0 }],
  },
  {
    name: 'relative-strength',
    side: 'LONG',
    where: [{ field: 'relative1hBps', op: '>=', value: 200 }],
  },
  {
    name: 'relative-weakness',
    side: 'SHORT',
    where: [{ field: 'relative1hBps', op: '<=', value: -200 }],
  },
  {
    name: 'turnover-up',
    side: 'LONG',
    where: [
      { field: 'turnoverRatio', op: '>=', value: 3 },
      { field: 'ret15mBps', op: '>=', value: 100 },
    ],
  },
  {
    name: 'turnover-down',
    side: 'SHORT',
    where: [
      { field: 'turnoverRatio', op: '>=', value: 3 },
      { field: 'ret15mBps', op: '<=', value: -100 },
    ],
  },
  {
    name: 'dip-in-rising-market',
    side: 'LONG',
    where: [
      { field: 'breadthPct', op: '>=', value: 65 },
      { field: 'ret15mBps', op: '<=', value: -50 },
    ],
  },
  {
    name: 'bounce-in-falling-market',
    side: 'SHORT',
    where: [
      { field: 'breadthPct', op: '<=', value: 35 },
      { field: 'ret15mBps', op: '>=', value: 50 },
    ],
  },
];

function isFilter(v: unknown): v is Filter {
  return (
    !!v &&
    typeof v === 'object' &&
    Object.keys(v).length === 3 &&
    'field' in v &&
    fields.some((f) => f === v.field) &&
    'op' in v &&
    ['<', '>', '<=', '>='].some((op) => op === v.op) &&
    'value' in v &&
    typeof v.value === 'number' &&
    Number.isFinite(v.value)
  );
}
export function parseRules(input: unknown): Rule[] {
  if (!Array.isArray(input) || !input.length || input.length > 32)
    throw new Error('Supply 1–32 market rules');
  const names = new Set<string>();
  return input.map((v: unknown) => {
    if (
      !v ||
      typeof v !== 'object' ||
      Object.keys(v).length !== 3 ||
      !('name' in v) ||
      typeof v.name !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,60}$/.test(v.name) ||
      names.has(v.name) ||
      !('side' in v) ||
      (v.side !== 'LONG' && v.side !== 'SHORT') ||
      !('where' in v) ||
      !Array.isArray(v.where) ||
      !v.where.length ||
      v.where.length > 8 ||
      !v.where.every(isFilter)
    )
      throw new Error(
        'Invalid or duplicate market rule. Supported fields: ' +
          fields.join(', '),
      );
    names.add(v.name);
    return { name: v.name, side: v.side, where: v.where };
  });
}

export function developmentEnd(start: number, end: number) {
  return start + Math.floor(((end - start) / M15) * 0.6) * M15;
}

// Aggregate before expanding the rule grid. A simultaneous market move gets
// a single timestamp vote, regardless of how many symbols met the condition.
export function screenSql(
  rules: Rule[],
  h: number,
  start: number,
  cutoff: number,
  from: number,
  until: number,
) {
  const masks = rules.map(
    (r, i) =>
      '(' +
      r.where.map((f) => f.field + ' ' + f.op + ' ' + f.value).join(' AND ') +
      ') AS hit' +
      i,
  );
  const aggregates = rules.map(
    (_, i) => `countIf(hit${i}) AS events${i},
 countIf(hit${i} AND valid) AS hits${i},sumIf(move,hit${i} AND valid) AS total${i}`,
  );
  const tuples = rules.map(
    (r, i) =>
      `tuple('${r.name}',toInt8(${r.side === 'LONG' ? 1 : -1}),events${i},hits${i},total${i})`,
  );
  return `WITH prices AS (
 SELECT *, (close/previousHigh24h-1)*10000 AS fromHighBps,(close/previousLow24h-1)*10000 AS fromLowBps,
   lead(openTime,${h}) OVER w AS futureTime,
   lead(close,${h}) OVER w AS futurePrice
 FROM file('bars-*.parquet',Parquet)
 WHERE openTime>=${from} AND openTime<${Math.min(cutoff, until + h * M15)}
 WINDOW w AS (PARTITION BY symbol ORDER BY openTime)
 ), scored AS (
 SELECT openTime,multiIf(turnover<100000,0,turnover<1000000,1,2) AS tier,
   futureTime=openTime+${h * M15} AS valid,(futurePrice/close-1)*10000 AS move,
   ${masks.join(',')}
 FROM prices
 WHERE openTime<${until} AND openTime+${h * M15}<${cutoff}
 AND ready=1 AND symbol!='BTCUSDT' AND isNotNull(btc1hBps)
 AND isNotNull(turnoverRatio) AND isNotNull(turnover)
 ), pools AS (
 SELECT openTime,tier,countIf(valid) AS available,sumIf(move,valid) AS pool,
   ${aggregates.join(',')}
 FROM scored GROUP BY openTime,tier
 ), pairs AS (
 SELECT openTime,trial.1 AS rule,trial.3 AS detected,trial.4 AS known,
   available-trial.4 >= 2 AS paired,trial.2*trial.5 AS signedTotal,
   trial.2*trial.4*(pool-trial.5)/nullIf(available-trial.4,0) AS reference
 FROM pools ARRAY JOIN [${tuples.join(',')}] AS trial
 ), ticks AS (
 SELECT rule,openTime,sum(detected) AS events,sum(known) AS observed,
   sumIf(known,paired) AS matched,
   sumIf(signedTotal,paired)/nullIf(sumIf(known,paired),0) AS signalBps,
   sumIf(reference,paired)/nullIf(sumIf(known,paired),0) AS controlBps
 FROM pairs GROUP BY rule,openTime
 )
 SELECT rule,${h} AS horizon,intDiv(3*(openTime-${start}),${cutoff - start}) AS block,
 sum(events) AS signals,sum(observed) AS labeled,sum(matched) AS pairsCount,
 countIf(matched>0) AS moments,
 countIf(matched>0 AND (openTime+${M15})%${h * M15}=0) AS aligned,
 ifNull(sum(signalBps),0) AS signalSum,ifNull(sum(controlBps),0) AS controlSum,
 countIf(matched>0 AND signalBps>controlBps) AS wins
 FROM ticks GROUP BY rule,block ORDER BY rule,block`;
}
