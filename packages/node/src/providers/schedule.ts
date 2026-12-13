import {
  providerHash,
  readProviderArchive,
  type DataPartitionKey,
  type ProviderArchive,
} from '@tradejs/infra/dataProviders';
import type {
  DataPage,
  DataRecord,
  DataRequest,
  DataSnapshot,
  DataParams,
  DataStatus,
} from '@tradejs/types';
import { providerGaps, selectProviderRows } from './selection';

type Coverage = ProviderArchive['coverage'];
const newestFirst = (a: Coverage[number], b: Coverage[number]) =>
  b.availableAt - a.availableAt || (b.sequence ?? 0) - (a.sequence ?? 0);

// On overlaps only the most recently checked manifest owns that instant.
// In particular an empty schedule supersedes an older populated interval.
function scheduledKeys(coverage: Coverage, from: number, to: number) {
  const result = new Map<string, number>();
  const checked: Coverage = [];
  for (const window of coverage) {
    for (const event of window.schedule?.events ?? []) {
      const at = event.scheduledAt;
      if (
        at >= from &&
        at < to &&
        !checked.some((c) => c.from <= at && at < c.to)
      )
        result.set(event.key, at);
    }
    checked.push(window);
  }
  return result;
}

export async function sealSchedule(
  page: DataPage,
  request: DataRequest,
  key: DataPartitionKey,
  base: DataSnapshot,
): Promise<DataPage> {
  const { subjects, operation, params } = request;
  const paramsHash = providerHash(params);
  const rows: DataRecord[] = [];
  const coverage = [];
  if (
    page.coverage.length !== subjects.length ||
    page.rechecks ||
    page.cursor !== null
  )
    throw Error('Incomplete schedule manifest');
  for (const subject of subjects) {
    const window = page.coverage.find((c) => c.subject === subject);
    const access = window?.schedule?.access;
    if (
      !window ||
      typeof access !== 'string' ||
      !access.trim() ||
      access.length > 512 ||
      window.provenance !==
        (operation === 'sync' ? 'observed' : 'reconstructed')
    )
      throw Error('Invalid schedule coverage');
    const { from, to } = window;
    const scheduleScope = providerHash({ access, paramsHash });
    const keys = new Set<string>();
    const events = [];
    for (const row of page.rows) {
      if (row.subject !== subject) continue;
      if (
        row.kind !== 'event' ||
        row.state !== 'scheduled' ||
        row.scheduledAt === null ||
        row.scheduledAt < from ||
        row.scheduledAt >= to ||
        keys.has(row.key) ||
        row.provenance !== window.provenance ||
        row.availableAt !== window.availableAt
      )
        throw Error('Invalid or duplicate schedule event');
      rows.push({ ...row, scheduleScope });
      keys.add(row.key);
      events.push({ key: row.key, scheduledAt: row.scheduledAt });
    }
    coverage.push({ ...window, schedule: { access, paramsHash, events } });
    if (operation !== 'sync' || !base.sequence) continue;
    const archive = await readProviderArchive({
      ...key,
      snapshot: base,
      subject,
      from,
      to,
    });
    const previous = archive.coverage
      .filter((c) => c.provenance === 'observed' && c.schedule)
      .sort(newestFirst);
    // The base sequence is checked again inside the publication transaction.
    // Only absence within the same entitlement and filter scope is evidence.
    for (const [id, at] of scheduledKeys(previous, from, to)) {
      if (keys.has(id)) continue;
      const prior = previous.find((c) => c.from <= at && at < c.to)?.schedule;
      if (prior?.access !== access || prior.paramsHash !== paramsHash) continue;
      rows.push({
        kind: 'event',
        subject,
        key: id,
        scheduledAt: at,
        state: 'cancelled',
        scheduleScope,
        value: { reason: 'absentFromSchedule' },
        publishedAt: null,
        provenance: 'observed',
      });
    }
  }
  return { ...page, rows, coverage };
}

export function matchingScheduleWindows(coverage: Coverage) {
  const windows = coverage.filter((c) => c.schedule).sort(newestFirst);
  const first = windows[0];
  if (!first) return [];
  const changed = windows.findIndex(
    (c) =>
      c.schedule?.access !== first.schedule?.access ||
      c.schedule?.paramsHash !== first.schedule?.paramsHash ||
      c.provenance !== first.provenance,
  );
  return changed < 0 ? windows : windows.slice(0, changed);
}

export function selectSchedule(
  observations: ProviderArchive['rows'],
  coverage: Coverage,
  params: DataParams,
  t: number,
  from: number,
  to: number,
  maxAgeMs: number,
  diagnostic: boolean,
): { rows: ProviderArchive['rows']; status: DataStatus } {
  const paramsHash = providerHash(params);
  const same = matchingScheduleWindows(
    coverage.filter((c) => c.schedule?.paramsHash === paramsHash),
  );
  const first = same[0];
  if (!first) return { rows: [], status: 'unavailable' };
  const scope = providerHash({ access: first.schedule!.access, paramsHash });
  const fresh = same.filter((c) => t - c.availableAt <= maxAgeMs);
  if (!fresh.length) return { rows: [], status: 'stale' };
  if (providerGaps(fresh, from, to).length)
    return {
      rows: [],
      status: providerGaps(same, from, to).length ? 'partial' : 'stale',
    };
  const keys = scheduledKeys(fresh, from, to);
  const rows = selectProviderRows(
    observations.filter(
      (r) => r.scheduleScope === scope && r.provenance === first.provenance,
    ),
    t,
    from,
    to - 1,
    diagnostic,
  ).filter(
    (row) =>
      row.kind === 'event' &&
      row.state === 'scheduled' &&
      keys.get(row.key) === row.scheduledAt,
  );
  return { rows, status: rows.length === keys.size ? 'available' : 'partial' };
}
