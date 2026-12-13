import type { NewsEvent, NewsFact, NewsRelease } from '@tradejs/types';

const official = {
  'us.cpi': 'bls',
  'us.pce': 'bea',
  'us.employment': 'bls',
  'us.fomc.decision': 'fed',
} as const;

const keyOf = (e: NewsEvent, r: NewsRelease) =>
  [e.type, r.metric, r.period].join(':');
const matches = (f: NewsFact, r: NewsRelease) =>
  f.metric === r.metric && f.period === r.period;
const byAvailability = (a: NewsEvent, b: NewsEvent) =>
  a.availableAt - b.availableAt || a.revision - b.revision;

function consensusBefore(history: NewsEvent[], at: number) {
  const prior = history.findLast((e) => e.availableAt < at);
  if (prior?.status !== 'scheduled' || prior.release?.forecast == null)
    return undefined;
  return {
    value: prior.release.forecast,
    availableAt: prior.availableAt,
    sourceUrl: prior.url,
  };
}

/** Combine immutable, already visible revisions before choosing recent/upcoming events.
 * Never infer a common release from coincident timestamps or an event title. */
export function mergeNewsReleases(
  history: NewsEvent[],
  latest: Map<string, NewsEvent>,
) {
  const conflicts = new Set<string>();
  const external = new Map<string, NewsEvent[]>();
  const versions = new Map<string, NewsEvent[]>();
  for (const e of history) {
    const id = e.provider + ':' + e.eventId;
    const revisions = versions.get(id) ?? [];
    revisions.push(e);
    versions.set(id, revisions);
  }
  for (const [id, e] of latest) {
    if (e.provider !== 'trading-economics' || !e.release) continue;
    latest.delete(id);
    if (e.status === 'cancelled') continue;
    const key = keyOf(e, e.release);
    const group = external.get(key) ?? [];
    group.push(e);
    external.set(key, group);
  }
  for (const [key, candidates] of external) {
    const source = candidates[0],
      release = source.release!;
    const revisions = versions
      .get(source.provider + ':' + source.eventId)!
      .sort(byAvailability);
    if (revisions.some((e) => !e.release || keyOf(e, e.release) !== key)) {
      conflicts.add(key);
      continue;
    }
    const agency = official[source.type as keyof typeof official];
    const agencies = [...latest].filter(
      ([id, e]) =>
        e.provider === agency &&
        e.type === source.type &&
        (e.eventId === key ||
          (source.type === 'us.fomc.decision' &&
            e.eventId === release.period) ||
          versions
            .get(id)
            ?.some((v) => v.facts?.some((f) => matches(f, release)))),
    );
    if (candidates.length !== 1 || agencies.length > 1) {
      conflicts.add(key);
      continue;
    }
    const first = revisions.find((e) => e.status === 'published');
    const exact = revisions.find(
      (e) => e.status === 'published' && e.publishedAt !== null,
    );
    if (!agencies.length) {
      const { release: _release, ...event } = exact ?? first ?? source;
      if (first?.facts?.[0]) {
        const consensus =
          exact?.publishedAt != null
            ? consensusBefore(revisions, exact.publishedAt)
            : undefined;
        event.facts = [
          { ...first.facts[0], ...(consensus ? { consensus } : {}) },
        ];
      }
      latest.set(source.provider + ':' + source.eventId, event);
      continue;
    }
    const [id, event] = agencies[0];
    if (event.status !== 'published') continue;
    const ordered = versions.get(id)!.sort(byAvailability);
    const initial = ordered.find(
      (e) =>
        e.status === 'published' && e.facts?.some((f) => matches(f, release)),
    );
    const facts = initial?.facts?.filter((f) => matches(f, release)) ?? [];
    const fact = facts[0];
    if (!initial || !fact || facts.length !== 1 || fact.unit !== release.unit) {
      conflicts.add(key);
      continue;
    }
    const publishedAt = initial.publishedAt ?? event.publishedAt;
    const consensus =
      publishedAt !== null
        ? consensusBefore(revisions, publishedAt)
        : undefined;
    const disputed =
      (first?.facts?.[0] && first.facts[0].actual !== fact.actual) ||
      (fact.consensus && consensus && fact.consensus.value !== consensus.value);
    if (disputed) conflicts.add(key);
    const { consensus: existing, ...measurement } = fact;
    const accepted = disputed ? undefined : existing ?? consensus;
    const other = event.facts?.filter((f) => !matches(f, release)) ?? [];
    latest.set(id, {
      ...event,
      publishedAt,
      facts: [
        ...other,
        { ...measurement, ...(accepted ? { consensus: accepted } : {}) },
      ],
    });
  }
  return [...conflicts].sort();
}
