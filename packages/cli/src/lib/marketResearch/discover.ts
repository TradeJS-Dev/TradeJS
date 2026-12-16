import { basename } from 'node:path';
import { sha256Text } from '../coreResearch/io';
import { describe, loadDataset } from './dataset';
import { M15 } from './features';
import { evaluateWindow, saveReport } from './scan';
import {
  defaults,
  developmentEnd,
  horizons,
  screenSql,
  type Rule,
} from './screen';

// A fixed, reviewable search space. No thresholds are fitted to returns.
const filters: [string, Rule['where'][number]][] = [
  ['up4h', { field: 'ret4hBps', op: '>=', value: 300 }],
  ['down4h', { field: 'ret4hBps', op: '<=', value: -300 }],
  ['up24h', { field: 'ret24hBps', op: '>=', value: 500 }],
  ['down24h', { field: 'ret24hBps', op: '<=', value: -500 }],
  ['active', { field: 'turnoverRatio', op: '>=', value: 3 }],
  ['volatile', { field: 'volatilityBps', op: '>=', value: 50 }],
  ['outperform', { field: 'relative1hBps', op: '>=', value: 200 }],
  ['underperform', { field: 'relative1hBps', op: '<=', value: -200 }],
  ['broad-up', { field: 'breadthPct', op: '>=', value: 65 }],
  ['broad-down', { field: 'breadthPct', op: '<=', value: 35 }],
  ['btc-up', { field: 'btc1hBps', op: '>=', value: 100 }],
  ['btc-down', { field: 'btc1hBps', op: '<=', value: -100 }],
];

export function combinations() {
  const rules: Rule[] = [];
  const seen = new Set<string>();
  for (const base of defaults) {
    for (const [suffix, filter] of filters) {
      // A new daily high cannot be below a close within that same day.
      if (
        base.where.some(
          ({ field }) =>
            field === filter.field ||
            (field === 'fromHighBps' && suffix.startsWith('down')) ||
            (field === 'fromLowBps' && suffix.startsWith('up')),
        )
      )
        continue;
      const where = [...base.where, filter];
      const key = where
        .map((f) => f.field + f.op + f.value)
        .sort()
        .join('&');
      if (seen.has(key)) continue;
      seen.add(key);
      for (const side of ['LONG', 'SHORT'] as const)
        rules.push({ name: [base.name, suffix, side].join('_'), side, where });
    }
  }
  return rules;
}

type Row = Awaited<ReturnType<typeof evaluateWindow>>[number];
const selection = {
  horizon: 4,
  minMatched: 150,
  minAlignedPerBlock: 30,
  limit: 5,
  rankBy:
    'minimum of excess and after-cost mean over three chronological blocks, descending, then rule name',
  accept: 'positive minimum in both periods, sufficient support in every block',
};
export function rankCombinations(results: Row[]) {
  return results
    .filter((r) => r.horizon === selection.horizon)
    .map((r) => {
      const support =
        r.pairsCount >= selection.minMatched &&
        r.blocks.length === 3 &&
        r.blocks.every(
          (b) =>
            b.aligned >= selection.minAlignedPerBlock &&
            b.excessBps !== null &&
            b.afterCostBps !== null,
        );
      const floorBps = support
        ? Math.min(
            ...r.blocks.map((b) =>
              Math.min(b.excessBps ?? -Infinity, b.afterCostBps ?? -Infinity),
            ),
          )
        : null;
      return {
        rule: r.rule,
        floorBps,
        pass: floorBps !== null && floorBps > 0,
      };
    })
    .sort(
      (a, b) =>
        (b.floorBps ?? -Infinity) - (a.floorBps ?? -Infinity) ||
        (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0),
    );
}

export async function discoverMarket(
  root: string,
  out: string,
  requested: string | undefined,
  cost: number,
  progress?: (phase: string, detail: string) => void,
) {
  if (!Number.isFinite(cost) || cost < 0)
    throw new Error('Expected non-negative round-trip cost in bps');
  const { id, dataset } = await loadDataset(root, requested);
  const { start, end } = dataset;
  const split = developmentEnd(start, end);
  const rules = combinations();
  const plan = {
    schema: 'tradejs-market-discovery/v1',
    scope: 'exploratory-retrospective',
    snapshot: id,
    featureHash: dataset.featureHash,
    coverage: describe(dataset),
    start,
    end,
    developmentEndExclusive: split,
    ruleCount: rules.length,
    rules,
    baselines: defaults,
    selection,
    costBps: cost,
    intervalMs: M15,
    diagnosticHorizons: horizons,
    weighting: 'equal-moments',
    hypothesis:
      'Directional continuation or reversal of the base events conditional on trend, turnover, volatility, BTC and breadth.',
    control:
      'At least two same-bar non-events per turnover tier (100k and 1M USDT), excluding BTC.',
    queryHash: sha256Text(
      screenSql(rules, selection.horizon, start, split, start, split),
    ),
  };
  const planFile = await saveReport(out, plan);
  progress?.('plan', planFile);
  const shared = { root, dataset, cost };
  const development = await evaluateWindow({
    ...shared,
    start,
    cutoff: split,
    rules,
    steps: [selection.horizon],
    progress: (m) => progress?.('development', m),
  });
  const rankings = rankCombinations(development);
  // Keep the diagnostic shortlist even if none cleared costs. Never promote
  // a failed candidate because it happened to do well after the freeze.
  const shortlist = rankings
    .filter((r) => r.floorBps !== null)
    .slice(0, selection.limit);
  const frozen = shortlist.map((s) => {
    const rule = rules.find((r) => r.name === s.rule);
    if (!rule) throw new Error('Missing shortlisted rule');
    return rule;
  });
  const freezeFile = await saveReport(out, {
    plan: basename(planFile),
    development,
    rankings,
    frozen,
  });
  progress?.('frozen', freezeFile);
  const fixed = [...defaults, ...frozen];
  const holdout = await evaluateWindow({
    ...shared,
    start: split,
    cutoff: end,
    rules: fixed,
    steps: [selection.horizon],
    progress: (m) => progress?.('holdout', m),
  });
  const confirmation = rankCombinations(holdout);
  const finalists = shortlist.map((s) => {
    const test = confirmation.find((x) => x.rule === s.rule);
    if (!test) throw new Error('Missing holdout result');
    return {
      rule: s.rule,
      developmentFloorBps: s.floorBps,
      holdoutFloorBps: test.floorBps,
      supported: test.floorBps !== null,
      passed: s.pass && test.pass,
    };
  });
  // Re-run the frozen set without the inner boundary for continuous, full-period diagnostics.
  const full = await evaluateWindow({
    ...shared,
    start,
    cutoff: end,
    rules: fixed,
    steps: horizons,
    progress: (m) => progress?.('full', m),
  });
  const report = {
    ...plan,
    planFile: basename(planFile),
    freezeFile: basename(freezeFile),
    development,
    rankings,
    finalists,
    holdout,
    full,
  };
  const file = await saveReport(out, report);
  return {
    file,
    snapshot: id,
    attempts: rules.length,
    developmentEndExclusive: split,
    supported: rankings.filter((r) => r.floorBps !== null).length,
    passedDevelopment: rankings.filter((r) => r.pass).length,
    finalists,
  };
}
