import { basename, join } from 'node:path';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { sha256File, sha256Text } from '../coreResearch/io';
import { loadDataset, describe, publishOnce } from './dataset';
import { saveReport } from './scan';
import {
  decodeRule,
  families,
  foldMs,
  type Group,
  gridSize,
  gridSpec,
  gridSql,
} from './walkGrid';
import { empty, measureFold, type Fold } from './walkMeasure';
import {
  assess,
  collect,
  describeTotals,
  evaluatePolicies,
  floor,
  grouped,
  policy,
  selectRules,
  type Picks,
} from './walkSelection';

export async function writeGrid(
  out: string,
  folds: Fold[],
  cost: number,
  series?: { group: Group; horizon: number },
) {
  const temp = await mkdtemp(join(out, '.grid-'));
  const file = join(temp, 'all.csv');
  try {
    const handle = await open(file, 'wx');
    try {
      const dev = folds.slice(0, policy.development);
      const periods = series
        ? [dev, folds.slice(policy.development), folds]
        : [dev, folds];
      const prefixes = series ? ['dev', 'test', 'all'] : ['dev', 'all'];
      const names = Object.keys(describeTotals(empty(), cost));
      const header = [
        ...(series ? ['horizonMinutes', 'group'] : []),
        'id',
        'regime',
        'family',
        'side',
        'condition',
        'developmentFloorBps',
        ...prefixes.flatMap((prefix) =>
          names.map((name) => prefix + '_' + name),
        ),
      ];
      let lines = header.join(',') + '\n';
      for (let id = 0; id < gridSize; id++) {
        const {
          id: publicId,
          regime,
          family,
          side,
          where,
        } = decodeRule(id, series?.group);
        const condition = where
          .map(({ field, lower, upper }) =>
            [
              lower === null ? '' : lower + ' <= ',
              field,
              upper === null ? '' : ' < ' + upper,
            ].join(''),
          )
          .join(' AND ');
        const score = floor(
          grouped(dev, id, policy.staticBlock),
          policy.staticBlock,
          cost,
        );
        const metrics = periods.flatMap((rows) =>
          Object.values(describeTotals(collect(rows, id), cost)),
        );
        lines +=
          [
            ...(series ? [series.horizon * 15, series.group] : []),
            publicId,
            regime,
            family,
            side,
            condition,
            score,
            ...metrics,
          ].join(',') + '\n';
        if ((id + 1) % 1000 === 0) {
          await handle.writeFile(lines);
          lines = '';
        }
      }
      if (lines) await handle.writeFile(lines);
    } finally {
      await handle.close();
    }
    const dest = join(out, (await sha256File(file)) + '.csv');
    await publishOnce(file, dest);
    return dest;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function walkMarket(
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
    throw new Error('Walk requires a 1095-day M15 snapshot');
  const plan = {
    schema: 'tradejs-market-walk/v1',
    scope: 'exploratory-retrospective',
    snapshot: id,
    coverage: describe(dataset),
    start,
    end,
    developmentEndExclusive: start + policy.development * foldMs,
    features: dataset.featureHash,
    gridSize,
    gridSpec,
    families,
    policy,
    costBps: cost,
    queryHash: sha256Text(gridSql(0, 0, foldMs, foldMs)),
    hypothesis:
      'Continuation and reversal conditional on lagged features, market breadth and BTC. Equal-weight timestamps.',
    controls:
      'Same timestamp and turnover tier. Exclude all matching symbols and BTC. Minimum two peers. Random peer via seeded hash order.',
    regimes:
      'BTC thresholds first, otherwise use breadth. Equal thresholds are included. Each event belongs to one regime.',
    boundaries:
      '73 UTC days each. Both prices must be observed inside the same fold. Later rolling choices may use completed past folds only.',
  };
  const planFile = await saveReport(out, plan);
  progress?.('plan', planFile);
  const folds: Fold[] = [],
    rolling: Picks[] = [];
  const freezes: string[] = [];
  let fixed: Picks | undefined;
  for (let i = 0; i < policy.folds; i++) {
    const from = start + i * foldMs,
      until = from + foldMs;
    // Commit choices to disk before materializing any observations from the next period.
    if (i >= policy.train) {
      const train = folds.slice(-policy.train);
      const choices = selectRules(train, cost, 'rolling');
      rolling.push(choices);
      if (i === policy.development) fixed = selectRules(folds, cost, 'static');
      const freeze = await saveReport(out, {
        plan: basename(planFile),
        fold: i + 1,
        trainStart: train[0].start,
        trainEndExclusive: from,
        from,
        until,
        choices,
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
    folds.push(await measureFold(root, dataset, from, until));
  }
  if (!fixed) throw new Error('Missing fixed selection');
  const regimes = evaluatePolicies(folds, fixed, rolling, cost);
  const steps = rolling.map((choices, i) => {
    const j = i + policy.train,
      fold = folds[j];
    return {
      fold: j + 1,
      stage: j < policy.development ? 'development' : 'test',
      start: fold.start,
      end: fold.end,
      freeze: freezes[i],
      trainStart: folds[i].start,
      choices: assess(choices, fold, cost),
    };
  });
  const csv = await writeGrid(out, folds, cost);
  const report = {
    ...plan,
    planFile: basename(planFile),
    gridFile: basename(csv),
    regimes,
    steps,
    periods: folds.map(({ start, end, rows, slots }) => ({
      start,
      end,
      rows,
      slots,
    })),
  };
  const file = await saveReport(out, report);
  return {
    file,
    csv,
    snapshot: id,
    combinations: gridSize,
    steps: steps.length,
    supported: fixed.reduce((n, p) => n + p.supported, 0),
    qualified: fixed.reduce((n, p) => n + p.qualified, 0),
    fixedPassed: regimes.filter((r) => r.fixed.passed).length,
    rollingPassed: regimes.filter((r) => r.rolling.check.passed).length,
    regimes: regimes.map((r) => ({
      regime: r.regime,
      fixed: r.fixed.rule?.id ?? null,
      fixedEnabled: r.fixed.enabled,
      fixedNetBps: r.fixed.check.overall.netBps,
      rollingEnabled: r.rolling.enabled,
      rollingNetBps: r.rolling.check.overall.netBps,
    })),
  };
}
