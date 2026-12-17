import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { sha256File, sha256Json } from '../../coreResearch/io';
import { freeze, read, studyPaths, type Plan } from './artifacts';
import { control } from './strategyValidation';

// Reference a fully captured original run under its own key. Never relabel
// partial or differently configured batches as a new control.
export async function controlSource(
  dir: string,
  plan: Plan,
  i: number,
  preview = false,
) {
  const local = { dir, plan, i };
  if (
    !plan.missedFrom ||
    plan.missedHook?.startsWith(plan.experiments[i].name + ':')
  )
    return local;
  const { folder, root } = studyPaths(dir, plan, i, control);
  const choice = join(folder, 'control-source.json');
  const pinned = existsSync(choice)
    ? read<{ name: string }>(choice).name
    : undefined;
  for (const p of plan.missedFrom) {
    if (pinned && p.name !== pinned) continue;
    assert.match(p.name, /^[a-z0-9][a-z0-9_-]{2,100}$/);
    const parent = join(dirname(dir), p.name);
    const path = join(parent, 'plan.json');
    assert.equal(await sha256File(path), p.hash, 'Parent study plan changed');
    const original = read<Plan>(path);
    assert.ok(
      original.schema === plan.schema &&
        !original.missedFrom &&
        original.datasetHash === plan.datasetHash &&
        original.connector === plan.connector &&
        original.funding === plan.funding &&
        original.risk === plan.risk,
      'Incompatible market study',
    );
    assert.deepEqual(original.split, plan.split);
    const index = original.experiments.findIndex(
      (e) => sha256Json(e) === sha256Json(plan.experiments[i]),
    );
    if (index < 0) continue;
    const source = join(
      parent,
      index + '-' + original.experiments[index].name,
      'control',
    );
    const file = join(source, 'complete.json');
    if (
      !existsSync(file) ||
      !existsSync(join(dirname(source), 'selection.json'))
    )
      continue;
    const { key } = studyPaths(parent, original, index, control);
    assert.equal(read<{ key: string }>(file).key, key);
    freeze(choice, { ...p, index, key, receiptHash: await sha256File(file) });
    return { dir: parent, plan: original, i: index };
  }
  assert.ok(!pinned || pinned === basename(dir), 'Pinned control unavailable');
  assert.ok(!existsSync(join(root, 'complete.json')) || pinned);
  if (!preview) freeze(choice, { name: basename(dir), index: i });
  return local;
}
