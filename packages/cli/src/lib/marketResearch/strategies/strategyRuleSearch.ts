import assert from 'node:assert/strict';
import {
  cuts,
  type Features,
  type Observation,
  type Predicate,
  type Variant,
  permits,
} from './features';
export interface Split {
  start: number;
  cutoff: number;
  end: number;
}
export function splitCalendar(start: number, end: number): Split {
  assert.ok(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start,
  );
  return { start, cutoff: start + Math.floor((end - start) * 0.6), end };
}
export const development = (row: Observation, split: Split) =>
  row.time >= split.start &&
  row.time < split.cutoff &&
  !!row.fill &&
  row.fill.known < split.cutoff;
export function* ruleGrid() {
  const tests: Predicate[] = [];
  for (const field of Object.keys(cuts) as (keyof Features)[])
    for (const value of cuts[field]) {
      tests.push({ field, value, op: '>=' });
      if (field !== 'impulse98969') tests.push({ field, value, op: '<' });
    }
  for (const [i, t] of tests.entries()) {
    yield [t];
    for (const other of tests.slice(i + 1))
      if (t.field !== other.field) yield [t, other];
  }
}
export type Estimate = {
  variant: Variant;
  changed: number;
  moments: number;
  blocks: number[];
  delta: number;
  randomDelta: number;
  eligible: boolean;
};
export function estimate(
  rows: Observation[],
  split: Split,
  variant: Variant,
  delta: (r: Observation) => number | null,
) {
  const moments = new Set<number>(),
    blocks = [0, 0, 0],
    sample: number[] = [];
  let changed = 0;
  for (const r of rows) {
    assert.ok(
      development(r, split),
      'Discovery requires mature development outcomes',
    );
    const v = delta(r);
    if (v === null) continue;
    assert.ok(Number.isFinite(v));
    moments.add(r.time);
    changed++;
    blocks[
      Math.floor((3 * (r.time - split.start)) / (split.cutoff - split.start))
    ] += v;
  }
  const total = blocks.reduce((a, b) => a + b, 0);
  // Fixed-seed, equal-size random sample for the entry screen.
  let seed = 98969;
  if (
    (variant.kind === 'exclude' || variant.kind === 'admit') &&
    changed > 0 &&
    rows.length
  ) {
    for (const r of rows)
      sample.push(variant.kind === 'admit' ? r.fill!.net : -r.fill!.net);
    for (let k = 0; k < changed; k++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = k + Math.floor((seed / 2 ** 32) * (sample.length - k));
      [sample[k], sample[j]] = [sample[j], sample[k]];
    }
  }
  const randomDelta = sample.slice(0, changed).reduce((a, b) => a + b, 0);
  const eligible =
    moments.size >= 25 &&
    blocks.every((x) => x > 0) &&
    total > Math.max(10, randomDelta) &&
    (variant.kind !== 'exclude' || changed <= rows.length * 0.3);
  return {
    variant,
    changed,
    moments: moments.size,
    blocks,
    delta: total,
    randomDelta,
    eligible,
  };
}
export function strategyRuleSearch(rows: Observation[], split: Split) {
  const train = rows.filter((x) => development(x, split));
  return Array.from(ruleGrid(), (where) => {
    const variant: Variant = { kind: 'exclude', where };
    return estimate(train, split, variant, (r) =>
      permits(variant, r.features) ? null : -r.fill!.net,
    );
  });
}
