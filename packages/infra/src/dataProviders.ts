import { createHash } from 'node:crypto';
import type {
  DataCoverageInterval,
  DataPage,
  DataRecord,
  DataSnapshot,
  DataObservation,
  DataRange,
  DataSubject,
} from '@tradejs/types';
import { getPool } from './timescale/pool';

export { stageProviderFiles, providerFiles } from './providerFiles';
export { createCollectorTransport } from './providerTransport';
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)]),
    );
  return value;
}
export const providerHash = (v: unknown) =>
  createHash('sha256')
    .update(JSON.stringify(sorted(v)))
    .digest('hex');

export interface DataPartitionKey {
  scope: string;
  dataset: string;
  schemaVersion: number;
}
export type ProviderArchive = {
  rows: DataObservation[];
  coverage: (DataCoverageInterval & {
    sequence?: number;
    availableAt: number;
    observedAt: number;
  })[];
};
export type ProviderRead = DataPartitionKey &
  DataRange & { subject: string; snapshot: DataSnapshot };
export const ensureDataProviderSchema = async () => {
  await getPool().query(`
 CREATE TABLE IF NOT EXISTS provider_batches (
 scope text NOT NULL, seq bigint NOT NULL, digest text NOT NULL, manifest jsonb NOT NULL,
 sealed_at bigint, PRIMARY KEY(scope,seq));
 CREATE TABLE IF NOT EXISTS provider_observations (
 scope text NOT NULL,dataset text NOT NULL, schema_version integer NOT NULL,
 subject text NOT NULL, item_key text NOT NULL,revision bigint NOT NULL,
 seq bigint NOT NULL, content_hash text NOT NULL, observed_at bigint NOT NULL,record jsonb NOT NULL,
 PRIMARY KEY(scope,dataset,schema_version,subject,item_key,revision));
 CREATE INDEX IF NOT EXISTS provider_read ON provider_observations
 (scope,dataset,schema_version,subject,seq,((record->>'availableAt')::bigint));
 CREATE TABLE IF NOT EXISTS provider_conflicts (
 scope text NOT NULL,dataset text NOT NULL,schema_version integer NOT NULL,
 subject text NOT NULL,item_key text NOT NULL, observed_at bigint NOT NULL,
 original jsonb NOT NULL, incoming jsonb NOT NULL,
 PRIMARY KEY(scope,dataset,schema_version,subject));
 CREATE TABLE IF NOT EXISTS provider_coverage (
 scope text NOT NULL,dataset text NOT NULL,schema_version integer NOT NULL,
 subject text NOT NULL,range_start bigint NOT NULL,range_end bigint NOT NULL,
 seq bigint NOT NULL,record jsonb NOT NULL);
 CREATE INDEX IF NOT EXISTS provider_coverage_range ON provider_coverage
 (scope,dataset,schema_version,subject,range_end,range_start,seq);`);
};

const emptySnapshot = (scope: string): DataSnapshot => ({
  scope,
  sequence: 0,
  hash: providerHash({ scope }),
});

// Snapshots passed through a worker or JSON are verified once in the receiving process.
const verified = new WeakSet<DataSnapshot>();
function verifiedSnapshot(snapshot: DataSnapshot) {
  Object.freeze(snapshot);
  verified.add(snapshot);
  return snapshot;
}
export async function pinProviderSnapshot(
  scope: string,
  expected?: DataSnapshot,
): Promise<DataSnapshot> {
  if (
    expected &&
    (expected.scope !== scope ||
      !Number.isSafeInteger(expected.sequence) ||
      expected.sequence < 0)
  )
    throw Error('Invalid data snapshot scope');
  const { rows } = await getPool()
    .query<{
      seq: string;
      digest: string;
      manifest: unknown;
    }>(
      `
 SELECT seq,digest,manifest FROM provider_batches WHERE scope=$1 AND sealed_at IS NOT NULL AND ($2::bigint IS NULL OR seq=$2) ORDER BY seq DESC LIMIT 1`,
      [scope, expected?.sequence ?? null],
    )
    .catch((error: unknown) => {
      if (
        !expected?.sequence &&
        error instanceof Error &&
        'code' in error &&
        error.code === '42P01'
      )
        return { rows: [] };
      throw error;
    });
  const row = rows[0];
  if (row && providerHash(row.manifest) !== row.digest)
    throw Error('Invalid provider manifest checksum');
  const snapshot = row
    ? { scope, sequence: Number(row.seq), hash: row.digest }
    : emptySnapshot(scope);
  if (
    expected &&
    (snapshot.hash !== expected.hash || snapshot.sequence !== expected.sequence)
  )
    throw Error('Missing or changed provider snapshot');
  return verifiedSnapshot(snapshot);
}

