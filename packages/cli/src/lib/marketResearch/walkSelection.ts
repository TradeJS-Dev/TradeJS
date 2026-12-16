import {
  decodeRule,
  gridSize,
  gridSpec,
  perRegime,
  type Group,
} from './walkGrid';
import { empty, type Fold, type Totals } from './walkMeasure';

export const policy = {
  folds: 15,
  development: 9,
  train: 5,
  stepDays: 73,
  staticBlock: 3,
  minPairs: 150,
  minAlignedPerFold: 10,
  ranking:
    'Maximize the worst of after-cost mean and excess vs peers across training blocks. Equal timestamps. Lowest ID breaks ties.',
  trading:
    'One choice per regime, only if training minimum > 0. Otherwise the best supported rule is diagnostic only.',
  static:
    'Three 219-day blocks for selection and two 219-day blocks for evaluation.',
  rolling:
    'Five 73-day blocks for selection. Use the immediately following 73 days once. Repeat ten times.',
  confirmation:
    'Positive net and excess in both test halves and on the combined UTC hourly grid. Require 150 pairs and 60 hourly observations. Rolling also requires activity in at least 3 of 6 test folds.',
};

export function add(a: Totals, b: Totals) {
  a.signals += b.signals;
  a.labeled += b.labeled;
  a.paired += b.paired;
  a.moments += b.moments;
  a.aligned += b.aligned;
  a.wins += b.wins;
  a.sum += b.sum;
  a.control += b.control;
  a.placebo += b.placebo;
  a.hourSum += b.hourSum;
  a.hourControl += b.hourControl;
  return a;
}
export function collect(folds: Fold[], id: number) {
  const result = empty();
  for (const f of folds) add(result, f.counts[id]);
  return result;
}
export function describeTotals(t: Totals, cost: number) {
  const { signals, labeled, paired, moments: n, aligned: a, wins } = t;
  if (
    paired > labeled ||
    labeled > signals ||
    n > paired ||
    a > n ||
    wins > n ||
    ![t.sum, t.control, t.placebo, t.hourSum, t.hourControl].every(
      Number.isFinite,
    )
  )
    throw new Error('Invalid matched observations');
  return {
    signals,
    labeled,
    paired,
    moments: n,
    aligned: a,
    meanBps: n ? t.sum / n : null,
    netBps: n ? t.sum / n - cost : null,
    controlBps: n ? t.control / n : null,
    excessBps: n ? (t.sum - t.control) / n : null,
    randomPeerBps: n ? t.placebo / n : null,
    beatControlPct: n ? (100 * wins) / n : null,
    alignedNetBps: a ? t.hourSum / a - cost : null,
    alignedExcessBps: a ? (t.hourSum - t.hourControl) / a : null,
  };
}
export function floor(blocks: Totals[], blockLength: number, cost: number) {
  let min = Infinity,
    paired = 0;
  for (const t of blocks) {
    if (t.aligned < policy.minAlignedPerFold * blockLength || !t.moments)
      return null;
    paired += t.paired;
    min = Math.min(
      min,
      t.sum / t.moments - cost,
      (t.sum - t.control) / t.moments,
    );
  }
  return paired >= policy.minPairs && Number.isFinite(min) ? min : null;
}

export function grouped(folds: Fold[], id: number, size: number) {
  const blocks: Totals[] = [];
  for (let i = 0; i < folds.length; i += size)
    blocks.push(collect(folds.slice(i, i + size), id));
  return blocks;
}

export function selectRules(
  folds: Fold[],
  cost: number,
  mode: 'static' | 'rolling',
  group: Group = 'base',
) {
  const blockLength = mode === 'static' ? policy.staticBlock : 1;
  if (folds.length !== (mode === 'static' ? policy.development : policy.train))
    throw new Error('Incomplete training window');
  const winners = gridSpec.regimes.map((regime) => ({
    regime,
    supported: 0,
    qualified: 0,
    best: -1,
    minimum: -Infinity,
  }));
  for (let id = 0; id < gridSize; id++) {
    const score = floor(grouped(folds, id, blockLength), blockLength, cost);
    if (score === null) continue;
    const rank = winners[Math.floor(id / perRegime)];
    rank.supported++;
    if (score > 0) rank.qualified++;
    if (score > rank.minimum) {
      rank.best = id;
      rank.minimum = score;
    }
  }
  return winners.map(({ regime, supported, qualified, best, minimum }) => ({
    regime,
    supported,
    qualified,
    rule: best < 0 ? null : decodeRule(best, group),
    minimumBps: best < 0 ? null : minimum,
    enabled: minimum > 0,
    training: best < 0 ? null : describeTotals(collect(folds, best), cost),
  }));
}

export type Picks = ReturnType<typeof selectRules>;
export function assess(picks: Picks, fold: Fold, cost: number) {
  return picks.map((p) => ({
    ...p,
    observed: p.rule
      ? describeTotals(fold.counts[p.rule.id % gridSize], cost)
      : null,
  }));
}

export function confirm(totals: Totals[], cost: number) {
  const halves = [totals.slice(0, 3), totals.slice(3)].map((group) =>
    describeTotals(group.reduce(add, empty()), cost),
  );
  const overall = describeTotals(totals.reduce(add, empty()), cost);
  const active = totals.filter((t) => t.moments > 0).length;
  const positive = (n: number | null) => n !== null && n > 0;
  const passed =
    active >= 3 &&
    overall.paired >= policy.minPairs &&
    overall.aligned >= totals.length * policy.minAlignedPerFold &&
    halves.every(
      (h) =>
        positive(h.netBps) &&
        positive(h.excessBps) &&
        h.aligned >= policy.staticBlock * policy.minAlignedPerFold,
    ) &&
    positive(overall.alignedNetBps) &&
    positive(overall.alignedExcessBps);
  return { active, overall, halves, passed };
}

export function evaluatePolicies(
  folds: Fold[],
  fixed: Picks,
  rolling: Picks[],
  cost: number,
) {
  const check = folds.slice(policy.development);
  const rollingOffset = policy.development - policy.train;
  if (check.length !== 6 || rolling.length !== 10)
    throw new Error('Incomplete walk-forward');
  return fixed.map((p, i) => {
    const id = p.rule ? p.rule.id % gridSize : undefined;
    const fixedCheck = confirm(
      check.map((f) => (id === undefined ? empty() : f.counts[id])),
      cost,
    );
    const choices = rolling.slice(rollingOffset).map((picks) => picks[i]);
    const next = choices.map((choice, j) =>
      choice.rule ? check[j].counts[choice.rule.id % gridSize] : empty(),
    );
    const live = next.map((row, j) => (choices[j].enabled ? row : empty()));
    const byRegime =
      id === undefined
        ? []
        : gridSpec.regimes.map((regime, k) => {
            const peerId = k * perRegime + (id % perRegime);
            return {
              regime,
              id: peerId + (p.rule ? p.rule.id - id : 0),
              development: describeTotals(
                collect(folds.slice(0, policy.development), peerId),
                cost,
              ),
              holdout: describeTotals(collect(check, peerId), cost),
            };
          });
    return {
      regime: p.regime,
      fixed: {
        ...p,
        check: fixedCheck,
        passed: p.enabled && fixedCheck.passed,
        years:
          id === undefined
            ? []
            : grouped(folds, id, 5).map((t) => describeTotals(t, cost)),
        byRegime,
      },
      rolling: {
        enabled: choices.filter((p) => p.enabled).length,
        check: confirm(live, cost),
        diagnosticTop: describeTotals(next.reduce(add, empty()), cost),
      },
    };
  });
}
