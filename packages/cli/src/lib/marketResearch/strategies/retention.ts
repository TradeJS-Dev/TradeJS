import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { encodeResearchMetricSnapshot } from '@tradejs/infra/researchMetricSnapshot';
import type {
  StrategyEvidenceRetentionEntry,
  StrategyResearchRetention,
} from '@tradejs/types';
import { sha256File, sha256Json } from '../../coreResearch/io';
import { applyResearchRetention } from '../../strategyRelease/researchRetention';
import { loadDataset } from '../dataset';
import {
  freeze,
  read,
  save,
  studyPaths,
  type Plan,
  type Receipt,
} from './artifacts';
import { control, type strategyValidation } from './strategyValidation';
import type { StrategyDataset } from './strategyDataset';
import type { Variant } from './features';

type Study = {
  project: string;
  root: string;
  dir: string;
  worker: string;
  plan: Plan;
  dataset: StrategyDataset;
};
type RecordFile = StrategyResearchRetention['permanentArtifacts'][number];
type Result = {
  key: string;
  selection: { key: string; variant: Variant; gridHash: string };
  report: ReturnType<typeof strategyValidation>;
};

function permanentNote(study: Study, results: Result[]) {
  const { project, dir, plan, dataset } = study;
  const id = basename(dir);
  const date = new Date(lstatSync(join(dir, 'plan.json')).mtimeMs)
    .toISOString()
    .slice(0, 10);
  const category =
    plan.experiments.length === 1 ? plan.experiments[0].name : 'CrossStrategy';
  assert.match(category, /^[A-Za-z0-9]+$/);
  const folder = join(project, 'notes', category);
  mkdirSync(folder, { recursive: true });
  assert.equal(realpathSync(folder), folder);
  const path = join(
    folder,
    date +
      '-market-' +
      id.replace(/[_-]+/g, '-').replace(/-$/, '') +
      '-' +
      sha256Json(plan).slice(0, 10) +
      '.md',
  );
  const summary = readFileSync(join(dir, 'report.md'), 'utf8').replace(
    /\[([A-Za-z0-9]+)\]\([^)]+\/report.md\)/g,
    '$1',
  );
  const decisions = results
    .map((r, i) => plan.experiments[i].name + ' — ' + r.report.verdict)
    .join('\n\n');
  const note = [
    '---',
    'schema: tradejs-research/v2',
    'strategy: ' + category,
    'date: ' + date,
    'kind: backtest',
    'status: research-only',
    'reproduction: complete',
    '---',
    '',
    '# ' + category + ' — ' + id,
    '',
    '## Research question',
    '',
    plan.missedFrom
      ? 'Улучшается ли результат при допуске отклонённых сигналов?'
      : 'Улучшается ли результат при изменении правил входа или выхода?',
    '',
    '## Decision',
    '',
    decisions,
    '',
    '## Reproduction manifest',
    '',
    'Снимок M15 `' +
      dataset.id +
      '`. Для повторного запуска используйте зафиксированный план, исходные пакеты и данные прогрева. Список инструментов и границы приведены ниже.',
    '',
    '## Resolved configuration',
    '',
    '```json',
    JSON.stringify({ plan, window: dataset.window, skipped: dataset.skipped }),
    '```',
    '',
    '## Metrics snapshot (machine-readable)',
    '',
    '```json',
    JSON.stringify(encodeResearchMetricSnapshot({ results })),
    '```',
    '',
    '## Reported metrics',
    '',
    summary,
    '',
    '## Findings',
    '',
    'Итоги по всему периоду и обоим направлениям сохранены для каждого проверенного варианта.',
    '',
    '## Artifact inventory',
    '',
    '`data/research/' + id + '` содержит план, отчёты, графики и опись файлов.',
    '',
    '## Limitations and next step',
    '',
    'Проверка ретроспективная. Для новой оценки на уровне сделок потребуется повторное исполнение.',
    '',
  ].join('\n');
  assert.ok(
    Buffer.byteLength(note) <= 8 * 1024 ** 2,
    'Market note exceeds 8 MiB',
  );
  if (!existsSync(path)) writeFileSync(path, note, { flag: 'wx' });
  assert.equal(realpathSync(path), path);
  assert.ok(
    readFileSync(path, 'utf8') === note,
    'Existing market note differs',
  );
  return path;
}