export async function confirmedProviderCursor(
  snapshot: DataSnapshot,
  stream: string,
  from: number,
) {
  const { rows } = await getPool().query<{ cursor: string | null }>(
    `SELECT manifest->>'cursor' AS cursor FROM provider_batches
 WHERE scope=$1 AND seq<=$2 AND sealed_at IS NOT NULL AND manifest->'checkpoint'->>'stream'=$3
 AND (manifest->'checkpoint'->>'to')::bigint=$4 ORDER BY seq DESC LIMIT 1`,
    [snapshot.scope, snapshot.sequence, stream, from],
  );
  return rows[0]?.cursor ?? null;
}
const readTime = (r: DataRecord) =>
  r.kind === 'period' ? r.end : r.kind === 'tick' ? r.eventAt : 0;

class ImmutableConflict extends Error {
  constructor(
    readonly original: DataRecord,
    readonly incoming: DataRecord,
  ) {
    super('Immutable provider conflict; subject quarantined');
  }
}
function sourceContent(row: DataRecord) {
  const { provenance, availableAt, proof, ...content } = row;
  return providerHash(content);
}

// Publication is serialized only within a project. No HTTP requests while holding a DB lock.
// A committed but not yet sealed batch stays invisible. A retry seals it before advancing.
export async function publishProviderPages(
  partition: DataPartitionKey,
  pages: readonly DataPage[],
  mapping: DataSubject,
  base: DataSnapshot,
  signal: AbortSignal,
  checkpoint?: { stream: string; to: number },
  immutableSubjects?: readonly string[],
) {
  if (
    !pages.length ||
    !pages.at(-1)?.complete ||
    pages.slice(0, -1).some((p) => p.complete)
  )
    throw Error('Incomplete data batch');
  const { scope, dataset, schemaVersion } = partition;
  const args = [scope, dataset, schemaVersion];
  const client = await getPool().connect();
  let locked = false;
  try {
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [
      'tradejs.providers.' + scope,
    ]);
    locked = true;
    const seal = () =>
      client.query(
        // A collector clock ahead of PostgreSQL must not expose coverage before its rows.
        `UPDATE provider_batches SET sealed_at=GREATEST(
          (manifest->>'observedAt')::bigint,
          ceil(extract(epoch from clock_timestamp())*1000)::bigint
        ) WHERE scope=$1 AND sealed_at IS NULL`,
        [scope],
      );
    await seal();
    await client.query('BEGIN');
    const {
      rows: [prior],
    } = await client.query<{ seq: string; digest: string }>(
      'SELECT seq,digest FROM provider_batches WHERE scope=$1 ORDER BY seq DESC LIMIT 1',
      [scope],
    );
    const prev = Number(prior?.seq ?? 0);
    if (
      base.scope !== scope ||
      base.sequence !== prev ||
      base.hash !== (prior?.digest ?? emptySnapshot(scope).hash)
    )
      throw Error('Stale data batch; retry the window');
    if (
      immutableSubjects &&
      (
        await client.query(
          'SELECT 1 FROM provider_conflicts WHERE scope=$1 AND dataset=$2 AND schema_version=$3 AND subject=ANY($4::text[]) LIMIT 1',
          [...args, immutableSubjects],
        )
      ).rowCount
    )
      throw Error('Immutable provider subject quarantined');
    const seq = prev + 1;
    const observedAt = Date.now();
    const items: string[] = [];
    let repeats = 0;
    const covered: DataCoverageInterval[] = [];
    const diagnostics: DataRecord[] = [];
    for (const page of pages) {
      signal.throwIfAborted();
      covered.push(...page.coverage);
      if (page.diagnostics) diagnostics.push(...page.diagnostics);
      const records = page.rechecks
        ? [...page.rows, ...page.rechecks]
        : page.rows;
      for (let i = 0; i < records.length; i += 500) {
        const chunk = records.slice(i, i + 500);
        const { rows } = await client.query<{
          subject: string;
          item_key: string;
          revision: string;
          content_hash: string;
          record: DataRecord;
        }>(
          `
 SELECT DISTINCT ON(o.subject,o.item_key) o.subject,o.item_key,o.revision,o.content_hash,o.record
 FROM provider_observations o JOIN jsonb_to_recordset($4::jsonb) AS k(subject text,key text)
 ON o.subject=k.subject AND o.item_key=k.key WHERE scope=$1 AND dataset=$2 AND schema_version=$3
 ORDER BY o.subject,o.item_key,o.revision DESC`,
          [
            ...args,
            JSON.stringify(chunk.map(({ subject, key }) => ({ subject, key }))),
          ],
        );
        const latest = new Map(
          rows.map((r) => [JSON.stringify([r.subject, r.item_key]), r]),
        );
        const additions = [];
        for (const [offset, row] of chunk.entries()) {
          const id = JSON.stringify([row.subject, row.key]);
          const old = latest.get(id);
          const digest = providerHash(row);
          if (
            immutableSubjects &&
            old &&
            sourceContent(old.record) !== sourceContent(row)
          )
            throw new ImmutableConflict(old.record, row);
          // A subsequent backfill must not supersede an observed or verified revision.
          if (
            old &&
            old.record.provenance !== 'reconstructed' &&
            row.provenance === 'reconstructed'
          )
            continue;
          // A full series may cover years outside the requested window. Only
          // revise existing keys there, without promoting reconstructed history.
          if (i + offset >= page.rows.length) {
            if (!old) continue;
            if (
              old.record.provenance === 'reconstructed' &&
              old.content_hash ===
                providerHash({
                  ...row,
                  provenance: 'reconstructed',
                  availableAt: old.record.availableAt,
                })
            ) {
              repeats++;
              continue;
            }
          }
          if (old?.content_hash === digest) {
            repeats++;
            continue;
          }
          if (
            old?.record.sourceRevision !== undefined &&
            (row.sourceRevision === undefined ||
              row.sourceRevision <= old.record.sourceRevision)
          )
            throw Error('Conflicting or obsolete source revision');
          if (
            old?.record.availableAt !== undefined &&
            // An estimated historical delay is not a lower bound on a real receipt.
            !(
              old.record.provenance === 'reconstructed' &&
              row.provenance !== 'reconstructed'
            ) &&
            row.availableAt !== undefined &&
            row.availableAt < old.record.availableAt
          )
            throw Error('Out of order data revision');
          const revision = Number(old?.revision ?? 0) + 1;
          latest.set(id, {
            subject: row.subject,
            item_key: row.key,
            revision: String(revision),
            content_hash: digest,
            record: row,
          });
          additions.push({
            subject: row.subject,
            key: row.key,
            revision,
            digest,
            record: row,
          });
          items.push(digest);
        }
        if (additions.length)
          await client.query(
            `
 INSERT INTO provider_observations
 SELECT $1,$2,$3,subject,key,revision,$4,digest,$5,record FROM jsonb_to_recordset($6::jsonb)
 AS r(subject text,key text,revision bigint,digest text,record jsonb)`,
            [...args, seq, observedAt, JSON.stringify(additions)],
          );
      }
    }
    const manifest = {
      ...partition,
      seq,
      previous: base.hash,
      observedAt,
      items,
      covered,
      mapping,
      ...(diagnostics.length ? { diagnostics } : {}),
      ...(checkpoint ? { checkpoint, cursor: pages.at(-1)?.cursor } : {}),
    };
    const hash = providerHash(manifest);
    await client.query(
      `INSERT INTO provider_coverage SELECT $1,$2,$3,subject,"from","to",$4,entry
 FROM jsonb_array_elements($5::jsonb) AS t(entry) CROSS JOIN LATERAL
 jsonb_to_record(entry) AS r(subject text,"from" bigint,"to" bigint)`,
      [...args, seq, JSON.stringify(covered)],
    );
    await client.query(
      'INSERT INTO provider_batches(scope,seq,digest,manifest) VALUES($1,$2,$3,$4)',
      [scope, seq, hash, manifest],
    );
    signal.throwIfAborted();
    await client.query('COMMIT');
    await seal();
    return {
      snapshot: verifiedSnapshot({ scope, sequence: seq, hash }),
      updates: items.length,
      repeats,
      ...(diagnostics.length ? { diagnostics } : {}),
    };
  } catch (error) {
    await client.query('ROLLBACK');
    // Keep the lock across the rollback. Evidence survives, but neither a
    // conflicting row nor unrelated rows in the failed batch become visible.
    if (error instanceof ImmutableConflict) {
      await client.query(
        'INSERT INTO provider_conflicts VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
        [
          ...args,
          error.incoming.subject,
          error.incoming.key,
          Date.now(),
          error.original,
          error.incoming,
        ],
      );
    }
    throw error;
  } finally {
    try {
      if (locked)
        await client.query(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
          ['tradejs.providers.' + scope],
        );
    } finally {
      client.release();
    }
  }
}

