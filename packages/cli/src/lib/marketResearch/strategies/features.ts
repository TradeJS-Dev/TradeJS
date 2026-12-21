import type { Direction, PortfolioEntryBatch } from '@tradejs/types';
import { M15 } from '../features';
export const cuts = {
  move15: [-100, -50, 0, 50, 100],
  move60: [-200, -100, 0, 100, 200],
  move240: [-400, -200, 0, 200, 400],
  moveDay: [-800, -400, 0, 400, 800],
  btc60: [-100, -50, 0, 50, 100],
  relative60: [-200, -100, 0, 100, 200],
  breadth: [25, 35, 50, 65, 75],
  turnover: [0.5, 1, 1.5, 2, 3, 5],
  volume: [0.5, 1, 2, 3],
  body: [0.2, 0.5, 0.8],
  closeLocation: [0.2, 0.4, 0.6, 0.7, 0.8],
  rangeLocation: [0.2, 0.5, 0.8],
  rangeBps: [50, 100, 200, 400],
  impulse98969: [1],
};
export type Features = Record<keyof typeof cuts, number | null>;
export type Predicate = {
  field: keyof Features;
  op: '<' | '>=';
  value: number;
};
export type AdmissionScope = { pattern: string; side: Direction };
export type Variant =
  | { kind: 'control' }
  | { kind: 'probe' }
  | { kind: 'admit'; where: Predicate[]; scope?: AdmissionScope }
  | { kind: 'exclude'; where: Predicate[] }
  | { kind: 'hold'; bars: number };
export const matches = (where: Predicate[], f: Features) =>
  where.length > 0 &&
  where.every(({ field, op, value }) => {
    const x = f[field];
    return (
      Number.isFinite(x) && x != null && (op === '<' ? x < value : x >= value)
    );
  });
export const permits = (variant: Variant, f: Features) =>
  variant.kind !== 'exclude' || !matches(variant.where, f);
// Last closed M15 bar, including for decisions by higher-timeframe strategies.
export function features(
  batch: PortfolioEntryBatch,
  symbol: string,
  direction: Direction,
  breadthPct: number | null,
): Features {
  const side = direction === 'LONG' ? 1 : -1;
  const bar = (s: string, k: number) => {
    const c = batch.market.candle(s, k);
    if (!c || c.timestamp !== batch.closedAt - (k + 1) * M15)
      throw Error('Missing or future decision candle ' + s);
    return c;
  };
  const x = bar(symbol, 0),
    range = x.high - x.low;
  const ret = (s: string, k: number) =>
    (bar(s, 0).close / bar(s, k).close - 1) * 10000;
  const h = ret(symbol, 4),
    b = ret('BTCUSDT', 4),
    r = ret(symbol, 16);
  let amount = 0,
    volume = 0,
    hi = x.high,
    lo = x.low;
  for (let k = 0; k < 20; k++) {
    const a = bar(symbol, k);
    amount += a.turnover ?? NaN;
    volume += a.volume ?? NaN;
    hi = Math.max(hi, a.high);
    lo = Math.min(lo, a.low);
  }
  const loc = range > 0 ? (x.close - x.low) / range : null;
  const turnover = amount > 0 ? ((x.turnover ?? 0) * 20) / amount : null;
  const relative = (v: number | null) =>
    v == null ? null : side > 0 ? v : 1 - v;
  return {
    move15: side * ret(symbol, 1),
    move60: side * h,
    move240: side * r,
    moveDay: side * ret(symbol, 96),
    btc60: side * b,
    relative60: side * (h - b),
    breadth:
      breadthPct === null ? null : side > 0 ? breadthPct : 100 - breadthPct,
    turnover,
    volume: volume > 0 ? ((x.volume ?? 0) * 20) / volume : null,
    body: range > 0 ? Math.abs(x.close - x.open) / range : null,
    closeLocation: relative(loc),
    rangeLocation: relative(hi > lo ? (x.close - lo) / (hi - lo) : null),
    rangeBps: (range / x.close) * 10000,
    impulse98969:
      loc === null || turnover === null || breadthPct === null
        ? null
        : Number(
            symbol !== 'BTCUSDT' &&
              Math.abs(b) < 100 &&
              breadthPct > 35 &&
              breadthPct < 65 &&
              r >= 400 &&
              loc >= 0.6 &&
              loc < 0.7 &&
              turnover >= 5,
          ),
  };
}
export interface Observation {
  strategy: string;
  symbol: string;
  side: Direction;
  time: number;
  approved: boolean;
  reason: string | null;
  selected: boolean;
  recovered?: boolean;
  pattern?: string;
  simultaneous?: number;
  replacedPending?: boolean;
  targetRisk?: number;
  hardBlock?: boolean;
  quality: number | null;
  stop: number;
  features: Features;
  fill?: {
    entry: number;
    exit: number;
    known: number;
    net: number;
    price: number;
    qty: number;
    requested: number;
    planned: number | null;
    fee: number;
    slippage: number;
    delayed: boolean;
    forced: boolean;
  };
}
