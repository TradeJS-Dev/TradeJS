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
  DataObservation,
  IndicatorProviderSource,
  IndicatorProviderSeries,
  Interval,
} from '@tradejs/types';
import { intervalToMs } from '@tradejs/core/data';
import { loadTradejsConfig } from '../tradejsConfig';
import {
  getProviderPackages,
  loadDataProviders,
  providerScope,
  resolveDataInputs,
} from './catalog';
import {
  coversSubjectWindow,
  providerGaps,
  selectProviderRows,
  subjectAt,
  utcDayMs,
} from './selection';
import { validateNewsArchive } from '@tradejs/infra/timescale/client';
import {
  loadNewsContext,
  type NewsSource,
} from '../strategyHelpers/newsContext';
import { selectSchedule } from './schedule';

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
  if (run.packages) {
    const installed = await getProviderPackages(root, run.inputs);
    for (const [dataset, { name, version }] of Object.entries(installed)) {
      const saved = run.packages[dataset];
      if (saved?.name !== name || saved.version !== version)
        throw Error('Backtest provider package mismatch: ' + dataset);
    }
  }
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
  const scope = await providerScope(root);
  if (snapshot && snapshot.scope !== scope)
    throw Error('Provider snapshot belongs to a different project');
  const features = resolved.flatMap(({ dataset, input, fields }) =>
    input.mode === 'observe' ? [] : providerAiFeatures(dataset, fields),
  );
  return { resolved, scope, snapshot, symbol, features, run };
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
  const start = Math.floor(t / utcDayMs) * utcDayMs;
  const from = start - ds.lookbackMs - (ds.dailyGroup ? ds.maxAgeMs : 0),
    to = start + utcDayMs + (ds.lookaheadMs ?? 0);
  const query = {
    scope: snapshot.scope,
    dataset: ds.globalViewOf ?? ds.id,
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
interface DecisionWindow {
  entry: Resolved;
  subject?: string;
  archive?: ProviderArchive;
  group?: { ends: Set<number> };
}

// A diagnostic observer may see estimates. They must not move the common
// period end or fill gaps in a series bound to a signal's AI features.
function allowReconstruction(plan: Plan, entry: Resolved) {
  const { dataset, input, fields } = entry;
  return (
    plan.run.diagnostic === true &&
    (input.mode === 'observe' ||
      dataset.kind !== 'features' ||
      !fields.some((key) => dataset.fields[key].ai))
  );
}

async function decisionWindows(plan: Plan, t: number) {
  const groups = new Map<string, { ends: Set<number> }>();
  const result: DecisionWindow[] = [];
  for (const entry of plan.resolved) {
    const ds = entry.dataset;
    const subject = subjectAt(ds.subject, plan.symbol, t);
    const window: DecisionWindow = { entry, subject };
    result.push(window);
    if (!subject || !plan.snapshot) continue;
    window.archive = await readWindow(plan.snapshot, entry, subject, t).catch(
      () => undefined,
    );
    if (!ds.dailyGroup) continue;
    // Observations must never shift the date seen by a strategy.
    const key = [
      entry.packageName,
      ds.dailyGroup,
      entry.input.mode === 'observe',
    ].join(':');
    const rows = selectProviderRows(
      window.archive?.rows ?? [],
      t,
      t - ds.lookbackMs - ds.maxAgeMs,
      t,
      allowReconstruction(plan, entry),
    );
    const ends = new Set(
      rows.flatMap((r) =>
        r.kind === 'period' &&
        r.end % utcDayMs === 0 &&
        r.end - r.start === utcDayMs
          ? [r.end]
          : [],
      ),
    );
    const group = groups.get(key);
    if (group) {
      for (const end of group.ends) if (!ends.has(end)) group.ends.delete(end);
      window.group = group;
    } else {
      window.group = { ends };
      groups.set(key, window.group);
    }
  }
  return result;
}

function calendarHistory(
  rows: readonly DataObservation[],
  t: number,
  from: number,
  to: number,
  diagnostic: boolean,
) {
  const visible = rows.filter(
    (r) =>
      r.kind === 'event' &&
      r.availableAt <= t &&
      (r.publishedAt === null || r.publishedAt <= t) &&
      (diagnostic || r.provenance !== 'reconstructed'),
  );
  const keys = new Set(
    visible.flatMap((r) => {
      const time = r.kind === 'event' ? r.scheduledAt ?? r.publishedAt : null;
      return time !== null && time >= from && time <= to ? [r.key] : [];
    }),
  );
  return visible.filter((r) => keys.has(r.key));
}

async function project(
  plan: Plan,
  { entry, subject, archive, group }: DecisionWindow,
  t: number,
  purpose: 'decision' | 'chart' = 'decision',
): Promise<{ slice: DataSlice; news?: NewsSource }> {
  const { dataset: ds, input, fields, mappingHash } = entry;
  const periodEnd = group?.ends.size ? Math.max(...group.ends) : undefined;
  const base = {
    asOf: t,
    ...(periodEnd === undefined ? {} : { periodEnd }),
    values:
      ds.dailyGroup || ds.schedule || (ds.kind === 'features' && ds.discrete)
        ? Object.fromEntries(fields.map((k) => [k, null]))
        : {},
    revisionHash: providerHash({ input, subject, mappingHash, t }),
  };
  const absent = (
    status: DataStatus,
    revisionHash = base.revisionHash,
    reasons?: Readonly<Record<string, string>>,
  ) => ({
    slice: {
      ...base,
      revisionHash,
      status,
      missing: Object.fromEntries(
        fields.map((k) => {
          const reason = reasons?.[k];
          return [k, typeof reason === 'string' && reason ? reason : status];
        }),
      ),
    },
  });
  if (!subject) return absent('unmapped');
  if (!archive) return absent('unavailable');
  try {
    // The archive uses half-open millisecond intervals. Schedules include
    // the right endpoint and exclude an unlock exactly at the decision.
    const from = ds.schedule ? t + 1 : (periodEnd ?? t) - ds.lookbackMs,
      to = periodEnd ?? t + (ds.lookaheadMs ?? 0) + (ds.schedule ? 1 : 0);
    const diagnostic = allowReconstruction(plan, entry);
    const discrete = ds.kind === 'features' && ds.discrete;
    const coverage = archive.coverage.filter(
      (c) =>
        c.availableAt <= t &&
        (diagnostic || c.provenance !== 'reconstructed') &&
        (c.from < to || (discrete && c.from === t)) &&
        c.to > from,
    );
    const schedule = ds.schedule
      ? selectSchedule(
          archive.rows,
          coverage,
          input.params,
          t,
          from,
          to,
          ds.maxAgeMs,
          diagnostic,
        )
      : undefined;
    const history = ds.kind === 'news' && ds.revisionHistory;
    const rows = history
      ? calendarHistory(archive.rows, t, from, to, diagnostic)
      : schedule?.rows ??
        selectProviderRows(archive.rows, t, from, to, diagnostic);
    // Chart values are not decision evidence. Avoid serializing a day's
    // order books for each pixel. Decision hashes always include the full input.
    const revisionHash =
      purpose === 'chart'
        ? base.revisionHash
        : providerHash({
            input,
            subject,
            mappingHash,
            rows,
            coverage,
          });
    if (schedule && schedule.status !== 'available')
      return absent(schedule.status, revisionHash);
    if (!coverage.length) return absent('unavailable', revisionHash);
    const last = coverage.reduce((end, c) => Math.max(c.to, end), 0);
    if ((periodEnd ?? last) < t - ds.maxAgeMs)
      return absent('stale', revisionHash);
    if (
      ds.dailyGroup &&
      (periodEnd === undefined ||
        !coversSubjectWindow(ds.subject, plan.symbol, subject, from, to, t) ||
        rows.length !== ds.lookbackMs / utcDayMs ||
        rows.some(
          (r, i) =>
            r.kind !== 'period' ||
            r.start !== from + i * utcDayMs ||
            r.end !== r.start + utcDayMs,
        ))
    )
      return absent('partial', revisionHash);
    if (!discrete && providerGaps(coverage, from, to).length)
      return absent('partial', revisionHash);
    const reader = freeze({
      mode: input.mode,
      asOf: t,
      subject,
      rows,
      ...(history || discrete ? { coverage } : {}),
    });
    const params = Object.freeze({ ...input.params });
    if (ds.kind === 'news') {
      const news = ds.project(reader, params);
      validateNewsArchive(news);
      if (
        news.schemaVersion !== (history ? 2 : 1) ||
        news.coverage.some((c) => (c.availableAt ?? 0) > t) ||
        news.events.some((e) => !(e.availableAt <= t))
      )
        throw Error('Invalid news projection');
      return {
        slice: { ...base, revisionHash, status: 'available', missing: {} },
        news: {
          ...news,
          cacheKey: providerHash({
            snapshot: plan.snapshot,
            packageName: entry.packageName,
            input,
            revisionHash,
          }),
        },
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
    if (discrete) {
      if (
        output.periodEnd !== undefined &&
        (!Number.isSafeInteger(output.periodEnd) ||
          output.periodEnd < 0 ||
          output.periodEnd > t)
      )
        return absent('unavailable', revisionHash);
      if (output.periodEnd !== undefined && t - output.periodEnd > ds.maxAgeMs)
        return absent('stale', revisionHash);
      if (output.diagnostics !== undefined && !isDataParams(output.diagnostics))
        return absent('unavailable', revisionHash);
      if (output.status && output.status !== 'partial')
        return absent(
          output.status === 'stale' ? 'stale' : 'unavailable',
          revisionHash,
          output.missing,
        );
    }
    const missing: Record<string, string> = {};
    const values: Record<string, string | boolean | number | null> = {};
    for (const k of fields) {
      const v = output.values[k];
      if (v === null && ds.fields[k].nullable && !output.missing?.[k])
        values[k] = null;
      else if (v == null) {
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
        ...(discrete && output.periodEnd !== undefined
          ? { periodEnd: output.periodEnd }
          : {}),
        ...(discrete && input.mode === 'observe' && output.diagnostics
          ? { diagnostics: output.diagnostics }
          : {}),
        status:
          (discrete && output.status === 'partial') ||
          Object.keys(missing).length
            ? 'partial'
            : 'available',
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
  if (expected?.snapshot && expected.snapshot.scope !== plan.scope)
    throw Error('Provider evidence belongs to a different project');
  if (expected) plan = { ...plan, snapshot: expected.snapshot };
  const inputs: Record<string, DataSlice> = {},
    providers: Record<string, DataSlice> = {};
  const news: NewsSource[] = [];
  const observed = new Map<string, NewsSource>();
  let blocked: string | undefined;
  for (const window of await decisionWindows(plan, t)) {
    const { input } = window.entry;
    const result = await project(plan, window, t);
    inputs[input.dataset] = result.slice;
    if (input.mode === 'observe') {
      if (result.news) observed.set(input.dataset, result.news);
      continue;
    }
    if (result.news) news.push(result.news);
    if (window.entry.dataset.kind === 'features')
      providers[input.dataset] = result.slice;
    if (input.mode === 'required' && result.slice.status !== 'available')
      blocked ??= 'DATA_PROVIDER_UNAVAILABLE:' + input.dataset;
  }
  for (const [id, source] of observed) {
    const baseline = await loadNewsContext(t, plan.symbol, news);
    const enriched = await loadNewsContext(t, plan.symbol, [...news, source]);
    inputs[id] = {
      ...inputs[id],
      newsComparison: {
        baseline: { ...baseline.features },
        enriched: { ...enriched.features },
        conflicts: [...(enriched.releaseConflicts ?? [])],
      },
    };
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

/** Project a bounded chart window using the same as-of rules as the strategy.
 * A saved run must never silently consult the current project binding. */
export async function readIndicatorSeries({
  root,
  source,
  symbol,
  interval,
  timestamps,
  saved,
  signal,
}: {
  root: string;
  source: IndicatorProviderSource;
  symbol: string;
  interval: Interval;
  timestamps: readonly number[];
  saved?: Pick<DataRun, 'inputs' | 'snapshot' | 'packages'> | null;
  signal?: AbortSignal;
}): Promise<IndicatorProviderSeries | null> {
  if (saved !== undefined && !saved?.snapshot) return null;
  const inputs = saved
    ? saved.inputs
    : (await loadTradejsConfig(root)).indicatorInputs;
  const input = inputs?.find((x) => x.dataset === source.dataset);
  if (!input) return null;
  const snapshot = await prepareDataSnapshot(
    root,
    saved?.snapshot ?? undefined,
  );
  if (!snapshot) return null;
  const plan = await createDataPlan(root, symbol, undefined, {
    inputs: [{ ...input, mode: 'observe' }],
    snapshot,
    packages: saved?.packages,
  });
  const entry = plan.resolved[0];
  if (
    entry.dataset.kind !== 'features' ||
    source.metrics.some(({ key }) => !entry.fields.includes(key))
  )
    throw Error('Invalid indicator provider fields');
  const title = source.titleParams
    .map((k) => entry.input.params[k])
    .filter((v) => typeof v === 'string')
    .join(' · ');
  const points: IndicatorProviderSeries['points'] = {};
  const now = Date.now();
  const width = intervalToMs(interval);
  for (const stamp of timestamps) {
    signal?.throwIfAborted();
    const close = stamp + width;
    if (close > now) continue;
    const [window] = await decisionWindows(plan, close);
    const { slice } = await project(plan, window, close, 'chart');
    const sourceAt =
      source.sourceTime && slice.diagnostics?.[source.sourceTime];
    const values: Record<string, number | null> = {};
    for (const { key } of source.metrics) {
      const value = slice.values[key];
      values[key] =
        typeof value === 'number' && Number.isFinite(value) ? value : null;
    }
    points[stamp] = {
      status: slice.status,
      values,
      ...(slice.status === 'unavailable' && source.metrics.length
        ? { reason: slice.missing[source.metrics[0].key] }
        : {}),
      ...(typeof sourceAt === 'number' ? { sourceAt } : {}),
    };
  }
  return { title, points };
}
