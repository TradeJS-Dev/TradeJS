import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { jointLoss } from './joint-loss.mts';

const day = 86400000;
const sha = (value) => createHash('sha256').update(value).digest('hex');

async function bundle(t, name, daily, start = 0, risk = 10) {
  const root = await mkdtemp(join(tmpdir(), 'tradejs-loss-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const symbols = ['ETHUSDT'];
  const spec = JSON.stringify({
    researchId: name,
    strategy: name,
    schema: 'tradejs-core-research/v1',
    window: { start, end: daily.length * day },
    execution: { connector: 'ByBit', maxLossValue: risk },
    universe: { symbols, sha256: sha(JSON.stringify(symbols)) },
    variants: [{ id: 'a' }, { id: 'b' }],
  });
  const lines = daily
    .flatMap((netProfit, i) => {
      if (i * day < start || netProfit === 0) return [];
      const trade = {
        symbol: symbols[0],
        strategy: name,
        exitTimestamp: i * day,
      };
      return [
        JSON.stringify({ ...trade, variantId: 'a', netProfit }),
        JSON.stringify({ ...trade, variantId: 'b', netProfit: -netProfit }),
      ];
    })
    .join('\n');
  await writeFile(join(root, 'spec.json'), spec);
  await writeFile(join(root, 'trades.jsonl'), lines);
  await writeFile(
    join(root, 'manifest.json'),
    JSON.stringify({
      schema: 'tradejs-core-research-manifest/v1',
      status: 'completed',
      researchId: name,
      artifactHashes: { 'spec.json': sha(spec), 'trades.jsonl': sha(lines) },
    }),
  );
  return root;
}

test('aligns full UTC days, keeps idle days, isolates variants and seeds the reference', async (t) => {
  const daily = Array.from({ length: 101 }, (_, i) => i - 40);
  const a = await bundle(t, 'A', daily);
  const b = await bundle(
    t,
    'B',
    daily.map((v, i) => (i > 15 ? (i % 2 ? -1 : 1) * 7 : v)),
    1,
  );
  const result = await jointLoss(a, 'a', b, 'a');
  assert.equal(result.days, 100);
  assert.equal(result.start, day);
  assert.equal(result.jointDays, 10);
  assert.deepEqual(result.jointLosses[0], {
    dateUTC: '1970-01-02',
    leftUSDT: -39,
    rightUSDT: -39,
  });
  assert.equal(result.probabilityRightGivenLeft, 1);
  assert.equal(result.tailCorrelation, 1);
  assert(result.excessJointDays > 0);
  assert.deepEqual(result, await jointLoss(a, 'a', b, 'a'));
  assert.equal((await jointLoss(a, 'a', b, 'b')).status, 'insufficient');
});

test('identical fractional losses have no measurable tail correlation', async (t) => {
  const flat = Array.from({ length: 60 }, (_, i) => (i < 6 ? -0.1 : 0));
  const left = await bundle(t, 'A', flat);
  const right = await bundle(t, 'B', flat);
  const result = await jointLoss(left, 'a', right, 'a');
  assert.equal(result.status, 'insufficient');
  assert.equal(result.reason, 'flat joint tail');
});

test('insufficient data, incompatible risks and corrupt evidence cannot support a conclusion', async (t) => {
  const a = await bundle(t, 'A', [-2, 1, -1, 0]);
  const b = await bundle(t, 'B', [-2, 1, -1, 0]);
  const c = await bundle(t, 'C', [1, 0, 0, 0]);
  const d = await bundle(t, 'D', [1, 0, 0, 0], 0, 1);
  assert.equal((await jointLoss(a, 'a', b, 'a')).status, 'insufficient');
  assert.equal((await jointLoss(a, 'a', c, 'a')).jointDays, null);
  await assert.rejects(jointLoss(a, 'a', d, 'a'), /MAX_LOSS_VALUE/);
  await assert.rejects(jointLoss(a, 'bad', b, 'a'), /variant/);
  await appendFile(join(b, 'trades.jsonl'), '\n');
  await assert.rejects(jointLoss(a, 'a', b, 'a'), /checksum mismatch/);
});
