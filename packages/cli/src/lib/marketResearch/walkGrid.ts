import {
  contextCuts,
  contextFamilies,
  contextSql,
  horizons,
  recentWindow,
} from './contextGrid';
import { DAY, M15 } from './features';

export const foldDays = 73;
export const foldMs = foldDays * DAY;
export const gridSpec = {
  // A boundary belongs to the interval on its right.
  cuts: {
    ret15mBps: [-100, -50, -25, -10, 0, 10, 25, 50, 100],
    ret1hBps: [-200, -100, -50, -20, 0, 20, 50, 100, 200],
    ret4hBps: [-400, -200, -100, -50, 0, 50, 100, 200, 400],
    ret24hBps: [-800, -400, -200, -100, 0, 100, 200, 400, 800],
    relative1hBps: [-200, -100, -50, -25, 0, 25, 50, 100, 200],
    turnoverRatio: [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 5],
    volatilityBps: [10, 15, 20, 25, 30, 40, 50, 75, 100],
    rangePct: [0, 10, 25, 40, 50, 60, 75, 90, 100],
  },
  regimes: ['btc-down', 'btc-up', 'broad-down', 'broad-up', 'neutral'],
  btcThresholdBps: 100,
  breadthLow: 35,
  breadthHigh: 65,
  turnoverCuts: [100000, 1000000],
  seed: 'tradejs-market-walk-1',
  fieldsPerRule: 3,
  horizon: 4,
  intervalMs: M15,
  intervalConvention: '[lower, upper)',
  direction:
    'Follow the first field for trend, reverse for fade. Midpoint is 50 for rangePct, 0 otherwise.',
  rangePct:
    '100 * (close - previousLow24h) / (previousHigh24h - previousLow24h). For a flat range use the midpoint or the outside bin on a break.',
};
const cuts = { ...gridSpec.cuts, ...contextCuts };
type Field = keyof typeof cuts;
type Family = {
  name: string;
  mode: 'fade' | 'trend';
  fields: readonly [Field, Field, Field];
};
export const families: Family[] = [
  {
    name: 'fade-15m',
    mode: 'fade',
    fields: ['ret15mBps', 'turnoverRatio', 'volatilityBps'],
  },
  {
    name: 'trend-15m',
    mode: 'trend',
    fields: ['ret15mBps', 'ret4hBps', 'turnoverRatio'],
  },
  {
    name: 'fade-1h',
    mode: 'fade',
    fields: ['ret1hBps', 'turnoverRatio', 'volatilityBps'],
  },
  {
    name: 'trend-1h',
    mode: 'trend',
    fields: ['ret1hBps', 'ret24hBps', 'turnoverRatio'],
  },
  {
    name: 'relative-fade',
    mode: 'fade',
    fields: ['relative1hBps', 'turnoverRatio', 'volatilityBps'],
  },
  {
    name: 'relative-trend',
    mode: 'trend',
    fields: ['relative1hBps', 'ret4hBps', 'turnoverRatio'],
  },
  {
    name: 'fade-4h',
    mode: 'fade',
    fields: ['ret4hBps', 'ret15mBps', 'volatilityBps'],
  },
  {
    name: 'trend-24h',
    mode: 'trend',
    fields: ['ret24hBps', 'ret4hBps', 'volatilityBps'],
  },
  {
    name: 'range-fade',
    mode: 'fade',
    fields: ['rangePct', 'volatilityBps', 'turnoverRatio'],
  },
  {
    name: 'range-trend',
    mode: 'trend',
    fields: ['rangePct', 'ret15mBps', 'turnoverRatio'],
  },
];
const fields = Object.keys(cuts) as Field[];
export const perRegime = families.length * 1000;
export const gridSize = perRegime * gridSpec.regimes.length;
export const rowBytes = 24;

