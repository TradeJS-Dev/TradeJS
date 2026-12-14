import { isDataParams } from '@tradejs/core/config';
import {
  createCollectorTransport,
  stageProviderFiles,
  confirmedProviderCursor,
  providerHash,
  ensureDataProviderSchema,
  pinProviderSnapshot,
  publishProviderPages,
  readProviderArchive,
} from '@tradejs/infra/dataProviders';
import type {
  DataPage,
  DataParams,
  DataRange,
  DataRecord,
  DataCoverageInterval,
} from '@tradejs/types';
import { loadDataProviders, providerScope } from './catalog';
import { providerGaps, utcDayMs } from './selection';
import { matchingScheduleWindows, sealSchedule } from './schedule';

type Query = DataRange & {
  projectRoot: string;
  dataset: string;
  subjects: readonly string[];
};
const time = (x: number) => Number.isSafeInteger(x) && x >= 0;
const range = (r: DataRange) => time(r.from) && time(r.to) && r.from < r.to;
async function partition(q: Query) {
  const catalog = await loadDataProviders(q.projectRoot);
  const ds = catalog.get(q.dataset)?.dataset;
  if (
    !ds ||
    !range(q) ||
    !q.subjects.length ||
    new Set(q.subjects).size !== q.subjects.length ||
    q.subjects.some((s) => !s.trim() || s.length > 200)
  )
    throw Error('Invalid provider range, dataset or subjects');
  if (
    ds.subject.kind === 'global' &&
    (q.subjects.length !== 1 || q.subjects[0] !== 'global')
  )
    throw Error('Expected global subject');
  const source = ds.globalViewOf ? catalog.get(ds.globalViewOf)!.dataset : ds;
  const key = {
    scope: await providerScope(q.projectRoot),
    dataset: source.id,
    schemaVersion: ds.schemaVersion,
  };
  return { ds: source, key };
}
function validOrigin(row: DataRecord | DataCoverageInterval) {
  return (
    (row.availableAt === undefined || time(row.availableAt)) &&
    (row.provenance === 'observed' ||
      (row.availableAt !== undefined &&
        (row.provenance === 'reconstructed' ||
          (row.provenance === 'verified' &&
            typeof row.proof === 'string' &&
            !!row.proof.trim()))))
  );
}
function validRow(r: DataRecord) {
  if (
    !r ||
    !validOrigin(r) ||
    !isDataParams(r.value) ||
    (r.children !== undefined &&
      (!Array.isArray(r.children) || !r.children.every(isDataParams))) ||
    typeof r.key !== 'string' ||
    !r.key.trim() ||
    r.key.length > 500 ||
    (r.sourceRevision !== undefined && !time(r.sourceRevision)) ||
    (r.publishedAt !== null && !time(r.publishedAt))
  )
    return false;
  switch (r.kind) {
    case 'event':
      return (
        (r.scheduledAt === null || time(r.scheduledAt)) &&
        ['published', 'scheduled', 'cancelled'].includes(r.state) &&
        (r.state !== 'published' || r.publishedAt !== null)
      );
    case 'period':
      return time(r.start) && time(r.end) && r.end > r.start;
    case 'tick':
      return (
        time(r.eventAt) &&
        typeof r.sequence === 'string' &&
        r.sequence.length > 0
      );
    default:
      return false;
  }
}
export async function collectProvider(
  q: Query & {
    maxRequests: number;
    params?: DataParams;
    signal?: AbortSignal;
    operation: 'sync' | 'backfill';
  },
) {
  if (!Number.isSafeInteger(q.maxRequests) || q.maxRequests < 1)
    throw Error('Explicit request budget required');
  const { ds, key } = await partition(q);
  const params = ds.parseParams(q.params ?? {});
  if (Object.keys(q.params ?? {}).some((k) => !Object.hasOwn(params, k)))
    throw Error('Unknown provider parameters');
  if (!isDataParams(params)) throw Error('Invalid provider parameters');
  const signal = q.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  await ensureDataProviderSchema();
  const base = await pinProviderSnapshot(key.scope);
  const budget =
    ds.kind === 'execution' && typeof params.maxBytes === 'number'
      ? params.maxBytes
      : undefined;
  const transport = createCollectorTransport(
    ds.resources,
    q.maxRequests,
    signal,
    budget,
  );
  const checkpoint =
    q.operation === 'sync' && ds.cursorPolicy === 'resume'
      ? {
          stream: providerHash({
            key,
            params,
            subjects: [...q.subjects].sort(),
          }),
          to: q.to,
        }
      : undefined;
  const closed = Math.floor(Math.min(Date.now(), q.to) / utcDayMs) * utcDayMs;
  const from =
    ds.dailyGroup && q.operation === 'sync'
      ? Math.max(0, Math.min(q.from, closed - ds.lookbackMs))
      : q.from;
  const request = {
    params,
    subjects: q.subjects,
    from,
    to: q.to,
    cursor: checkpoint
      ? await confirmedProviderCursor(base, checkpoint.stream, q.from)
      : null,
    maxRequests: q.maxRequests,
    signal,
    operation: q.operation,
  };
  const pages: DataPage[] = [];
  const cursors = new Set<string>();
  let size = 0;
  const stage =
    ds.kind === 'execution'
      ? await stageProviderFiles(q.projectRoot, key.scope, budget ?? 0, signal)
      : undefined;
  try {
    const io = stage
      ? { ...transport.io, archive: stage.archive }
      : transport.io;
    for await (const p of ds.collect(request, io)) {
      signal.throwIfAborted();
      if (
        !p ||
        pages.at(-1)?.complete ||
        typeof p.complete !== 'boolean' ||
        (!p.complete && !p.cursor) ||
        (p.cursor !== null &&
          (typeof p.cursor !== 'string' || cursors.has(p.cursor))) ||
        !Array.isArray(p.rows) ||
        !Array.isArray(p.coverage) ||
        p.rows.some((r) => !validRow(r) || !q.subjects.includes(r.subject)) ||
        (p.rechecks !== undefined &&
          (q.operation !== 'sync' ||
            !Array.isArray(p.rechecks) ||
            p.rechecks.some(
              (r) =>
                !validRow(r) ||
                !q.subjects.includes(r.subject) ||
                r.kind !== 'period' ||
                (r.start >= from && r.end <= q.to) ||
                r.end > Date.now() ||
                r.provenance !== 'observed',
            ))) ||
        (p.diagnostics !== undefined &&
          (!Array.isArray(p.diagnostics) ||
            p.diagnostics.some(
              (r) => !validRow(r) || !q.subjects.includes(r.subject),
            ))) ||
        p.coverage.some(
          (c) =>
            !range(c) ||
            c.from < from ||
            c.to > q.to ||
            !validOrigin(c) ||
            !q.subjects.includes(c.subject),
        )
      )
        throw Error('Invalid or repeated data provider page');
      const page = structuredClone(p);
      if (ds.kind === 'news' && ds.revisionHistory) {
        // An unchanged row is deduplicated in storage. Keep its confirmation
        // on the batch so an empty response cannot refresh an old countdown.
        for (const c of page.coverage)
          c.confirmedKeys = page.rows
            .filter(
              (r) =>
                r.kind === 'event' &&
                r.subject === c.subject &&
                r.provenance === c.provenance &&
                r.scheduledAt !== null &&
                r.scheduledAt >= c.from &&
                r.scheduledAt < c.to,
            )
            .map((r) => r.key);
      }
      size += Buffer.byteLength(JSON.stringify(page));
      if (size > 64 * 1024 * 1024 || pages.length >= 10000)
        throw Error('Provider window too large; split the range');
      if (p.cursor !== null) cursors.add(p.cursor);
      pages.push(page);
    }
    if (!pages.at(-1)?.complete || !pages.some((p) => p.coverage.length))
      throw Error('Incomplete provider coverage');
    if (ds.schedule) {
      if (pages.length !== 1) throw Error('Expected one complete schedule');
      pages[0] = await sealSchedule(pages[0], request, key, base);
      size = Buffer.byteLength(JSON.stringify(pages[0]));
      if (size > 64 * 1024 * 1024) throw Error('Schedule window too large');
    }
    const objectBytes = await stage?.commit();
    const result = await publishProviderPages(
      key,
      pages,
      ds.subject,
      base,
      signal,
      checkpoint,
      ds.kind === 'features' && ds.immutable ? q.subjects : undefined,
    );
    return {
      ...result,
      ...transport.usage(),
      sizeBytes: size,
      ...(objectBytes === undefined ? {} : { objectBytes }),
      subjects: q.subjects.length,
      from,
      to: q.to,
    };
  } finally {
    await stage?.cleanup();
  }
}
export async function providerCoverage(
  q: Query & { snapshot?: import('@tradejs/types').DataSnapshot },
) {
  const { key, ds } = await partition(q);
  const snapshot = await pinProviderSnapshot(key.scope, q.snapshot);
  const asOf = Date.now();
  const subjects = [];
  for (const subject of q.subjects) {
    const archive = await readProviderArchive({
      ...key,
      snapshot,
      subject,
      from: q.from,
      to: q.to,
    });
    const visible = archive.coverage.filter(
      (c) => c.availableAt <= asOf && c.provenance !== 'reconstructed',
    );
    const matching = ds.schedule ? matchingScheduleWindows(visible) : visible;
    const trackChecks =
      ds.schedule || (ds.kind === 'news' && ds.revisionHistory);
    const live = trackChecks
      ? matching.filter((c) => asOf - c.availableAt <= ds.maxAgeMs)
      : matching;
    const latest = matching.reduce(
      (t, c) => Math.max(trackChecks ? c.availableAt : c.to, t),
      0,
    );
    subjects.push({
      subject,
      versions: archive.rows.length,
      ...(ds.kind === 'execution'
        ? { partitions: ds.project({ asOf, subject, rows: archive.rows }, {}) }
        : {}),
      archiveBytes: Buffer.byteLength(JSON.stringify(archive)),
      excluded: archive.coverage.length - live.length,
      gaps: providerGaps(live, q.from, q.to),
      lagMs: latest ? Math.max(0, asOf - latest) : null,
    });
  }
  return { snapshot, from: q.from, to: q.to, dataset: q.dataset, subjects };
}