export async function readProviderArchive(
  q: ProviderRead,
): Promise<ProviderArchive> {
  const { scope, dataset, schemaVersion, subject, from, to, snapshot } = q;
  if (snapshot.scope !== scope) throw Error('Provider scope mismatch');
  if (!verified.has(snapshot)) {
    await pinProviderSnapshot(scope, snapshot);
    verifiedSnapshot(snapshot);
  }
  if (snapshot.sequence === 0) return { rows: [], coverage: [] };
  const args = [
    scope,
    dataset,
    schemaVersion,
    subject,
    snapshot.sequence,
    from,
    to,
  ];
  const filter = `o.scope=$1 AND o.dataset=$2 AND o.schema_version=$3 AND o.subject=$4
 AND o.seq<=$5 AND b.sealed_at IS NOT NULL`;
  const { rows } = await getPool().query<{
    record: DataRecord;
    revision: string;
    observed_at: string;
    sealed_at: string;
    content_hash: string;
  }>(
    `
 WITH candidates AS (
 SELECT DISTINCT item_key FROM provider_observations o JOIN provider_batches b USING(scope,seq)
 WHERE ${filter} AND CASE record->>'kind'
 WHEN 'period' THEN (record->>'end')::bigint>$6 AND (record->>'start')::bigint<$7
 WHEN 'tick' THEN (record->>'eventAt')::bigint BETWEEN $6 AND $7
 ELSE COALESCE(record->>'scheduledAt',record->>'publishedAt',record->>'availableAt',observed_at::text)::bigint BETWEEN $6 AND $7 END)
 SELECT record,revision,observed_at,sealed_at,content_hash FROM provider_observations o
 JOIN provider_batches b USING(scope,seq) JOIN candidates USING(item_key)
 WHERE ${filter} ORDER BY item_key,revision`,
    args,
  );
  const cov = await getPool().query<{
    record: DataCoverageInterval;
    seq: string;
    sealed_at: string;
    valid: boolean;
  }>(
    `
 SELECT record,o.seq,sealed_at,(manifest->'covered') @> jsonb_build_array(record) AS valid FROM provider_coverage o JOIN provider_batches b USING(scope,seq)
 WHERE ${filter} AND range_end>$6 AND range_start<$7 ORDER BY range_start,range_end,o.seq`,
    args,
  );
  if (cov.rows.some((c) => !c.valid)) throw Error('Invalid provider coverage');
  return {
    rows: rows.map(
      ({ record: r, revision, observed_at, sealed_at, content_hash }) => {
        if (providerHash(r) !== content_hash)
          throw Error('Provider record checksum mismatch');
        return {
          ...r,
          dataset,
          schemaVersion,
          revision: Number(revision),
          observedAt: Number(observed_at),
          availableAt: Math.max(
            r.availableAt ?? 0,
            r.publishedAt ?? 0,
            readTime(r),
            r.provenance === 'observed'
              ? Math.max(Number(sealed_at), Number(observed_at))
              : 0,
          ),
        };
      },
    ),
    coverage: cov.rows.map(({ record: r, sealed_at, seq }) => ({
      ...r,
      ...(r.schedule ? { sequence: Number(seq) } : {}),
      observedAt: Number(sealed_at),
      availableAt:
        r.provenance === 'observed'
          ? Math.max(Number(sealed_at), r.availableAt ?? 0)
          : r.availableAt ?? Number(sealed_at),
    })),
  };
}
