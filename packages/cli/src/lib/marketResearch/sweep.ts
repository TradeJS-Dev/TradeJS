import { basename } from 'node:path';
import { sha256Text } from '../coreResearch/io';
import { contextFamilies, contextSpec, horizons } from './contextGrid';
import { describe, loadDataset } from './dataset';
import { saveReport } from './scan';
import { writeGrid } from './walk';
import { families, foldMs, gridSize, gridSpec, gridSql } from './walkGrid';
import { createFold, empty, measurePeriod, type Series } from './walkMeasure';
import {
  assess,
  confirm,
  evaluatePolicies,
  policy,
  selectRules,
  type Picks,
} from './walkSelection';

type Study = Series & { rolling: Picks[]; fixed?: Picks };
type Choice = Picks[number] & { group: Series['group']; horizon: number };

// Resolve duration and group on training data alone. The ordering is part of the plan.
export function chooseDuration(
  options: { group: Series['group']; horizon: number; picks: Picks }[],
) {
  return gridSpec.regimes.map((_, i) => {
    let best: Choice | undefined;
    for (const { group, horizon, picks } of options) {
      const pick = picks[i];
      if (
        !best ||
        (pick.minimumBps ?? -Infinity) > (best.minimumBps ?? -Infinity)
      )
        best = { ...pick, group, horizon };
    }
    if (!best) throw new Error('Empty duration grid');
    return best;
  });
}

function compareDurations(
  studies: Study[],
  fixed: Choice[],
  rolling: Choice[][],
  cost: number,
) {
  function observation(choice: Choice, fold: number) {
    if (!choice.enabled || !choice.rule) return empty();
    const study = studies.find(
      (s) => s.group === choice.group && s.horizon === choice.horizon,
    );
    if (!study) throw new Error('Unknown duration');
    return study.folds[fold].counts[choice.rule.id % gridSize];
  }
  return fixed.map((pick, i) => {
    const test = rolling
      .slice(policy.development - policy.train)
      .map((r, j) => {
        const fold = policy.development + j;
        return {
          fold: fold + 1,
          choice: r[i],
          fixed: observation(pick, fold),
          rolling: observation(r[i], fold),
        };
      });
    return {
      regime: pick.regime,
      pick,
      fixed: confirm(
        test.map((t) => t.fixed),
        cost,
      ),
      rolling: confirm(
        test.map((t) => t.rolling),
        cost,
      ),
      test,
    };
  });
}

async function summarize(out: string, study: Study, cost: number) {
  const { group, horizon, folds, rolling, fixed } = study;
  if (!fixed) throw new Error('Missing fixed choices');
  const regimes = evaluatePolicies(folds, fixed, rolling, cost);
  const csv = await writeGrid(out, folds, cost, study);
  const summary = {
    group,
    minutes: horizon * 15,
    supported: fixed.reduce((n, p) => n + p.supported, 0),
    qualified: fixed.reduce((n, p) => n + p.qualified, 0),
    fixedPassed: regimes.filter((r) => r.fixed.passed).length,
    rollingPassed: regimes.filter((r) => r.rolling.check.passed).length,
  };
  return {
    ...summary,
    gridFile: basename(csv),
    regimes,
    periods: folds.map(({ start, end, rows, slots, counts }) => ({
      start,
      end,
      rows,
      slots,
      signals: counts.reduce((n, c) => n + c.signals, 0),
    })),
    steps: rolling.map((picks, i) => ({
      fold: i + policy.train + 1,
      choices: assess(picks, folds[i + policy.train], cost),
    })),
  };
}

