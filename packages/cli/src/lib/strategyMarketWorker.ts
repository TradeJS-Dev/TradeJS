// Executed in a separate process alongside the verified deployment dependencies.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { sha256File } from './coreResearch/io';
import { splitRiskStudy } from './marketResearch/strategies/splitRiskStudy';
import { capture } from './marketResearch/strategies/capture';
import { type Plan, read } from './marketResearch/strategies/artifacts';
import type {
  AdmissionScope,
  Variant,
} from './marketResearch/strategies/features';

export async function runWorker(args: string[]) {
  const [dir, idx, phase] = args;
  assert.ok(
    process.env.PROJECT_CWD === process.cwd() &&
      process.env.TRADEJS_TIMESCALE_READ_ONLY === 'true' &&
      process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT,
  );
  assert.ok(
    dir && resolve(dir).startsWith(join(process.cwd(), 'data/research') + '/'),
  );
  assert.ok(
    require
      .resolve('@tradejs/node/backtest')
      .startsWith(join(__dirname, 'node_modules') + '/'),
    'Wrong runtime',
  );
  const index = Number(idx);
  // node worker.cjs <studyDir> <experimentIndex> scope-risk
  // Use the frozen split-risk inputs plus admission-scope.json containing
  // {"pattern":"<selectedPattern>","side":"LONG"|"SHORT"}. Only soft
  // rejections can be recovered. The base risk and other entries are kept.
  if (phase === 'scope-risk') {
    assert.ok(Number.isInteger(index) && index >= 0);
    const scope = read<AdmissionScope>(join(dir, 'admission-scope.json'));
    assert.ok(scope);
    return splitRiskStudy(dir, __dirname, index, false, scope);
  }
  if (phase === 'split-risk' || phase === 'refine-risk') {
    assert.ok(Number.isInteger(index) && index >= 0);
    return splitRiskStudy(dir, __dirname, index, phase === 'refine-risk');
  }
  const plan = read<Plan>(join(dir, 'plan.json'));
  assert.equal(plan.schema, 'tradejs-market-strategies/v1');
  assert.equal(plan.workerHash, await sha256File(__filename));
  const experiment = plan.experiments[index];
  assert.ok(
    Number.isInteger(index) &&
      experiment &&
      (['control', 'candidate'].includes(phase) ||
        (phase === 'probe' && plan.missedFrom?.length)),
  );
  const variant: Variant =
    phase === 'control' || phase === 'probe'
      ? { kind: phase }
      : read<{ variant: Variant }>(
          join(dir, index + '-' + experiment.name, 'selection.json'),
        ).variant;
  if (phase === 'candidate')
    assert.ok(
      plan.missedFrom
        ? variant.kind === 'admit' && variant.where.length > 0
        : variant.kind === 'exclude' || variant.kind === 'hold',
    );
  await capture(dir, plan, index, variant, __dirname);
}
if (require.main === module)
  runWorker(process.argv.slice(2)).then(
    () => process.exit(0),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
