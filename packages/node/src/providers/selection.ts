import type { DataRange, DataSubject, DataObservation } from '@tradejs/types';

export function providerGaps(
  intervals: readonly DataRange[],
  from: number,
  to: number,
) {
  const gaps: DataRange[] = [];
  let cursor = from;
  for (const item of [...intervals].sort((a, b) => a.from - b.from)) {
    if (cursor >= to || item.from >= to) break;
    if (item.from > cursor) gaps.push({ from: cursor, to: item.from });
    cursor = Math.max(cursor, item.to);
  }
  if (cursor < to) gaps.push({ from: cursor, to });
  return gaps;
}

export const utcDayMs = 86400000;

export function coversSubjectWindow(
  rule: DataSubject,
  symbol: string,
  subject: string,
  from: number,
  to: number,
  asOf: number,
) {
  if (rule.kind !== 'mapped') return true;
  const mappings = rule.mappings.filter(
    (m) =>
      m.symbol === symbol &&
      m.availableAt <= asOf &&
      m.from < to &&
      m.to > from,
  );
  return (
    mappings.every((m) => m.subject === subject) &&
    !providerGaps(mappings, from, to).length
  );
}

export function subjectAt(rule: DataSubject, symbol: string, t: number) {
  if (rule.kind === 'global') return 'global';
  if (rule.kind === 'symbol') return symbol;
  const matches = rule.mappings.filter(
    (m) => m.symbol === symbol && m.availableAt <= t && m.from <= t && t < m.to,
  );
  return matches.length === 1 ? matches[0].subject : undefined;
}

// A cancellation or reschedule can remove an event from the requested window.
export function selectProviderRows(
  rows: readonly DataObservation[],
  t: number,
  from: number,
  to: number,
  diagnostic: boolean,
) {
  const latest = new Map<string, DataObservation>();
  for (const row of rows) {
    if (
      row.availableAt > t ||
      (!diagnostic && row.provenance === 'reconstructed')
    )
      continue;
    const old = latest.get(row.key);
    if (
      !old ||
      (old.provenance === 'reconstructed' &&
        row.provenance !== 'reconstructed') ||
      ((old.provenance === 'reconstructed') ===
        (row.provenance === 'reconstructed') &&
        (row.availableAt > old.availableAt ||
          (row.availableAt === old.availableAt && row.revision > old.revision)))
    )
      latest.set(row.key, row);
  }
  const timestamp = (r: DataObservation) =>
    r.kind === 'period'
      ? r.end
      : r.kind === 'tick'
        ? r.eventAt
        : r.scheduledAt ?? r.publishedAt ?? r.availableAt;
  return [...latest.values()]
    .filter((r) => {
      const time = timestamp(r);
      if (r.kind === 'period') return time > from && time <= t && time <= to;
      if (r.kind === 'tick') return time >= from && time <= t;
      return (
        r.state !== 'cancelled' &&
        time >= from &&
        (time <= t || (r.state === 'scheduled' && time <= to))
      );
    })
    .sort((a, b) => timestamp(a) - timestamp(b) || a.key.localeCompare(b.key));
}
