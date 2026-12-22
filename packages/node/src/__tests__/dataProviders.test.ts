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
  defineConfig,
  validateDataInputs,
  validateDataProviderPlugin,
} from '@tradejs/core/config';
import * as db from '@tradejs/infra/dataProviders';
import {
  loadDataProviders,
  getProviderPackages,
  providerScope,
  createDataPlan,
  resolveDataFrame,
  resolveDataInputs,
  collectProvider,
  providerCoverage,
  readIndicatorSeries,
} from '../dataProviders';
import {
  selectProviderRows,
  subjectAt,
  providerGaps,
} from '../providers/selection';

jest.mock('@tradejs/infra/timescale/client', () => ({
  ...jest.requireActual('@tradejs/infra/timescale/client'),
  readNewsArchive: async () => ({ schemaVersion: 1, events: [], coverage: [] }),
}));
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
const day = 86400000;
function dailyProject() {
  const root = project();
  fs.writeFileSync(
    path.join(root, 'node_modules', 'plugin-demo', 'index.js'),
    `
    const base={
      kind:'features',dailyGroup:'flow',lookbackMs:8*86400000,maxAgeMs:2*86400000,
      observeOnly:true,schemaVersion:1,projectionVersion:1,
      subject:{kind:'mapped',mappings:[
        {symbol:'SOLUSDT',subject:'chain',from:0,to:50*86400000,availableAt:0},
        {symbol:'MOVEDUSDT',subject:'other',from:0,to:14*86400000,availableAt:0},
        {symbol:'MOVEDUSDT',subject:'chain',from:14*86400000,to:50*86400000,availableAt:0}
      ]},
      resources:{},fields:{usd:{unit:'USD',scope:'target',description:'Balance'}},
      parseParams:p=>p,
      async *collect(q) {yield {cursor:null,complete:true,rows:[],coverage:[{from:q.from,to:q.to,subject:q.subjects[0],provenance:'observed'}]}},
      project({rows}) {return {values:{usd:rows.at(-1).value.usd}}}
    }
    module.exports.dataProviderEntries=[{id:'demo',apiVersion:1,datasets:[
      {...base,id:'demo.flow'},{...base,id:'demo.volume'},
      {...base,id:'demo.live',observeOnly:false,fields:{usd:{...base.fields.usd,ai:true}}},
      {...base,id:'demo.world',subject:{kind:'global'},globalViewOf:'demo.flow'}
    ]}]
  `,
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
it('isolates chart inputs from strategy modes and rejects duplicate datasets', () => {
  const indicatorInputs = [{ ...input, mode: 'observe' as const }];
  expect(defineConfig({ indicatorInputs }).indicatorInputs).toEqual(
    indicatorInputs,
  );
  expect(() => defineConfig({ indicatorInputs }, { indicatorInputs })).toThrow(
    'indicatorInputs',
  );
  expect(() => defineConfig({ indicatorInputs: [input] })).toThrow('observe');
});

it('projects only closed candles, pins saved inputs and keeps zero distinct from a missing point', async () => {
  const root = project();
  const candle = 60000;
  const end = 2 * candle;
  const cfg = defineConfig({
    dataProviders: ['plugin-demo'],
    indicatorInputs: [{ ...input, mode: 'observe' }],
  });
  fs.writeFileSync(
    path.join(root, 'tradejs.config.ts'),
    'export default ' + JSON.stringify(cfg),
  );
  const pinned = await snapshot(root);
  const pin = jest.spyOn(db, 'pinProviderSnapshot').mockResolvedValue(pinned);
  const read = jest.spyOn(db, 'readProviderArchive').mockResolvedValue({
    coverage: [{ ...coverage, from: end - 100, to: end, availableAt: end }],
    rows: [
      { ...row(end, 1, 0), kind: 'tick', eventAt: end, sequence: 'a' },
      { ...row(end + 1, 2, 7), kind: 'tick', eventAt: end, sequence: 'a' },
    ],
  });
  const query = {
    root,
    source: {
      dataset: input.dataset,
      titleParams: [],
      metrics: [{ key: 'usd', label: 'USD', unit: '' }],
    },
    symbol: 'BTCUSDT',
    interval: '1' as const,
    timestamps: [0, candle, Date.now()],
  };
  const live = await readIndicatorSeries(query);
  expect(live?.points[0].values.usd).toBeNull();
  expect(live?.points[candle].values.usd).toBe(0);
  expect(Object.keys(live!.points)).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(1);
  fs.writeFileSync(
    path.join(root, 'node_modules/plugin-demo/package.json'),
    JSON.stringify({ name: 'plugin-demo', version: '1.0.0' }),
  );
  const saved = {
    inputs: [{ ...input, params: { offset: 1 } }],
    snapshot: pinned,
    packages: await getProviderPackages(root, [input]),
  };
  expect(saved.packages[input.dataset]).toEqual({
    name: 'plugin-demo',
    version: '1.0.0',
  });
  await expect(
    readIndicatorSeries({
      ...query,
      saved: {
        ...saved,
        packages: {
          [input.dataset]: { name: 'plugin-demo', version: '0.9.0' },
        },
      },
    }),
  ).rejects.toThrow('package mismatch');
  expect(
    (await readIndicatorSeries({ ...query, saved }))?.points[candle].values.usd,
  ).toBe(1);
  expect(pin).toHaveBeenLastCalledWith(pinned.scope, pinned);
  expect(await readIndicatorSeries({ ...query, saved: null })).toBeNull();
  expect(
    await readIndicatorSeries({ ...query, saved: { ...saved, inputs: [] } }),
  ).toBeNull();
  expect(global.fetch).not.toHaveBeenCalled();
});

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
  expected.set(1000, {
    ...first.decision,
    snapshot: await snapshot(project()),
  });
  await expect(resolveDataFrame(replay, 1000)).rejects.toThrow(
    'different project',
  );
  expect(read).toHaveBeenCalledTimes(1);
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
it('prefers a real observation once available, even when a diagnostic delay was longer', () => {
  const estimated = { ...row(999, 1, 1), provenance: 'reconstructed' as const };
  const actual = { ...row(980, 2, 2), provenance: 'observed' as const };
  for (const rows of [
    [estimated, actual],
    [actual, estimated],
  ]) {
    expect(selectProviderRows(rows, 1000, 900, 1000, true)).toEqual([actual]);
    expect(selectProviderRows(rows, 1000, 900, 1000, false)).toEqual([actual]);
  }
});

it('allows a discrete sample at the boundary, keeps diagnostics private and rejects invalid periods', async () => {
  const root = project();
  const file = path.join(root, 'node_modules', 'plugin-demo', 'index.js');
  fs.appendFileSync(
    file,
    `
 const ds=module.exports.dataProviderEntries[0].datasets[0];
 ds.discrete=true;
 ds.project=({rows,asOf},p)=>({values:{usd:rows[0].value.usd},periodEnd:asOf+p.offset,diagnostics:{count:rows.length}});
 `,
  );
  jest.spyOn(db, 'readProviderArchive').mockResolvedValue({
    coverage: [{ ...coverage, from: 1000, to: 1001 }],
    rows: [{ ...row(1000, 1, 5), kind: 'tick', eventAt: 1000, sequence: 'a' }],
  });
  const frame = async (mode: DataInput['mode'], offset = 0) =>
    resolveDataFrame(
      await createDataPlan(root, 'BTCUSDT', manifest, {
        inputs: [{ ...input, params: { offset }, mode }],
        snapshot: await snapshot(root),
      }),
      1000,
    );
  expect((await frame('observe')).decision.inputs[input.dataset]).toMatchObject(
    { status: 'partial', diagnostics: { count: 1 }, periodEnd: 1000 },
  );
  expect((await frame('required')).providers[input.dataset]).toMatchObject({
    status: 'available',
    values: { usd: 5 },
  });
  expect(
    (await frame('required')).providers[input.dataset].diagnostics,
  ).toBeUndefined();
  expect((await frame('required', 1)).providers[input.dataset].status).toBe(
    'unavailable',
  );
  expect((await frame('required', -90)).providers[input.dataset].status).toBe(
    'stale',
  );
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
const dailyInputs = ['demo.flow', 'demo.volume', 'demo.world'].map(
  (dataset) => ({
    ...input,
    dataset,
    mode: 'observe' as const,
  }),
);
function dailyArchive(end: number, gap?: number): db.ProviderArchive {
  const rows = Array.from({ length: 10 }, (_, i) => end - i)
    .filter((d) => d !== gap)
    .map((d) => ({
      ...row(d * day, 1, d),
      kind: 'period' as const,
      key: String(d),
      start: (d - 1) * day,
      end: d * day,
      publishedAt: d * day,
    }));
  return {
    rows,
    coverage: [{ ...coverage, from: (end - 10) * day, to: end * day }],
  };
}
it('pins the latest common closed day, reuses the source for global and keeps observe invisible', async () => {
  const root = dailyProject(),
    snap = await snapshot(root);
  const read = jest
    .spyOn(db, 'readProviderArchive')
    .mockImplementation(async (q) =>
      dailyArchive(q.dataset === 'demo.volume' ? 19 : 20),
    );
  const run = { inputs: dailyInputs, snapshot: snap };
  const plan = await createDataPlan(root, 'SOLUSDT', undefined, run);
  const t = 20 * day + 123;
  const frame = await resolveDataFrame(plan, t);
  for (const s of Object.values(frame.decision.inputs))
    expect(s).toMatchObject({
      status: 'available',
      periodEnd: 19 * day,
      values: { usd: 19 },
    });
  expect(read).toHaveBeenCalledWith(
    expect.objectContaining({ dataset: 'demo.flow', subject: 'global' }),
  );
  expect(frame.providers).toEqual({});
  expect(frame.signalDecision.inputs).toEqual({});
  expect(frame.features).toEqual([]);
  expect(frame.blocked).toBeUndefined();
  expect(
    (await resolveDataFrame(plan, 21 * day)).decision.inputs['demo.flow']
      .status,
  ).toBe('available');
  expect(
    (await resolveDataFrame(plan, 21 * day + 1)).decision.inputs['demo.flow']
      .status,
  ).toBe('stale');
  const unknown = await createDataPlan(root, 'UNKUSDT', undefined, run);
  const values = (await resolveDataFrame(unknown, t)).decision.inputs;
  expect(values['demo.flow'].status).toBe('unmapped');
  expect(values['demo.world'].values).toEqual({ usd: 20 });
  const moved = await createDataPlan(root, 'MOVEDUSDT', undefined, run);
  expect(
    (await resolveDataFrame(moved, t)).decision.inputs['demo.flow'],
  ).toMatchObject({ status: 'partial', values: { usd: null } });
  expect(() =>
    resolveDataInputs(
      new Map(plan.resolved.map((item) => [item.input.dataset, item])),
      [input],
      manifest,
    ),
  ).toThrow('observe');
  expect(global.fetch).not.toHaveBeenCalled();
});
it('never changes the date of an active feature when adding an observed series', async () => {
  const root = dailyProject();
  jest
    .spyOn(db, 'readProviderArchive')
    .mockImplementation(async (q) =>
      dailyArchive(q.dataset === 'demo.volume' ? 19 : 20),
    );
  const live = { ...input, dataset: 'demo.live' };
  const plan = await createDataPlan(
    root,
    'SOLUSDT',
    {
      ...manifest,
      contextRequirements: { dataProviders: [{ ...live, fields: ['usd'] }] },
    },
    {
      inputs: [live, dailyInputs[1]],
      snapshot: await snapshot(root),
    },
  );
  const result = await resolveDataFrame(plan, 20 * day);
  expect(result.providers['demo.live'].periodEnd).toBe(20 * day);
  expect(result.decision.inputs['demo.volume'].periodEnd).toBe(19 * day);
  expect(result.signalDecision.inputs['demo.volume']).toBeUndefined();
});
it('keeps reconstructed periods out of active AI features even in diagnostic runs', async () => {
  const root = dailyProject();
  const archive = dailyArchive(20);
  archive.rows[0].provenance = 'reconstructed';
  jest.spyOn(db, 'readProviderArchive').mockResolvedValue(archive);
  const live = { ...input, dataset: 'demo.live' };
  const frame = async (mode: DataInput['mode']) =>
    resolveDataFrame(
      await createDataPlan(
        root,
        'SOLUSDT',
        {
          ...manifest,
          contextRequirements: {
            dataProviders: [{ ...live, fields: ['usd'] }],
          },
        },
        {
          inputs: [{ ...live, mode }],
          snapshot: await snapshot(root),
          diagnostic: true,
        },
      ),
      20 * day,
    );
  const observed = await frame('observe');
  expect(observed.decision.inputs[live.dataset].periodEnd).toBe(20 * day);
  expect(observed.features).toEqual([]);
  for (const mode of ['optional', 'required'] as const) {
    const active = await frame(mode);
    expect(active.providers[live.dataset]).toMatchObject({
      periodEnd: 19 * day,
      status: 'available',
      values: { usd: 19 },
    });
  }
  archive.coverage[0].provenance = 'reconstructed';
  expect((await frame('required')).blocked).toBe(
    'DATA_PROVIDER_UNAVAILABLE:demo.live',
  );
});
it('allows a single identifier segment on a fixed resource without other path modes', async () => {
  const source = (await loadDataProviders(project())).get(
    input.dataset,
  )?.dataset;
  if (!source) throw Error('Missing test dataset');
  const check = (resource: unknown) =>
    validateDataProviderPlugin({
      dataProviderEntries: [
        {
          id: 'demo',
          apiVersion: 1,
          datasets: [{ ...source, resources: { item: resource } }],
        },
      ],
    });
  const url = 'https://example.invalid/items/{id}/book';
  check({ url });
  for (const item of [
    { url: url + '/{id}' },
    { url: 'https://example.invalid/items/prefix-{id}' },
    { url: 'https://example.invalid/{id}/%7Bid%7D' },
    { url: 'https://example.invalid/prefix-{id}/%7Bid%7D' },
    { url: 'https://example.invalid/{id}/../%7Bid}' },
    { url: 'https://{id}.example.invalid/book' },
    { url, dateRangePath: true },
    { url, dailyFile: true },
  ])
    expect(() => check(item)).toThrow('dataset');
});

it('validates daily windows and global views before collection', async () => {
  const catalog = await loadDataProviders(dailyProject());
  const source = catalog.get('demo.flow')!.dataset;
  const view = catalog.get('demo.world')!.dataset;
  for (const dataset of [
    { ...source, lookbackMs: day + 1 },
    { ...source, lookaheadMs: day },
    { ...source, cursorPolicy: 'resume' },
    { ...source, observeOnly: 'yes' },
    { ...view, globalViewOf: 'other.flow' },
    { ...view, schemaVersion: 2 },
  ]) {
    const datasets = dataset.id === source.id ? [dataset] : [source, dataset];
    expect(() =>
      validateDataProviderPlugin({
        dataProviderEntries: [{ id: 'demo', apiVersion: 1, datasets }],
      }),
    ).toThrow('dataset');
  }
});
it('does not bridge a missing day or borrow a future revision to align daily series', async () => {
  const root = dailyProject();
  const read = jest
    .spyOn(db, 'readProviderArchive')
    .mockImplementation(async (q) => {
      const archive = dailyArchive(
        20,
        q.dataset === 'demo.volume' ? 16 : undefined,
      );
      if (q.dataset === 'demo.volume')
        archive.rows[0].availableAt = 20 * day + 100;
      return archive;
    });
  const plan = await createDataPlan(root, 'SOLUSDT', undefined, {
    inputs: dailyInputs,
    snapshot: await snapshot(root),
  });
  const first = (await resolveDataFrame(plan, 20 * day)).decision.inputs;
  expect(first['demo.volume']).toMatchObject({
    status: 'partial',
    values: { usd: null },
  });
  expect(first['demo.flow'].periodEnd).toBe(19 * day);
  expect(
    (await resolveDataFrame(plan, 20 * day + 100)).decision.inputs['demo.flow']
      .periodEnd,
  ).toBe(20 * day);
  expect(read).toHaveBeenCalledTimes(3);
});
it('resyncs a full daily window and stores the global view under the source identity', async () => {
  const root = dailyProject(),
    snap = await snapshot(root);
  jest.spyOn(db, 'ensureDataProviderSchema').mockResolvedValue();
  jest.spyOn(db, 'pinProviderSnapshot').mockResolvedValue(snap);
  const publish = jest
    .spyOn(db, 'publishProviderPages')
    .mockResolvedValue({ snapshot: snap, updates: 0, repeats: 0 });
  const q = {
    projectRoot: root,
    dataset: 'demo.world',
    subjects: ['global'],
    from: 19 * day,
    to: 20 * day + 123,
    maxRequests: 1,
  };
  expect((await collectProvider({ ...q, operation: 'sync' })).from).toBe(
    12 * day,
  );
  expect(publish.mock.calls[0][0].dataset).toBe('demo.flow');
  expect((await collectProvider({ ...q, operation: 'backfill' })).from).toBe(
    19 * day,
  );
  await expect(
    collectProvider({ ...q, operation: 'sync', subjects: ['chain'] }),
  ).rejects.toThrow('global');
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

it('sends visible revisions to a calendar only, isolates observation and requires an explicit active news binding', async () => {
  const root = project();
  fs.writeFileSync(
    path.join(root, 'node_modules', 'plugin-demo', 'index.js'),
    `
    module.exports.dataProviderEntries=[{id:'demo',apiVersion:1,datasets:[{
      id:'demo.flow',kind:'news',subject:{kind:'global'},schemaVersion:1,projectionVersion:1,
      revisionHistory:true,lookbackMs:100,lookaheadMs:100,maxAgeMs:100,
      resources:{},parseParams:p=>p,async *collect(){},
      project({rows,coverage}){
        const provider='trading-economics',metric={metric:'core_cpi_mom',period:'2025-02',unit:'percent'};
        return {schemaVersion:2,coverage:coverage.map(c=>({...c,provider,start:c.from,end:c.to})),
          events:rows.map(r=>({provider,eventId:r.key,type:'us.cpi',revision:r.revision,precision:'minute',
          status:r.state,availableAt:r.availableAt,provenance:r.provenance,proof:r.proof,
          timeZone:'America/New_York',eventDay:'2025-03-12',url:'https://example.invalid',
          scheduledAt:r.scheduledAt,publishedAt:r.publishedAt,release:{...metric,forecast:r.value.usd},
          ...(r.state==='published'?{facts:[{...metric,actual:0.3}]}:{})
        }))};
      }
    }]}];
  `,
  );
  const event = (
    time: number,
    revision: number,
    state: 'scheduled' | 'cancelled' | 'published',
  ): DataObservation => ({
    ...row(time, revision, 0.2),
    kind: 'event',
    scheduledAt: 980,
    publishedAt: state === 'published' ? 980 : null,
    state,
  });
  const rows = [
    event(950, 1, 'scheduled'),
    event(990, 2, 'published'),
    event(1001, 3, 'cancelled'),
    {
      ...event(960, 4, 'scheduled'),
      key: 'history',
      provenance: 'reconstructed' as const,
    },
  ];
  const read = jest
    .spyOn(db, 'readProviderArchive')
    .mockResolvedValue({ coverage: [{ ...coverage, to: 1200 }], rows });
  const snap = await snapshot(root);
  const active = {
    name: 'Demo',
    contextRequirements: {
      dataProviders: [{ ...input, fields: [] }],
      core: ['news'],
    },
  } as StrategyManifest;
  const run = { inputs: [input], snapshot: snap };
  await expect(
    createDataPlan(
      root,
      'BTCUSDT',
      {
        ...active,
        contextRequirements: { ...active.contextRequirements, core: [] },
      },
      run,
    ),
  ).rejects.toThrow('Undeclared');
  const current = await resolveDataFrame(
    await createDataPlan(root, 'BTCUSDT', active, run),
    1000,
  );
  expect(current.news[0].events.map((e) => e.revision)).toEqual([1, 2]);
  expect(current.providers).toEqual({});
  expect(current.news[0].cacheKey).toBeTruthy();
  const observation = await createDataPlan(root, 'BTCUSDT', undefined, {
    ...run,
    inputs: [{ ...input, mode: 'observe' }],
  });
  const report = await resolveDataFrame(observation, 1000);
  expect(report.news).toEqual([]);
  expect(report.signalDecision.inputs).toEqual({});
  const comparison = report.decision.inputs[input.dataset].newsComparison!;
  expect(comparison.baseline.coreCpiSurprisePp).toBeNull();
  expect(comparison.enriched.coreCpiSurprisePp).toBeCloseTo(0.1);
  const cancelled = await resolveDataFrame(observation, 1001);
  expect(
    cancelled.decision.inputs[input.dataset].newsComparison?.enriched
      .recentType,
  ).toBeNull();
  read.mockResolvedValue({
    coverage: [coverage],
    rows: [{ ...rows[0], proof: '' }],
  });
  const invalid = await resolveDataFrame(
    await createDataPlan(root, 'BTCUSDT', active, {
      ...run,
      snapshot: { ...snap },
    }),
    1000,
  );
  expect(invalid.blocked).toBe('DATA_PROVIDER_UNAVAILABLE:demo.flow');
  expect(invalid.news).toEqual([]);
});