export async function sweepMarket(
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
  if (end - start !== policy.folds * foldMs)
    throw new Error('Sweep requires a 1095-day M15 snapshot');
  const groups = ['base', 'context'] as const;
  const studies: Study[] = horizons.flatMap((horizon) =>
    groups.map((group) => ({ group, horizon, folds: [], rolling: [] })),
  );
  const { horizon: referenceBars, ...grid } = gridSpec;
  const plan = {
    schema: 'tradejs-market-sweep/v1',
    scope: 'exploratory-retrospective',
    snapshot: id,
    start,
    end,
    coverage: describe(dataset),
    features: dataset.featureHash,
    developmentEndExclusive: start + policy.development * foldMs,
    combinations: gridSize * studies.length,
    referenceBars,
    horizons,
    grid,
    base: { offset: 0, families },
    context: { offset: gridSize, families: contextFamilies, ...contextSpec },
    policy: {
      ...policy,
      confirmation:
        'Positive net and excess in both test halves and on the combined non-overlapping UTC grid for that duration. At least 150 pairs, 30 aligned observations per half and 3 active test periods.',
    },
    selection:
      'Maximize minimum training score per regime over all groups and horizons. Ties prefer shorter then lower ID. Per-duration and per-group results are diagnostics.',
    hypothesis:
      'Candle geometry and participation may improve conditional continuation or reversal relative to the original 1h grid. No retuning on test periods.',
    observation:
      'Close to close in M15 bars. Both endpoints in one 73-day period with exact spacing. Equal timestamp weights. Aligned signal closes at multiples of the duration from UTC midnight.',
    controls:
      'At least two same-time same-turnover-tier non-hits with complete inputs and labels. Random non-hit via seeded hash order. Exclude BTC. BTC regimes take precedence over breadth.',
    costBps: cost,
    queryHash: sha256Text(gridSql(0, 0, foldMs, foldMs, true)),
  };
  const planFile = await saveReport(out, plan);
  progress?.('plan', planFile);
  let fixed: Choice[] | undefined;
  const freezes: string[] = [],
    rolling: Choice[][] = [];
  for (let i = 0; i < policy.folds; i++) {
    const from = start + i * foldMs,
      until = from + foldMs;
    if (i >= policy.train) {
      const choices = studies.map((s) => {
        const picks = selectRules(
          s.folds.slice(-policy.train),
          cost,
          'rolling',
          s.group,
        );
        s.rolling.push(picks);
        if (i === policy.development)
          s.fixed = selectRules(s.folds, cost, 'static', s.group);
        return {
          group: s.group,
          horizon: s.horizon,
          picks,
          fixed: i === policy.development ? s.fixed : undefined,
        };
      });
      const next = chooseDuration(choices);
      rolling.push(next);
      if (i === policy.development)
        fixed = chooseDuration(choices.map((c) => ({ ...c, picks: c.fixed! })));
      const freeze = await saveReport(out, {
        plan: basename(planFile),
        fold: i + 1,
        from,
        until,
        trainStart: from - policy.train * foldMs,
        choices,
        next,
        fixed: i === policy.development ? fixed : undefined,
      });
      freezes.push(basename(freeze));
      progress?.('freeze', freeze);
    }
    progress?.(
      'period',
      String(i + 1) +
        '/' +
        policy.folds +
        ' ' +
        new Date(from).toISOString().slice(0, 10),
    );
    const targets = studies.map((s) => {
      const fold = createFold(from, until);
      s.folds.push(fold);
      return { group: s.group, horizon: s.horizon, fold };
    });
    await measurePeriod(root, dataset, from, until, targets, true);
  }
  if (!fixed) throw new Error('Missing joint selection');
  const joint = compareDurations(studies, fixed, rolling, cost);
  const results = [];
  for (const study of studies) {
    progress?.('csv', study.group + ' ' + study.horizon * 15 + 'm');
    results.push(await summarize(out, study, cost));
    study.folds.length = 0;
  }
  const file = await saveReport(out, {
    ...plan,
    planFile: basename(planFile),
    freezes,
    joint,
    results,
  });
  return {
    file,
    snapshot: id,
    combinations: plan.combinations,
    supported: results.reduce((n, r) => n + r.supported, 0),
    qualified: results.reduce((n, r) => n + r.qualified, 0),
    fixedPassed: joint.filter((r) => r.fixed.passed).length,
    rollingPassed: joint.filter((r) => r.rolling.passed).length,
    durations: results.map(
      ({
        group,
        minutes,
        supported,
        qualified,
        fixedPassed,
        rollingPassed,
      }) => ({
        group,
        minutes,
        supported,
        qualified,
        fixedPassed,
        rollingPassed,
      }),
    ),
  };
}
