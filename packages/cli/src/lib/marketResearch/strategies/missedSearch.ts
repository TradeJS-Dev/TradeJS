import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sha256Json } from '../../coreResearch/io';
import { freeze, type Plan, studyPaths } from './artifacts';
import { matches, type Observation, type Variant } from './features';
import {
  development,
  estimate,
  ruleGrid,
  type Split,
} from './strategyRuleSearch';
import {
  chooseEstimates,
  collectObservations,
  control,
  identity,
} from './strategyValidation';

export const probe = { kind: 'probe' } as const;
export const declined = (r: Observation) =>
  !r.approved &&
  !r.selected &&
  !r.fill &&
  !r.hardBlock &&
  (!!r.reason?.startsWith('AI_QUALITY_BELOW_MIN (') ||
    !!r.reason?.startsWith('STUDY_ENTRY_POLICY:'));

export function rejectedCounts(rows: Observation[]) {
  const count = rows.filter(declined);
  return {
    signals: rows.length,
    rejected: count.length,
    moments: new Set(count.map((r) => r.time)).size,
    unfilled: rows.filter((r) => r.selected && !r.fill).length,
    notSelected: rows.filter((r) => r.approved && !r.selected).length,
    other: rows.filter((r) => !r.approved && !r.selected && !declined(r))
      .length,
  };
}

export function pairedEntries(base: Observation[], trial: Observation[]) {
  const missed = new Map<string, Observation>();
  for (const row of base.filter(declined)) {
    assert.ok(!missed.has(identity(row)), 'Ambiguous rejected entry');
    missed.set(identity(row), row);
  }
  const seen = new Set<string>();
  const paired: Observation[] = [];
  for (const row of trial) {
    if (!row.fill || !row.recovered) continue;
    assert.ok(
      !row.approved &&
        row.selected &&
        !row.hardBlock &&
        !row.fill.delayed &&
        Number.isFinite(row.fill.net),
    );
    const key = identity(row);
    const rejected = missed.get(key);
    if (!rejected || rejected.stop !== row.stop) continue;
    assert.ok(!seen.has(key), 'Duplicate recovered entry');
    seen.add(key);
    // Use the original features. A position opened by the trial can change later decisions.
    paired.push({
      ...rejected,
      selected: true,
      recovered: true,
      fill: row.fill,
    });
  }
  return paired;
}

function stats(rows: Observation[]) {
  const pnl = rows.map((r) => r.fill!.net);
  return {
    count: pnl.length,
    moments: new Set(rows.map((r) => r.time)).size,
    wins: pnl.filter((x) => x > 0).length,
    losses: pnl.filter((x) => x < 0).length,
    flat: pnl.filter((x) => x === 0).length,
    net: pnl.reduce((x, y) => x + y, 0),
  };
}

export function missedBreakdown(base: Observation[], trial: Observation[]) {
  const recovered = pairedEntries(base, trial);
  const retained = new Map(
    trial.filter((r) => r.fill).map((r) => [identity(r), r.fill!]),
  );
  const displaced = base.filter((r) => r.fill && !retained.has(identity(r)));
  const bySide = (rows: Observation[]) => ({
    ALL: stats(rows),
    LONG: stats(rows.filter((r) => r.side === 'LONG')),
    SHORT: stats(rows.filter((r) => r.side === 'SHORT')),
  });
  const netDelta =
    stats(trial.filter((r) => r.fill)).net -
    stats(base.filter((r) => r.fill)).net;
  return {
    ...rejectedCounts(base),
    recovered: bySide(recovered),
    displaced: bySide(displaced),
    otherDelta: netDelta - stats(recovered).net + stats(displaced).net,
    netDelta,
  };
}

export function missedGrid(rows: Observation[], split: Split) {
  for (const row of rows)
    assert.ok(
      row.recovered && development(row, split) && !row.fill!.forced,
      'Expected mature recovered entries only',
    );
  if (!rows.length) return [];
  return Array.from(ruleGrid(), (where) => {
    const variant: Variant = { kind: 'admit', where };
    return estimate(rows, split, variant, (r) =>
      matches(where, r.features) ? r.fill!.net : null,
    );
  });
}

export async function selectMissed(
  dir: string,
  plan: Plan,
  i: number,
  base: Observation[],
) {
  const { folder, key } = studyPaths(dir, plan, i, control);
  assert.ok(
    base.every(
      (r) =>
        r.time >= plan.split.start &&
        r.time < plan.split.cutoff &&
        (!r.fill || development(r, plan.split)),
    ),
    'Development control only',
  );
  const probed = base.some(declined);
  const trial = probed
    ? await collectObservations(dir, plan, i, probe, false)
    : [];
  const matched = pairedEntries(base, trial).filter((r) => !r.fill!.forced);
  const all = missedGrid(matched, plan.split);
  const selection = {
    ...chooseEstimates(all),
    key,
    gridHash: sha256Json(all),
    devSignals: base.length,
    devTrades: base.filter((r) => r.fill).length,
    matched: matched.length,
  };
  freeze(
    join(folder, 'development.json'),
    probed ? missedBreakdown(base, trial) : rejectedCounts(base),
  );
  freeze(join(folder, 'estimates.json'), all);
  freeze(join(folder, 'selection.json'), selection);
  return selection;
}
