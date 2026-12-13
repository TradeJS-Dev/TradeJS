import { isDataParams, providerAiFeatures } from '@tradejs/core/config';
import {
  pinProviderSnapshot,
  readProviderArchive,
  providerHash,
  type ProviderArchive,
} from '@tradejs/infra/dataProviders';
import type {
  DataRun,
  DataDecision,
  DataSlice,
  DataSnapshot,
  DataStatus,
  DataBinding,
  StrategyManifest,
  NewsArchive,
} from '@tradejs/types';
import { loadDataProviders, providerScope, resolveDataInputs } from './catalog';
import { providerGaps, selectProviderRows, subjectAt } from './selection';

type Resolved = ReturnType<typeof resolveDataInputs>[number];
export async function prepareDataSnapshot(
  root: string,
  expected?: DataSnapshot,
) {
  const scope = await providerScope(root);
  if (expected) return pinProviderSnapshot(scope, expected);
  return pinProviderSnapshot(scope).catch(() => null);
}

export async function createDataPlan(
  root: string,
  symbol: string,
  manifest: StrategyManifest | undefined,
  run: DataRun,
  bindings?: readonly DataBinding[],
) {
  const resolved = resolveDataInputs(
    await loadDataProviders(root),
    run.inputs,
    manifest,
  );
  if (
    bindings &&
    providerHash(
      resolved.map(({ input, fields, mappingHash, packageName }) => ({
        ...input,
        fields,
        mappingHash,
        packageName,
      })),
    ) !==
      providerHash(
        bindings.map(
          ({ packageVersion: _version, dependencies: _deps, ...rest }) => rest,
        ),
      )
  )
    throw Error('Provider binding mismatch');
  const snapshot = run.expected
    ? null
    : run.snapshot === undefined
      ? await prepareDataSnapshot(root)
      : run.snapshot;
  if (snapshot && snapshot.scope !== (await providerScope(root)))
    throw Error('Provider snapshot belongs to a different project');
  const features = resolved.flatMap(({ dataset, input, fields }) =>
    input.mode === 'observe' ? [] : providerAiFeatures(dataset, fields),
  );
  return { resolved, snapshot, symbol, features, run };
}
type Plan = Awaited<ReturnType<typeof createDataPlan>>;
const windows = new WeakMap<
  DataSnapshot,
  Map<string, Promise<ProviderArchive>>
