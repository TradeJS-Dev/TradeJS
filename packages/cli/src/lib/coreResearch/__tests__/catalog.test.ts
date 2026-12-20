import { relatedHistory } from '../related';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { researchCatalog, familyTrialCount, assessment } from '../catalog';
import {
  prepareCoreResearch,
  appendCoreResearchLedger,
  sha256File,
} from '../io';
import { makeSpec, START, END } from '../__fixtures__/fixtures';
import { assessCoreResearchSupport } from '../support';
import type { CoreResearchComparisonSummary } from '../types';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'archive-'));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});
const fixture = async (name: string) => {
  const rootDir = path.join(root, name);
  const ledgerPath = path.join(rootDir, 'archive-trials.jsonl');
  const spec = makeSpec({ artifacts: { rootDir, ledgerPath } });
  const { paths, specSha256 } = await prepareCoreResearch(spec);
  await fs.writeFile(
    paths.resultPath,
    JSON.stringify({
      researchId: spec.researchId,
      specSha256,
      comparisons: [],
    }),
  );
  await appendCoreResearchLedger({
    ledgerPath,
    specSha256,
    researchId: spec.researchId,
    event: 'analysis_completed',
    hypothesesInRecord: 1,
    hypothesisFamily: spec.hypothesis.family,
    artifactHashes: {
      'spec.json': await sha256File(paths.specPath),
      'result.json': await sha256File(paths.resultPath),
    },
  });
  return paths;
};
it('binds nested experiments by digest, counts duplicate copies once and refuses tampering', async () => {
  const a = await fixture('one'),
    b = await fixture('nested/two');
  await fs.cp(path.join(root, 'one'), path.join(root, 'copy'), {
    recursive: true,
  });
  await fs.symlink(root, path.join(root, 'link'));
  expect(await familyTrialCount(a.ledgerPath, 'fixture-family', root)).toBe(2);
  expect(
    (await researchCatalog(root, { strategy: 'FixtureStrategy', start: START }))
      .studies,
  ).toHaveLength(2);
  expect((await researchCatalog(root, { start: END })).studies).toHaveLength(0);
  await fs.appendFile(a.resultPath, ' ');
  await fs.unlink(b.resultPath);
  const report = await researchCatalog(root);
  expect(report.issues).toHaveLength(1);
  expect(report.studies.map((s) => s.status)).toContain('missing-result');
  await fs.appendFile(a.ledgerPath, '{}\n');
  await expect(researchCatalog(root)).rejects.toThrow('unsupported schema');
});
it('indexes a retained result without upgrading unverified summary contents', async () => {
  const p = await fixture('retained');
  const file = path.join(
    path.dirname(p.resultPath),
    'result.retained-summary.json',
  );
  const retained = JSON.parse(await fs.readFile(p.resultPath, 'utf8'));
  const summary = {
    schema: 'tradejs-retained-research-summary/v1',
    originalSha256: await sha256File(p.resultPath),
    retained,
  };
  await fs.unlink(p.resultPath);
  await fs.writeFile(file, JSON.stringify(summary));
  expect((await researchCatalog(root)).studies[0]).toMatchObject({
    status: 'retained-original-linked',
    comparisons: [],
    retained: { contentVerified: false },
  });
  for (const modified of [
    { ...summary, originalSha256: '0'.repeat(64) },
    { ...summary, retained: { ...retained, specSha256: 'changed' } },
  ]) {
    await fs.writeFile(file, JSON.stringify(modified));
    expect((await researchCatalog(root)).studies[0].status).toBe(
      'retained-unverified',
    );
  }
});

