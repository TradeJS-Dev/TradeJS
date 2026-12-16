import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Json, sha256Text } from '../coreResearch/io';
import { queryMarketFiles } from './chdb';
import {
  fileFor,
  loadDataset,
  publishOnce,
  type MarketDataset,
} from './dataset';
import { M15 } from './features';
import {
  developmentEnd,
  horizons,
  parseRules,
  screenSql,
  type Rule,
} from './screen';

const blank = () => ({
  signals: 0,
  labeled: 0,
  pairsCount: 0,
  moments: 0,
  aligned: 0,
  wins: 0,
  signalSum: 0,
  controlSum: 0,
});
type Counts = ReturnType<typeof blank>;
function add(target: Counts, row: unknown) {
  if (!row || typeof row !== 'object')
    throw new Error('Missing screen aggregates');
  for (const k of Object.keys(target) as (keyof Counts)[]) {
    const value: unknown = Object.getOwnPropertyDescriptor(row, k)?.value;
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      (!k.endsWith('Sum') && (!Number.isSafeInteger(value) || value < 0))
    )
      throw new Error('Invalid screen value ' + k);
    target[k] += value;
  }
  if (
    target.pairsCount > target.labeled ||
    target.labeled > target.signals ||
    target.moments > target.pairsCount ||
    target.aligned > target.moments ||
    target.wins > target.moments
  )
    throw new Error('Inconsistent event counts');
}
function summarize({ signalSum, controlSum, ...counts }: Counts, cost: number) {
  const n = counts.moments;
  return {
    ...counts,
    meanBps: n ? signalSum / n : null,
    afterCostBps: n ? signalSum / n - cost : null,
    controlBps: n ? controlSum / n : null,
    excessBps: n ? (signalSum - controlSum) / n : null,
    beatControlPct: n ? (100 * counts.wins) / n : null,
  };
}

export async function scanMarket(
  root: string,
  out: string,
  requested: string | undefined,
  input: unknown,
  cost: number,
) {
  const rules = parseRules(input);
  if (!Number.isFinite(cost) || cost < 0)
    throw new Error('Expected non-negative round-trip cost in bps');
  const { id, dataset } = await loadDataset(root, requested);
  const { start, end } = dataset;
  const cutoff = developmentEnd(start, end);
  const plan = {
    schema: 'tradejs-market-screen/v1',
    snapshot: id,
    featureHash: dataset.featureHash,
    start,
    end,
    developmentEndExclusive: cutoff,
    intervalMs: M15,
    rules,
    horizons,
    costBps: cost,
    scope: 'exploratory-retrospective',
    weighting: 'equal-moments',
    control:
      'same-time non-events, minimum two, turnover tiers at 100k and 1M USDT',
    queryHash: sha256Text(screenSql(rules, 1, 0, 100 * M15, 0, 100 * M15)),
  };
  const results = await evaluateWindow({
    root,
    dataset,
    start,
    cutoff,
    rules,
    steps: horizons,
    cost,
  });
  const file = await saveReport(out, { ...plan, results });
  return {
    file,
    snapshot: id,
    developmentEndExclusive: cutoff,
    attempts: results.length,
    results,
  };
}

export async function saveReport(out: string, report: object) {
  await mkdir(out, { recursive: true });
  const file = join(out, sha256Json(report) + '.json');
  const stage = await mkdtemp(join(out, '.write-'));
  try {
    const tmp = join(stage, 'report.json');
    await writeFile(tmp, JSON.stringify(report, null, 2) + '\n');
    await publishOnce(tmp, file);
    return file;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

type WindowOptions = {
  root: string;
  dataset: MarketDataset;
  start: number;
  cutoff: number;
  rules: Rule[];
  steps: number[];
  cost: number;
  progress?: (month: string) => void;
};
export async function evaluateWindow({
  root,
  dataset,
  start,
  cutoff,
  rules,
  steps,
  cost,
  progress,
}: WindowOptions) {
  const { parts } = dataset;
  const attempts = rules.flatMap((rule) =>
    steps.map((horizon) => ({
      rule: rule.name,
      horizon,
      blocks: [blank(), blank(), blank()],
    })),
  );
  const batches: Rule[][] = [];
  for (let i = 0; i < rules.length; i += 32)
    batches.push(parseRules(rules.slice(i, i + 32)));
  const stage = await mkdtemp(join(root, '.screen-'));
  try {
    let hasEvidence = false;
    for (const [i, p] of parts.entries()) {
      if (p.start >= cutoff) break;
      if (p.end <= start) continue;
      const from = Math.max(start, p.start);
      const until = Math.min(cutoff, p.end);
      progress?.(new Date(from).toISOString().slice(0, 7));
      const dir = await mkdtemp(join(stage, 'read-'));
      await link(fileFor(root, p.sha256), join(dir, 'bars-a.parquet'));
      if (until < cutoff)
        await link(
          fileFor(root, parts[i + 1].sha256),
          join(dir, 'bars-b.parquet'),
        );
      const rows = queryMarketFiles(
        dir,
        batches.flatMap((batch) =>
          steps.map((h) => screenSql(batch, h, start, cutoff, from, until)),
        ),
      );
      const seen = new Set<string>();
      for (const row of rows) {
        if (
          !row ||
          typeof row !== 'object' ||
          !('rule' in row) ||
          !('horizon' in row) ||
          !('block' in row) ||
          typeof row.block !== 'number'
        )
          throw new Error('Invalid screen aggregate');
        const target = attempts.find(
          (a) => a.rule === row.rule && a.horizon === row.horizon,
        )?.blocks[row.block];
        const key = [row.rule, row.horizon, row.block].join('/');
        if (!target || seen.has(key))
          throw new Error('Unknown or duplicate screen aggregate');
        seen.add(key);
        add(target, row);
        hasEvidence = true;
      }
    }
    const results = attempts.map(({ rule, horizon, blocks }) => {
      const all = blank();
      for (const block of blocks) add(all, block);
      return {
        rule,
        horizon,
        ...summarize(all, cost),
        blocks: blocks.map((b) => summarize(b, cost)),
      };
    });
    if (!hasEvidence)
      throw new Error('No eligible observations in the development window');
    return results;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