>();
function readWindow(
  snapshot: DataSnapshot,
  entry: Resolved,
  subject: string,
  t: number,
) {
  const { dataset: ds, input, mappingHash } = entry;
  const day = 86400000;
  const start = Math.floor(t / day) * day;
  const from = start - ds.lookbackMs,
    to = start + day + (ds.lookaheadMs ?? 0);
  const query = {
    scope: snapshot.scope,
    dataset: ds.id,
    schemaVersion: ds.schemaVersion,
    subject,
    from,
    to,
    snapshot,
  };
  const key = providerHash({ query, input, mappingHash });
  let cache = windows.get(snapshot);
  if (!cache) {
    cache = new Map();
    windows.set(snapshot, cache);
  }
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = readProviderArchive(query);
  cache.set(key, pending);
  if (cache.size > 64) cache.delete(cache.keys().next().value!);
  return pending;
}
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) freeze(v);
    Object.freeze(value);
  }
  return value;
}
async function project(
  plan: Plan,
  entry: Resolved,
  t: number,
): Promise<{ slice: DataSlice; news?: NewsArchive }> {
  const { dataset: ds, input, fields, mappingHash } = entry;
  const subject = subjectAt(ds.subject, plan.symbol, t);
  const base = {
    asOf: t,
    values: {},
    revisionHash: providerHash({ input, subject, mappingHash, t }),
  };
  const absent = (status: DataStatus, revisionHash = base.revisionHash) => ({
    slice: {
      ...base,
      revisionHash,
      status,
      missing: Object.fromEntries(fields.map((k) => [k, status])),
    },
  });
  if (!subject) return absent('unmapped');
  if (!plan.snapshot) return absent('unavailable');
  try {
    const archive = await readWindow(plan.snapshot, entry, subject, t);
    const from = t - ds.lookbackMs,
      to = t + (ds.lookaheadMs ?? 0);
    const diagnostic = plan.run.diagnostic === true;
    const coverage = archive.coverage.filter(
      (c) =>
        c.availableAt <= t &&
        (diagnostic || c.provenance !== 'reconstructed') &&
        c.from < to &&
        c.to > from,
    );
    const rows = selectProviderRows(archive.rows, t, from, to, diagnostic);
    const revisionHash = providerHash({
      input,
      subject,
      mappingHash,
      rows,
      coverage,
    });
    if (!coverage.length) return absent('unavailable', revisionHash);
    const last = coverage.reduce((end, c) => Math.max(c.to, end), 0);
    if (last < t - ds.maxAgeMs) return absent('stale', revisionHash);
    if (providerGaps(coverage, from, to).length)
      return absent('partial', revisionHash);
    const reader = freeze({ asOf: t, subject, rows });
    const params = Object.freeze({ ...input.params });
    if (ds.kind === 'news') {
      const news = ds.project(reader, params);
      if (
        news.schemaVersion !== 1 ||
        news.events.some((e) => !(e.availableAt <= t))
      )
        throw Error('Invalid news projection');
      return {
        slice: { ...base, revisionHash, status: 'available', missing: {} },
        news,
      };
    }
    if (ds.kind !== 'features') return absent('unavailable');
    const newest = rows.at(-1);
    if (
      newest &&
      newest.kind !== 'event' &&
      t - (newest.kind === 'period' ? newest.end : newest.eventAt) > ds.maxAgeMs
    )
      return absent('stale', revisionHash);
    const output = ds.project(reader, params);
    if (
      !isDataParams(output.values) ||
      Object.keys(output.values).some((k) => !Object.hasOwn(ds.fields, k))
    )
      return absent('unavailable');
    const missing: Record<string, string> = {};
    const values: Record<string, string | boolean | number | null> = {};
    for (const k of fields) {
      const v = output.values[k];
      if (v == null) {
        const reason = output.missing?.[k];
        missing[k] = typeof reason === 'string' && reason ? reason : 'missing';
        values[k] = null;
      } else values[k] = v;
    }
    return {
      slice: {
        ...base,
        values,
        missing,
        revisionHash,
        status: Object.keys(missing).length ? 'partial' : 'available',
      },
    };
  } catch {
    return absent('unavailable');
  }
}

export async function resolveDataFrame(
  plan: Plan,
  t: number,
  previousHash?: string,
) {
  if (!Number.isSafeInteger(t) || t < 0)
    throw Error('Invalid data decision time');
  const expected = plan.run.expected?.get(t);
  if (plan.run.expected && !expected)
    throw Error('Missing provider evidence at ' + t);
  if (expected) plan = { ...plan, snapshot: expected.snapshot };
  const inputs: Record<string, DataSlice> = {},
    providers: Record<string, DataSlice> = {};
  const news: NewsArchive[] = [];
  let blocked: string | undefined;
  for (const entry of plan.resolved) {
    const { input } = entry;
    const result = await project(plan, entry, t);
    inputs[input.dataset] = result.slice;
    if (input.mode === 'observe') continue;
    if (result.news) news.push(result.news);
    if (entry.dataset.kind === 'features')
      providers[input.dataset] = result.slice;
    if (input.mode === 'required' && result.slice.status !== 'available')
      blocked ??= 'DATA_PROVIDER_UNAVAILABLE:' + input.dataset;
  }
  const evidence = {
    asOf: t,
    snapshot: plan.snapshot,
    inputs,
    ...(previousHash ? { previousHash } : {}),
  };
  const decision: DataDecision = freeze({
    ...evidence,
    manifestHash: providerHash(evidence),
  });
  if (expected && expected.manifestHash !== decision.manifestHash)
    throw Error('Provider evidence mismatch at ' + t);
  plan.run.onDecision?.(decision);
  const activeInputs = Object.fromEntries(
    plan.resolved
      .filter((r) => r.input.mode !== 'observe')
      .map((r) => [r.input.dataset, inputs[r.input.dataset]]),
  );
  const visible = { ...evidence, inputs: activeInputs };
  return {
    decision,
    signalDecision:
      Object.keys(activeInputs).length === plan.resolved.length
        ? decision
        : freeze({ ...visible, manifestHash: providerHash(visible) }),
    providers: freeze(providers),
    features: plan.features,
    blocked,
    news,
    active: plan.resolved.some((x) => x.input.mode !== 'observe'),
  };
}
export type DataFrame = Awaited<ReturnType<typeof resolveDataFrame>>;