export type Group = 'base' | 'context';
export function layoutFor(group: Group) {
  const members: readonly Family[] =
    group === 'base' ? families : contextFamilies;
  return {
    members,
    offset: group === 'base' ? 0 : gridSize,
    fieldOffsets: members.map((f) =>
      f.fields.map((k) => 8 + fields.indexOf(k)),
    ),
    signs: Int8Array.from({ length: perRegime }, (_, i) =>
      i % 1000 >= 500 === (members[Math.floor(i / 1000)].mode === 'trend')
        ? 1
        : -1,
    ),
  };
}
export const layouts = {
  base: layoutFor('base'),
  context: layoutFor('context'),
};
export function decodeRule(id: number, group: Group = 'base') {
  if (!Number.isInteger(id) || id < 0 || id >= gridSize)
    throw new Error('Invalid grid ID');
  const family = layouts[group].members[Math.floor((id % perRegime) / 1000)];
  const bins = [
    Math.floor((id % 1000) / 100),
    Math.floor((id % 100) / 10),
    id % 10,
  ];
  const side = bins[0] >= 5 === (family.mode === 'trend') ? 'LONG' : 'SHORT';
  return {
    id: id + layouts[group].offset,
    side,
    regime: gridSpec.regimes[Math.floor(id / perRegime)],
    family: family.name,
    where: family.fields.map((field, i) => ({
      field,
      lower: cuts[field][bins[i] - 1] ?? null,
      upper: cuts[field][bins[i]] ?? null,
    })),
  };
}

// u32 time slot, u8 tier/regime/label mask/marker, one byte per field,
// then one Float64 per horizon. 255 denotes an unavailable feature.
export function rowLayout(wide: boolean) {
  const steps = wide ? horizons : [gridSpec.horizon];
  const moveStart =
    8 + (wide ? fields.length : Object.keys(gridSpec.cuts).length);
  return { steps, moveStart, stride: moveStart + 8 * steps.length };
}

export function gridSql(
  start: number,
  from: number,
  until: number,
  cutoff: number,
  wide = false,
) {
  const {
    btcThresholdBps: btc,
    breadthLow,
    breadthHigh,
    turnoverCuts,
    seed,
  } = gridSpec;
  const { steps, moveStart } = rowLayout(wide);
  const bins = fields
    .slice(0, moveStart - 8)
    .map(
      (k) =>
        'toUInt8(multiIf(isNull(' +
        k +
        '),255,' +
        cuts[k].map((v, i) => k + '<' + v + ',' + i).join(',') +
        ',9))',
    );
  const labels = steps.map(
    (h) =>
      `lead(openTime,${h}) OVER w AS ft${h}, lead(close,${h}) OVER w AS fc${h}`,
  );
  const valid = steps.map(
    (h, i) => `if(ft${h}=openTime+${h * M15},${2 ** i},0)`,
  );
  const moves = steps.map(
    (h, i) => `toFloat64(if(bitTest(valid,${i}), (fc${h}/close-1)*10000,0))`,
  );
  return `INSERT INTO FUNCTION file('grid.bin',RowBinary)
 WITH prices AS (
 SELECT *,ifNull(100*(close-previousLow24h)/nullIf(previousHigh24h-previousLow24h,0),
 multiIf(close>previousHigh24h,101,close<previousLow24h,-1,50)) AS rangePct,
 ${wide ? contextSql + ',' : ''}
 ${labels.join(',')}
 FROM file('bars-*.parquet',Parquet)
 WHERE openTime>=${from - (wide ? 19 * M15 : 0)} AND openTime<${Math.min(cutoff, until + Math.max(...steps) * M15)}
 WINDOW w AS (PARTITION BY symbol ORDER BY openTime)${wide ? ', ' + recentWindow : ''}
 ), events AS (
 SELECT *,multiIf(turnover<${turnoverCuts[0]},0,turnover<${turnoverCuts[1]},1,2) AS tier,
 multiIf(btc1hBps<=-${btc},0,btc1hBps>=${btc},1,breadthPct<=${breadthLow},2,breadthPct>=${breadthHigh},3,4) AS regime,
 toUInt8(${valid.join('+')}) AS valid
 FROM prices WHERE openTime>=${from} AND openTime<${until} AND openTime+${Math.min(...steps) * M15}<${cutoff}
 AND ready=1 AND symbol!='BTCUSDT' AND isNotNull(btc1hBps)
 AND isNotNull(turnoverRatio) AND isNotNull(turnover)
 AND isNotNull(breadthPct) AND previousHigh24h>=previousLow24h
 )
 SELECT toUInt32(intDiv(openTime-${start},${M15})),toUInt8(tier),toUInt8(regime),
 valid,toUInt8(123),${bins.join(',')},${moves.join(',')}
 FROM events ORDER BY openTime,tier,cityHash64(symbol,openTime,'${seed}'),symbol`;
}
