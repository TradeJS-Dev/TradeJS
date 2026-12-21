import assert from 'node:assert/strict';
import { identity } from './strategyValidation';
import type { SizedObservation } from './riskReplay';

type Filled = SizedObservation & {
  fill: NonNullable<SizedObservation['fill']>;
};

function groups(rows: Filled[], by: (r: Filled) => string) {
  const result = new Map<string, Filled[]>();
  for (const r of rows) {
    const key = by(r);
    const bucket = result.get(key) ?? [];
    bucket.push(r);
    result.set(key, bucket);
  }
  return result;
}
const net = (rows: Filled[]) => rows.reduce((s, r) => s + r.fill.net, 0);

function count(rows: Filled[]) {
  const losses = rows.filter((r) => r.fill.net < 0);
  return {
    trades: rows.length,
    moments: new Set(rows.map((r) => r.time)).size,
    losses: losses.length,
    grossLoss: net(losses),
    net: net(rows),
    mean: rows.length ? net(rows) / rows.length : null,
    untilStop: rows.length
      ? rows.reduce(
          (a, r) => a + Math.abs(r.stop - r.fill.price) * r.fill.qty,
          0,
        ) / rows.length
      : null,
    requested: [...new Set(rows.map((r) => r.fill.requested))],
  };
}
const byGroup = (data: Map<string, Filled[]>) =>
  Object.fromEntries([...data].map(([key, rows]) => [key, count(rows)]));

// Use the same economic close order as the market study, including tied
// confirmations. Entry-time groups refer only to the recovered subset.
export function recoveryReview(sample: SizedObservation[]) {
  const rows = sample
    .filter((r): r is Filled => Boolean(r.fill && r.recovered))
    .sort(
      (a, b) =>
        a.fill.known - b.fill.known || (identity(a) < identity(b) ? -1 : 1),
    );
  assert.equal(new Set(rows.map(identity)).size, rows.length);
  const perTime = groups(rows, (r) => String(r.time));
  const countAt = (r: Filled) => perTime.get(String(r.time))!.length;
  const bucket = (r: Filled) => (countAt(r) > 1 ? 'simultaneous' : 'single');
  const pattern = (r: Filled) => [r.pattern ?? r.strategy, r.side].join('/');
  const losses: Filled[][] = [];
  let streak: Filled[] = [];
  for (const r of rows) {
    if (r.fill.net > 0) {
      streak = [];
      continue;
    }
    if (r.fill.net === 0) continue;
    if (!streak.length) losses.push(streak);
    streak.push(r);
  }
  const episodes = losses
    .filter((x) => x.length >= 3)
    .map((g) => {
      const counts = [...groups(g, (r) => String(r.time)).values()];
      return {
        ...count(g),
        first: g[0].fill.known,
        last: g[g.length - 1].fill.known,
        instruments: new Set(g.map((r) => r.symbol)).size,
        largestEntry: Math.max(...counts.map((a) => a.length)),
        patterns: byGroup(groups(g, pattern)),
        exit: byGroup(groups(g, (r) => r.exitReason ?? 'unknown')),
      };
    })
    .sort((a, b) => b.trades - a.trades || a.net - b.net);
  const moments = [...perTime.values()]
    .map((g) => ({ time: g[0].time, ...count(g) }))
    .sort((a, b) => a.net - b.net);
  const best = moments.slice(-3).reverse();
  return {
    total: count(rows),
    directions: byGroup(groups(rows, (r) => r.side)),
    patterns: byGroup(groups(rows, pattern)),
    entryGroups: byGroup(groups(rows, bucket)),
    byExit: byGroup(groups(rows, (r) => r.exitReason ?? 'unknown')),
    episodes,
    worst: moments.slice(0, 3),
    best,
    netWithoutTop3: net(rows) - best.reduce((a, r) => a + r.net, 0),
  };
}

// Pass the complete set of decisions across symbols, before slicing by exit.
// The decision-time BTC feature is signed by side. Undo the sign for the
// market return, leaving it in basis points. Never use a post-entry candle.
export function recoveryContext(sample: SizedObservation[], cutsBps: number[]) {
  assert.ok(
    cutsBps.every((x, i) => Number.isFinite(x) && (!i || x > cutsBps[i - 1])),
    'Expected increasing BTC thresholds',
  );
  const extra = sample.filter((x) => x.recovered);
  const seen = new Set(extra.map(identity));
  assert.equal(seen.size, extra.length, 'Duplicate admission');
  const buckets = new Map<number, number>();
  for (const x of extra) {
    assert.ok(x.selected && !x.approved, 'Expected selected rejected signals');
    buckets.set(x.time, 1 + (buckets.get(x.time) ?? 0));
  }
  const fills = extra.filter((x): x is Filled => Boolean(x.fill));
  const size = (x: Filled) => String(buckets.get(x.time)!);
  const range = (x: Filled) => {
    const value = x.features.btc60;
    if (value === null || !Number.isFinite(value)) return 'unknown';
    const raw = x.side === 'SHORT' ? -value : value;
    const k = cutsBps.findIndex((c) => raw < c);
    return String(k < 0 ? cutsBps.length : k);
  };
  return {
    decisions: extra.length,
    times: buckets.size,
    filled: fills.length,
    cutsBps,
    maxSimultaneous: Math.max(0, ...new Set(buckets.values())),
    bySize: byGroup(groups(fills, size)),
    byBtc: byGroup(groups(fills, range)),
    joint: byGroup(groups(fills, (x) => size(x) + '/' + range(x))),
  };
}
