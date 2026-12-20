import { controlSource } from './controlSource';
import {
  declined,
  missedBreakdown,
  probe,
  rejectedCounts,
  selectMissed,
} from './missedSearch';
import { signalDiagnostics } from './signalDiagnostics';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  constants,
  copyFileSync,
  openSync,
  closeSync,
  existsSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  fetchBybitMarketSnapshot,
  type BybitMarketSnapshot,
} from '@tradejs/connectors';
import { sha256File, sha256Json } from '../../coreResearch/io';
import { freeze, read, save, studyPaths, type Plan } from './artifacts';
import {
  control,
  collectObservations,
  selectVariant,
  strategyValidation,
} from './strategyValidation';
import { renderResult, writeSummary } from './report';
import { planStudy } from './plan';
import {
  prepareStrategyDataset,
  checkMarket,
  type StrategyDataset,
} from './strategyDataset';
import type { Variant } from './features';
import { activeExperiments, type RuntimeSnapshot } from './runtime';
import { finishMarketStudy } from './retention';

export interface StudyOptions {
  name: string;
  dependencies: string;
  risk: number;
  snapshot?: string;
  missedFrom?: string[];
  missedHook?: string;
  intake?: boolean;
}
function child(worker: string, dir: string, i: number, phase: string) {
  return new Promise<void>((ok, fail) => {
    const proc = spawn(
      process.execPath,
      [
        '--v8-pool-size=1',
        '--max-old-space-size=6200',
        '--env-file-if-exists=.env',
        worker,
        dir,
        String(i),
        phase,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TRADEJS_TIMESCALE_READ_ONLY: 'true',
          TRADEJS_BACKTEST_DISK_HISTORY: '1',
          UV_THREADPOOL_SIZE: '1',
          MAX_LOSS_VALUE: String(read<Plan>(join(dir, 'plan.json')).risk),
        },
        stdio: 'inherit',
      },
    );
    proc.once('error', fail);
    proc.once('exit', (code, signal) =>
      code === 0
        ? ok()
        : fail(Error('Replay worker failed ' + (signal ?? code))),
    );
  });
}
export async function executeStrategy(
  dir: string,
  worker: string,
  plan: Plan,
  i: number,
  dataset: StrategyDataset,
) {
  const perform = async (variant: Variant) => {
    const { root, stage } = studyPaths(dir, plan, i, variant);
    if (!existsSync(join(root, 'complete.json')))
      await child(worker, dir, i, stage);
  };
  const { folder, key } = studyPaths(dir, plan, i, control);
  const result = join(folder, 'result.json');
  if (existsSync(result)) {
    assert.equal(read<{ key: string }>(result).key, key);
    return;
  }
  const source = await controlSource(dir, plan, i);
  if (source.dir === dir) await perform(control);
  const original = (includeTest: boolean) =>
    collectObservations(
      source.dir,
      source.plan,
      source.i,
      control,
      includeTest,
    );
  const select = async () => {
    if (!plan.missedFrom) return selectVariant(dir, plan, i);
    const dev = await original(false);
    freeze(join(folder, 'intake.json'), rejectedCounts(dev));
    if (dev.some(declined)) await perform(probe);
    return selectMissed(dir, plan, i, dev);
  };
  const selection = await select();
  console.log(
    new Date().toISOString(),
    plan.experiments[i].name,
    'selection frozen',
    selection.evaluated,
    selection.eligible,
  );
  if (selection.variant.kind !== 'control') await perform(selection.variant);
  assert.ok(existsSync(join(folder, 'selection.json')));
  const rows = await original(true);
  const candidate =
    selection.variant.kind === 'control'
      ? undefined
      : await collectObservations(dir, plan, i, selection.variant, true);
  const report = strategyValidation(rows, candidate, plan.split);
  if (plan.missedFrom) {
    const fromTest = (r: { time: number }) => r.time >= plan.split.cutoff;
    const test = rows.filter(fromTest);
    freeze(join(folder, 'missed.json'), {
      development: read(join(folder, 'development.json')),
      test: candidate
        ? missedBreakdown(test, candidate.filter(fromTest))
        : rejectedCounts(test),
      full: candidate ? missedBreakdown(rows, candidate) : rejectedCounts(rows),
    });
  }
  const diagnostic = signalDiagnostics(join(dir, 'tape'), rows, plan.split);
  freeze(join(folder, 'signals.json'), diagnostic);
  await renderResult({
    folder,
    plan,
    i,
    size: dataset.window.symbols.length,
    selection,
    report,
    rows,
    candidate,
  });
  freeze(result, {
    key,
    selection,
    report,
    diagnostic,
    economics: {
      scope: 'diagnostic',
      funding: plan.funding,
      datasetHash: plan.datasetHash,
      runtimeHash: plan.runtimeHash,
      risk: plan.risk,
      split: plan.split,
    },
  });
  console.log(
    new Date().toISOString(),
    plan.experiments[i].name,
    report.verdict,
  );
}
export async function runStrategyMarket(root: string, options: StudyOptions) {
  const { name, dependencies, risk, snapshot } = options;
  const cwd = process.cwd(),
    framework = process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT;
  assert.ok(
    process.env.PROJECT_CWD === cwd && framework,
    'Run from Project with explicit framework root',
  );
  assert.match(name, /^[a-z0-9][a-z0-9_-]{2,100}$/);
  const dir = join(cwd, 'data/research', name),
    deps = resolve(dependencies);
  assert.equal(
    realpathSync(dir),
    dir,
    'Market study directory must not be a symlink',
  );
  assert.ok(
    deps.startsWith(join(cwd, 'output') + '/') &&
      existsSync(join(deps, 'node_modules/@tradejs/node/package.json')),
    'Use an isolated dependency set under Project output',
  );
  const runtime = read<RuntimeSnapshot>(join(dir, 'runtime.json'));
  const experiments = activeExperiments(runtime, risk);
  const lock = join(dir, 'study.lock');
  const fd = openSync(lock, 'wx');
  try {
    writeFileSync(fd, String(process.pid));
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    const worker = join(deps, 'market-worker.cjs');
    const frozen = join(dir, 'plan.json');
    if (!existsSync(frozen)) {
      if (!existsSync(join(dir, 'bybit.json')))
        freeze(join(dir, 'bybit.json'), await fetchBybitMarketSnapshot());
      const market = read<BybitMarketSnapshot>(join(dir, 'bybit.json'));
      if (!existsSync(join(dir, 'tape/dataset.json')))
        await prepareStrategyDataset(root, dir, market, snapshot);
      const built = join(
        framework,
        'packages/cli/dist/lib/strategyMarketWorker.js',
      );
      if (!existsSync(worker))
        copyFileSync(built, worker, constants.COPYFILE_EXCL);
      assert.equal(
        await sha256File(worker),
        await sha256File(built),
        'Unexpected replay bundle',
      );
      await planStudy(
        dir,
        worker,
        risk,
        32,
        options.missedFrom,
        options.missedHook,
      );
    }
    const plan = read<Plan>(frozen);
    assert.equal(plan.schema, 'tradejs-market-strategies/v1');
    assert.equal(plan.risk, risk);
    assert.equal(plan.missedHook, options.missedHook);
    assert.deepEqual(
      plan.missedFrom?.map((p) => p.name),
      options.missedFrom,
      'Changed discovery mode or control list',
    );
    assert.equal(sha256Json(experiments), sha256Json(plan.experiments));
    assert.equal(plan.runtimeHash, await sha256File(join(dir, 'runtime.json')));
    assert.equal(plan.workerHash, await sha256File(worker));
    const input = join(dir, 'tape/dataset.json');
    assert.equal(plan.datasetHash, await sha256File(input));
    const dataset = read<StrategyDataset>(input);
    if (snapshot) assert.equal(dataset.id, snapshot);
    const market = read<BybitMarketSnapshot>(join(dir, 'bybit.json'));
    checkMarket(market, dataset.rows);
    assert.equal(dataset.marketHash, sha256Json(market));
    for (const file of [
      'breadth.bin',
      'candles/15/index.json',
      'candles/60/index.json',
    ])
      assert.equal(
        await sha256File(join(dir, 'tape', file)),
        dataset.digests[file],
      );
    const symbols = dataset.window.symbols.length;
    if (options.intake) {
      assert.ok(plan.missedFrom);
      const ready = [];
      for (const [i, e] of plan.experiments.entries()) {
        const source = await controlSource(dir, plan, i, true);
        const { folder, root } = studyPaths(dir, plan, i, control);
        if (source.dir === dir && !existsSync(join(root, 'complete.json')))
          continue;
        const rows = await collectObservations(
          source.dir,
          source.plan,
          source.i,
          control,
          false,
        );
        const counts = rejectedCounts(rows);
        freeze(join(folder, 'intake.json'), counts);
        ready.push({ name: e.name, ...counts });
      }
      writeSummary(dir, plan, symbols);
      return { dir, ready };
    }
    writeSummary(dir, plan, symbols);
    const failed: string[] = [];
    const completed: string[] = [];
    const state = (active: string | null) =>
      save(join(dir, 'status.json'), {
        at: Date.now(),
        active,
        completed,
        failed,
        total: experiments.length,
        planHash: sha256Json(plan),
        symbols,
      });
    for (const [i, e] of experiments.entries()) {
      const { folder } = studyPaths(dir, plan, i, control);
      const failure = join(folder, 'failure.json');
      state(e.name);
      try {
        await executeStrategy(dir, worker, plan, i, dataset);
        completed.push(e.name);
        if (existsSync(failure)) unlinkSync(failure);
      } catch (error) {
        failed.push(e.name);
        const message = error instanceof Error ? error.message : String(error);
        console.error(e.name, message);
        save(failure, { at: Date.now(), message });
      }
      writeSummary(dir, plan, symbols);
      state(null);
    }
    if (failed.length)
      throw Error('Incomplete strategy studies: ' + failed.join(', '));
    const retention = await finishMarketStudy({
      project: cwd,
      root,
      dir,
      worker,
      plan,
      dataset,
    });
    return { dir, completed, retention };
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