async function inventory(study: Study) {
  const { root, dir, worker, plan, dataset } = study;
  const researchId = basename(dir);
  const tape = join(dir, 'tape');
  const records: RecordFile[] = [];
  const entries: StrategyEvidenceRetentionEntry[] = [];
  const keep = async (
    path: string,
    role: RecordFile['role'],
    expected?: string,
  ) => {
    assert.equal(realpathSync(path), path);
    const sha256 = await sha256File(path);
    if (expected !== undefined) assert.equal(sha256, expected, path);
    records.push({ path, role, sha256 });
  };
  const discard = (path: string, sha256: string) => {
    // A previous attempt may already have unlinked part of the cache.
    if (!existsSync(path)) return;
    const file = lstatSync(path);
    assert.ok(file.isFile() && realpathSync(path) === path);
    if (file.nlink !== 1) return;
    entries.push({
      path,
      sha256,
      kind: 'research_cache',
      researchId,
      createdAt: file.birthtimeMs,
      bytes: file.size,
      verified: true,
      aggregated: true,
    });
  };
  await keep(join(dir, 'plan.json'), 'candidates');
  await keep(join(dir, 'runtime.json'), 'source', plan.runtimeHash);
  await keep(worker, 'source', plan.workerHash);
  await keep(join(dir, 'report.md'), 'metrics');
  await keep(join(dir, 'bybit.json'), 'source');
  await keep(join(tape, 'dataset.json'), 'source', plan.datasetHash);
  for (const name of [
    'breadth.bin',
    'candles/15/index.json',
    'candles/60/index.json',
  ])
    await keep(join(tape, name), 'source', dataset.digests[name]);
  const results: Result[] = [];
  for (const [i, exp] of plan.experiments.entries()) {
    assert.match(exp.name, /^[A-Za-z0-9]+$/);
    const { folder, key } = studyPaths(dir, plan, i, control);
    const result = read<Result>(join(folder, 'result.json'));
    assert.equal(result.key, key);
    assert.equal(result.selection.key, key);
    assert.equal(
      Boolean(result.report.other),
      result.selection.variant.kind !== 'control',
    );
    assert.deepEqual(result.selection, read(join(folder, 'selection.json')));
    assert.equal(
      sha256Json(read(join(folder, 'estimates.json'))),
      result.selection.gridHash,
    );
    for (const run of [result.report.base, result.report.other]) {
      if (!run) continue;
      for (const name of ['full', 'development', 'test']) {
        const {
          ALL,
          LONG,
          SHORT,
        }: Result['report']['base']['windows'][string] = run.windows[name];
        assert.equal(ALL.trades, LONG.trades + SHORT.trades);
        assert.ok(Math.abs(ALL.pnl - LONG.pnl - SHORT.pnl) < 1e-6);
      }
    }
    results.push(result);
    for (const name of ['result.json', 'report.md', 'signals.json'])
      await keep(join(folder, name), 'metrics');
    for (const name of ['selection.json', 'estimates.json'])
      await keep(join(folder, name), 'candidates');
    for (const name of ['chart.json', 'comparison.summary.json'])
      await keep(join(folder, name), 'chart');
    const chart = read<{
      inputSha256: string;
      artifacts: Record<string, string>;
    }>(join(folder, 'comparison.summary.json'));
    assert.equal(
      chart.inputSha256,
      sha256Json(read(join(folder, 'chart.json'))),
    );
    for (const name of ['comparison.png', 'comparison.svg']) {
      assert.ok(chart.artifacts[name]);
      await keep(join(folder, name), 'chart', chart.artifacts[name]);
    }
    // --missedFrom and split-risk comparisons reuse controls and admitted entries.
    for (const phase of ['control', 'candidate', 'probe'] as const) {
      const stage = join(folder, phase);
      const file = join(stage, 'complete.json');
      if (!existsSync(file)) {
        assert.ok(phase !== 'candidate' || !result.report.other);
        assert.ok(
          phase !== 'control' ||
            (plan.missedFrom &&
              existsSync(join(folder, 'control-source.json'))),
        );
        continue;
      }
      const complete = read<{ key: string; receipts: Receipt[] }>(file);
      const variant =
        phase === 'candidate' ? result.selection.variant : { kind: phase };
      assert.ok(phase !== 'candidate' || result.report.other);
      assert.equal(complete.key, sha256Json([plan, i, variant]));
      assert.deepEqual(
        complete.receipts.flatMap((r) => r.symbols).sort(),
        dataset.window.symbols,
      );
      await keep(file, 'ledger');
      const manifest = join(stage, 'manifest.json');
      assert.equal(read<{ key: string }>(manifest).key, complete.key);
      await keep(manifest, 'candidates');
      for (const [batch, r] of complete.receipts.entries()) {
        assert.equal(r.key, complete.key);
        const dev = join(stage, batch + '.dev.gz');
        const sealed = join(stage, batch + '.sealed.gz');
        if (phase === 'control' || variant.kind === 'admit') {
          await keep(dev, 'source', r.dev);
          await keep(sealed, 'source', r.sealed);
        } else {
          discard(dev, r.dev);
          discard(sealed, r.sealed);
        }
      }
    }
  }

  // Never infer ownership of imported/historical candle sets from their location.
  const cachePath = join(tape, 'cache.json');
  if (plan.cacheHash) {
    await keep(cachePath, 'source', plan.cacheHash);
    const cache = read<{
      study: string;
      snapshot: string;
      warmupSha256: string;
      unused: Record<string, string>;
    }>(cachePath);
    assert.equal(cache.study, researchId);
    assert.equal(cache.snapshot, dataset.id);
    await loadDataset(root, dataset.id);
    assert.ok(cache.warmupSha256);
    await keep(join(tape, 'warmup.f64.gz'), 'source', cache.warmupSha256);
    for (const [key, digest] of Object.entries(dataset.digests)) {
      const match = /^(15|60)\/([A-Z0-9]+USDT)$/.exec(key);
      if (match)
        discard(join(tape, 'candles', match[1], match[2] + '.bin'), digest);
    }
    for (const [symbol, digest] of Object.entries(cache.unused)) {
      assert.match(symbol, /^[A-Z0-9]+USDT$/);
      assert.ok(Object.hasOwn(dataset.skipped, symbol));
      discard(join(tape, 'candles', '15', symbol + '.bin'), digest);
    }
    for (const name of readdirSync(tape)) {
      if (!/^tradejs-backtest-history-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const pages = join(tape, name, 'pages');
      if (existsSync(pages) && realpathSync(pages) === pages)
        discard(pages, await sha256File(pages));
    }
  }
  await keep(permanentNote(study, results), 'note');
  return { researchId, records, entries };
}

// Called with the study lock held, only after every strategy and chart succeeded.
export async function finishMarketStudy(study: Study) {
  const { project, dir, plan } = study;
  const status = join(dir, 'retention-status.json');
  const planHash = sha256Json(plan);
  try {
    if (existsSync(status)) {
      const prior = read<{ status: string; planHash: string; files: number }>(
        status,
      );
      if (prior.status === 'completed' && prior.planHash === planHash)
        return prior;
    }
    const { researchId, records, entries } = await inventory(study);
    freeze(join(dir, 'retention-records.json'), records);
    const now = Date.now();
    const research: StrategyResearchRetention = {
      researchId,
      status: 'completed',
      completedAt: now,
      permanentArtifacts: records,
    };
    const input = join(dir, 'retention-' + sha256Json(entries) + '.json');
    let receiptPath = input + '.receipt.json';
    // Repeated verification failures must not accumulate inventories. Preserve
    // the journal of any attempt that actually began unlinking files.
    if (existsSync(receiptPath + '.deleted.jsonl'))
      receiptPath = input + '.' + randomUUID() + '.receipt.json';
    if (existsSync(input)) {
      const prior = read<{
        research: StrategyResearchRetention;
        entries: typeof entries;
      }>(input);
      research.completedAt = prior.research.completedAt;
      assert.deepEqual(prior.research, research);
      assert.deepEqual(prior.entries, entries);
    } else save(input, { now, research, entries });
    if (entries.length)
      await applyResearchRetention({
        projectRoot: project,
        research,
        entries,
        receiptPath,
        apply: true,
        protectedPaths: [input],
      });
    const done = {
      status: 'completed',
      planHash,
      files: entries.length,
      input,
      ...(entries.length ? { receiptPath } : {}),
    };
    save(status, done);
    return done;
  } catch (error) {
    const pending = { status: 'pending', planHash, reason: String(error) };
    save(status, pending);
    console.warn('Отчёт сохранён. Очистка отложена.', pending.reason);
    return pending;
  }
}
