import {
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import assert from 'node:assert/strict';
import { sha256Json, sha256File } from '../../coreResearch/io';
import type { Observation, Variant } from './features';
import type { Experiment } from './runtime';
import type { Split } from './strategyRuleSearch';
export interface Plan {
  schema: 'tradejs-market-strategies/v1';
  datasetHash: string;
  cacheHash?: string;
  runtimeHash: string;
  workerHash: string;
  ledgerHash: string;
  connector: 'bybit';
  split: Split;
  experiments: Experiment[];
  risk: number;
  batchSize: number;
  funding: 'disabled';
  policy: unknown;
  missedHook?: string;
  missedFrom?: { name: string; hash: string }[];
}
export function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8'));
}
export function save(path: string, data: unknown) {
  const out = path + '.' + process.pid + '.tmp';
  writeFileSync(out, JSON.stringify(data, null, 2), { flag: 'wx' });
  renameSync(out, path);
}
export function freeze(path: string, data: unknown) {
  if (!existsSync(path)) save(path, data);
  else
    assert.equal(
      sha256Json(read(path)),
      sha256Json(data),
      'Frozen object changed ' + path,
    );
}
export function writePart(path: string, data: Observation[]) {
  const buf = gzipSync(JSON.stringify(data));
  writeFileSync(path + '.tmp', buf);
  renameSync(path + '.tmp', path);
}
export function readPart(path: string): Observation[] {
  return JSON.parse(gunzipSync(readFileSync(path)).toString());
}
export interface Receipt {
  key: string;
  dev: string;
  sealed: string;
  symbols: string[];
  censored: number;
}
export async function verifyPart(
  path: string,
  receipt: Receipt,
  sealed: boolean,
) {
  assert.equal(await sha256File(path + '.dev.gz'), receipt.dev);
  if (sealed)
    assert.equal(await sha256File(path + '.sealed.gz'), receipt.sealed);
}
export function studyPaths(
  dir: string,
  plan: Plan,
  i: number,
  variant: Variant,
) {
  const exp = plan.experiments[i];
  assert.ok(exp && Number.isSafeInteger(i));
  const folder = join(dir, i + '-' + exp.name);
  const stage =
    variant.kind === 'control' || variant.kind === 'probe'
      ? variant.kind
      : 'candidate';
  const root = join(folder, stage);
  mkdirSync(root, { recursive: true });
  return {
    root,
    stage,
    folder,
    experiment: exp,
    key: sha256Json([plan, i, variant]),
  };
}