it('keeps negative economics separate from eligibility and preserves warning-only rejection', () => {
  const comparison = {
    selection: { passed: false, warnings: ['sparse'], failedRules: [] },
    cohorts: { ALL: { candidate: { pnl: -4 }, delta: { pnl: 10 } } },
  } as unknown as CoreResearchComparisonSummary;
  expect(assessment(comparison)).toEqual({
    selection: 'rejected',
    economy: 'improved-but-nonpositive',
    reasons: ['sparse'],
  });
});
it('stops unchanged decisions and distinguishes missing support from changed decisions', async () => {
  const spec = makeSpec();
  const [a, b] = spec.variants.map((v) => {
    const file = path.join(root, v.id);
    v.traceFiles = [file];
    return file;
  });
  const criteria = {
    minimumBlocks: 1,
    minimumEvents: 1,
    change: { kind: 'entry' as const, minimumSetups: 1, minimumBlocks: 1 },
  };
  const event = {
    event: 'entry_executed',
    strategy: spec.strategy,
    symbol: 'AAAUSDT',
    direction: 'LONG',
    setupIdentity: 'a',
    setupIdentitySource: 'strategy-context',
    timestamp: START,
  };
  for (const file of [a, b]) await fs.writeFile(file, JSON.stringify(event));
  expect((await assessCoreResearchSupport(spec, criteria)).status).toBe(
    'no-effect',
  );
  await fs.writeFile(b, JSON.stringify({ ...event, event: 'entry_rejected' }));
  expect(await assessCoreResearchSupport(spec, criteria)).toMatchObject({
    status: 'supported',
    comparisons: [{ modified: 1, changedBlocks: 1 }],
  });
  await fs.writeFile(
    b,
    JSON.stringify({ ...event, setupIdentitySource: 'signal-time-fallback' }),
  );
  expect((await assessCoreResearchSupport(spec, criteria)).status).toBe(
    'missing-evidence',
  );
});

it('includes opened strategy and signal history without exposing a sealed tail', async () => {
  const spec = makeSpec();
  const dir = path.join(root, 'data/research/strategy/example');
  const signal = path.join(root, 'data/research/signal/signal-test');
  const notes = path.join(root, 'notes', spec.strategy);
  for (const d of [dir, signal, notes]) await fs.mkdir(d, { recursive: true });
  await fs.writeFile(
    path.join(notes, 'note.md'),
    '# First trial\nfixture-family',
  );
  await fs.writeFile(
    path.join(dir, 'spec.json'),
    JSON.stringify({
      schema: 'tradejs-strategy-research/v1',
      core: spec,
      testSince: START + 1,
    }),
  );
  await fs.writeFile(
    path.join(signal, 'report.json'),
    JSON.stringify({
      schema: 'tradejs-signal-report/v1',
      spec: {
        strategy: spec.strategy,
        family: spec.hypothesis.family,
        start: START,
        end: END,
      },
    }),
  );
  const filter = { strategy: spec.strategy, start: START + 1 };
  const report = await relatedHistory(root, filter);
  expect(report.exposures.map((e) => e.id)).toEqual(['signal-test']);
  expect(report.notes[0].title).toBe('First trial');
  await fs.writeFile(
    path.join(dir, 'state.json'),
    JSON.stringify({ holdoutOpenedAt: 'now' }),
  );
  expect((await relatedHistory(root, filter)).exposures).toHaveLength(2);
  expect(
    (await relatedHistory(root, { ...filter, start: END })).exposures,
  ).toHaveLength(0);
});

it('separates night plans, completed repeats and manual windows from sealed history', async () => {
  const nightly = path.join(root, 'data/research/nightly/2026-01-01');
  const run = path.join(nightly, 'run-02');
  const manual = path.join(root, 'data/research/portfolio');
  await fs.mkdir(run, { recursive: true });
  await fs.mkdir(manual);
  const q = { strategy: 'Fixture', family: 'signal' };
  const save = (dir: string, name: string, data: unknown) =>
    fs.writeFile(path.join(dir, name), JSON.stringify(data));
  await save(nightly, 'trials.json', {
    trials: [{ ...q, start: 1, end: 3, verdict: 'rejected' }],
  });
  await save(run, 'plan.json', {
    start: 5,
    end: 7,
    studies: [q, { ...q, family: 'pending' }],
  });
  await save(run, 'follow.json', { start: 3, end: 5 });
  await save(run, 'trials.json', {
    trials: [
      { question: q, stage: 'main', verdict: 'rejected' },
      { question: q, stage: 'follow' },
    ],
  });
  await save(manual, 'spec.json', {
    exp: { name: 'Fixture' },
    start: 1,
    end: 15,
    holdoutFrom: 8,
  });
  await fs.writeFile(path.join(manual, 'report.md'), 'partial');
  const history = await relatedHistory(root, {});
  expect(history.exposures.map((x) => [x.start, x.end])).toEqual([
    [1, 3],
    [5, 7],
    [3, 5],
    [1, 8],
  ]);
  expect(history.reservations.map((r) => r.family)).toEqual(['pending']);
  expect((await relatedHistory(root, { start: 8 })).exposures).toHaveLength(0);
  expect(
    (await relatedHistory(root, { family: 'signal' })).exposures,
  ).toHaveLength(3);
});
