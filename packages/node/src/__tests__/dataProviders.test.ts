import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type {
  DataInput,
  DataObservation,
  DataSnapshot,
  StrategyManifest,
} from '@tradejs/types';
import { projectAiFeatures } from '@tradejs/core/aiFeatures';
import {
  validateDataInputs,
  validateDataProviderPlugin,
} from '@tradejs/core/config';
import * as db from '@tradejs/infra/dataProviders';
import {
  loadDataProviders,
  providerScope,
  createDataPlan,
  resolveDataFrame,
  resolveDataInputs,
  collectProvider,
  providerCoverage,
} from '../dataProviders';
import {
  selectProviderRows,
  subjectAt,
  providerGaps,
} from '../providers/selection';

jest.mock('@tradejs/infra/dataProviders', () => ({
  __esModule: true,
  ...jest.requireActual('@tradejs/infra/dataProviders'),
}));
const input: DataInput = {
  dataset: 'demo.flow',
  mode: 'required',
  schemaVersion: 1,
  projectionVersion: 1,
  params: {},
};
const manifest = {
  name: 'Demo',
  contextRequirements: { dataProviders: [{ ...input, fields: ['usd'] }] },
} as StrategyManifest;
const roots: string[] = [];
function project(amount = 0) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tradejs-provider-'));
  roots.push(root);
  const dir = path.join(root, 'node_modules', 'plugin-demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(root, 'tradejs.config.ts'),
    "export default {dataProviders:['plugin-demo','plugin-demo']}",
  );
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `
 module.exports.dataProviderEntries=[{id:'demo',apiVersion:1,datasets:[{
 id:'demo.flow',schemaVersion:1,projectionVersion:1,kind:'features',subject:{kind:'global'},lookbackMs:100,maxAgeMs:80,
 resources:{},fields:{usd:{unit:'USD',scope:'global',description:'Balance',ai:true},unused:{unit:'USD',scope:'global',description:'Other'}},
 parseParams(p){return {offset:p.offset??${amount}}},
 async *collect(q){
 yield {rows:[],cursor:'next',complete:false,coverage:[]}
 if(q.params.offset===42)throw Error('interrupted')
 yield {rows:[],cursor:null,complete:true,coverage:[{subject:'global',provenance:'observed',from:q.from,to:q.to}]}
 },
 project({rows},p){return {values:{usd:rows.length?rows.at(-1).value.usd+p.offset:null}}}
 }]}]`,
  );
  return root;
}
const originalFetch = global.fetch;
beforeEach(() => {
  global.fetch = jest.fn().mockRejectedValue(Error('Offline test'));
});
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
const row = (
  availableAt: number,
  revision: number,
  usd: number,
): DataObservation => ({
  dataset: input.dataset,
  schemaVersion: 1,
  subject: 'global',
  key: 'balance',
  revision,
  kind: 'period',
  start: 800,
  end: 950,
  observedAt: 10000,
  availableAt,
  publishedAt: 950,
  provenance: 'verified',
  proof: 'fixture',
  value: { usd },
});
const snapshot = async (root: string): Promise<DataSnapshot> => ({
  scope: await providerScope(root),
  sequence: 1,
  hash: 'f'.repeat(64),
});
const coverage = {
  subject: 'global',
  from: 800,
  to: 1100,
  availableAt: 800,
  observedAt: 2000,
  provenance: 'verified' as const,
  proof: 'test',
};
it('isolates package resolution by project and rejects incompatible declarations before use', async () => {
  const root = project(),
    other = project(5);
  const catalog = await loadDataProviders(root);
  expect(catalog).toBe(await loadDataProviders(root));
  expect(catalog.size).toBe(1);
  expect(
    resolveDataInputs(await loadDataProviders(other), [input], manifest)[0]
      .input.params.offset,
  ).toBe(5);
  expect(
    resolveDataInputs(catalog, [input], manifest)[0].input.params.offset,
  ).toBe(0);
  expect(() => resolveDataInputs(catalog, [input])).toThrow('Undeclared');
  expect(() =>
    resolveDataInputs(catalog, [{ ...input, schemaVersion: 2 }], manifest),
  ).toThrow('Incompatible');
  expect(() =>
    resolveDataInputs(catalog, [{ ...input, params: { extra: 1 } }], manifest),
  ).toThrow('parameters');
  expect(() => validateDataInputs([input, input])).toThrow('duplicate');
  expect(() =>
    validateDataInputs([{ ...input, params: { apiKey: 'x' } }]),
  ).toThrow('dataInputs');
  expect(() =>
    validateDataProviderPlugin({
      dataProviderEntries: [{ id: 'demo', apiVersion: 2 }],
    }),
  ).toThrow('apiVersion');
  expect(global.fetch).not.toHaveBeenCalled();
});
it('shares a frozen window across symbols, projects zero and verifies exact replay', async () => {
  const root = project(),
    snap = await snapshot(root);
  const read = jest.spyOn(db, 'readProviderArchive').mockResolvedValue({
    coverage: [coverage],
    rows: [row(999, 1, 0), row(1001, 2, 10)],
  });
  const run = { inputs: [input], snapshot: snap };
  const plan = await createDataPlan(root, 'BTCUSDT', manifest, run);
  const first = await resolveDataFrame(plan, 1000);
  expect(first.blocked).toBeUndefined();
  expect(first.providers[input.dataset].values).toEqual({ usd: 0 });
  expect(Object.isFrozen(first.providers[input.dataset].values)).toBe(true);
  const signal = {
    additionalIndicators: { baseContext: { providers: first.providers } },
  };
  expect(
    projectAiFeatures(first.features, { signal, payload: {} }).values,
  ).toEqual({ 'providers.demo.flow.usd': 0 });
  const second = await resolveDataFrame(
    await createDataPlan(root, 'ETHUSDT', manifest, run),
    1001,
  );
  expect(second.providers[input.dataset].values.usd).toBe(10);
  expect(read).toHaveBeenCalledTimes(1);
  const expected = new Map([[1000, first.decision]]);
  const replay = await createDataPlan(root, 'BTCUSDT', manifest, {
    ...run,
    expected,
  });
  expect((await resolveDataFrame(replay, 1000)).decision).toEqual(
    first.decision,
  );
  await expect(resolveDataFrame(replay, 1001)).rejects.toThrow(
    'Missing provider evidence',
  );
  expected.set(1000, { ...first.decision, manifestHash: 'tampered' });
  await expect(resolveDataFrame(replay, 1000)).rejects.toThrow('mismatch');
  const observed = await resolveDataFrame(
    await createDataPlan(root, 'BTCUSDT', undefined, {
      ...run,
      inputs: [{ ...input, mode: 'observe' }],
    }),
    1001,
  );
  expect(observed.decision.inputs[input.dataset].values.usd).toBe(10);
  expect(observed.providers).toEqual({});
  expect(observed.features).toEqual([]);
  expect(observed.active).toBe(false);
  expect(global.fetch).not.toHaveBeenCalled();
});
it('reports holes, stale or absent data, without substituting a zero', async () => {
  const root = project();
  jest
    .spyOn(db, 'readProviderArchive')
    .mockResolvedValueOnce({ rows: [], coverage: [{ ...coverage, to: 910 }] })
    .mockResolvedValueOnce({ rows: [], coverage: [{ ...coverage, from: 910 }] })
    .mockResolvedValueOnce({
      rows: [{ ...row(999, 1, 7), provenance: 'reconstructed' }],
      coverage: [coverage],
    })
    .mockRejectedValue(Error('offline'));
  for (const status of ['stale', 'partial', 'partial', 'unavailable']) {
    const plan = await createDataPlan(root, 'BTCUSDT', manifest, {
      inputs: [input],
      snapshot: await snapshot(root),
    });
    const frame = await resolveDataFrame(plan, 1000);
    expect(frame.blocked).toBe('DATA_PROVIDER_UNAVAILABLE:demo.flow');
    expect(frame.providers[input.dataset].status).toBe(status);
    expect(frame.providers[input.dataset].missing.usd).toBeTruthy();
  }
  const optional = await createDataPlan(root, 'BTCUSDT', manifest, {
    inputs: [{ ...input, mode: 'optional' }],
    snapshot: null,
  });
  expect((await resolveDataFrame(optional, 1000)).blocked).toBeUndefined();
});
it('applies shift and cancellation after the last visible revision, excludes ambiguous mappings', () => {
  const event = {
    ...row(950, 1, 1),
    kind: 'event' as const,
    state: 'scheduled' as const,
    scheduledAt: 1040,
  };
  const shift = { ...event, revision: 2, availableAt: 1001, scheduledAt: 1200 };
  const cancelled = {
    ...event,
    revision: 3,
    availableAt: 1001,
    state: 'cancelled' as const,
  };
  expect(selectProviderRows([event, shift], 1000, 900, 1100, false)).toEqual([
    event,
  ]);
  expect(selectProviderRows([event, shift], 1001, 900, 1100, false)).toEqual(
    [],
  );
  expect(
    selectProviderRows([cancelled, event], 1001, 900, 1100, false),
  ).toEqual([]);
  const mapping = {
    symbol: 'SOLUSDT',
    subject: 'sol',
    from: 900,
    to: 1200,
    availableAt: 990,
  };
  expect(
    subjectAt({ kind: 'mapped', mappings: [mapping] }, 'SOLUSDT', 989),
  ).toBeUndefined();
  expect(
    subjectAt({ kind: 'mapped', mappings: [mapping, mapping] }, 'SOLUSDT', 990),
  ).toBeUndefined();
  expect(
    subjectAt({ kind: 'mapped', mappings: [mapping] }, 'SOLUSDT', 990),
  ).toBe('sol');
  expect(
    providerGaps(
      [
        { from: 3, to: 5 },
        { from: 1, to: 2 },
      ],
      0,
      6,
    ),
  ).toEqual([
    { from: 0, to: 1 },
    { from: 2, to: 3 },
    { from: 5, to: 6 },
  ]);
});
it('publishes only complete windows and reads coverage without network calls', async () => {
  const root = project(),
    snap = await snapshot(root);
  jest.spyOn(db, 'ensureDataProviderSchema').mockResolvedValue();
  jest.spyOn(db, 'pinProviderSnapshot').mockResolvedValue(snap);
  const publish = jest
    .spyOn(db, 'publishProviderPages')
    .mockResolvedValue({ snapshot: snap, updates: 0, repeats: 0 });
  jest
    .spyOn(db, 'readProviderArchive')
    .mockResolvedValue({ coverage: [coverage], rows: [] });
  const q = {
    projectRoot: root,
    dataset: input.dataset,
    subjects: ['global'],
    from: 800,
    to: 1100,
    maxRequests: 2,
    operation: 'sync' as const,
  };
  await expect(collectProvider({ ...q, maxRequests: 0 })).rejects.toThrow(
    'budget',
  );
  await expect(
    collectProvider({ ...q, params: { offset: 42 } }),
  ).rejects.toThrow('interrupted');
  expect(publish).not.toHaveBeenCalled();
  await expect(collectProvider(q)).resolves.toMatchObject({
    requests: 0,
    updates: 0,
  });
  expect(publish).toHaveBeenCalledTimes(1);
  expect((await providerCoverage(q)).subjects[0].gaps).toEqual([]);
  expect(global.fetch).not.toHaveBeenCalled();
});
