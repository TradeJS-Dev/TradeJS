/** @jest-environment node */
import type { DataRecord, DataPage } from '@tradejs/types';
import { getPool } from '../timescale/pool';
import {
  confirmedProviderCursor,
  ensureDataProviderSchema,
  pinProviderSnapshot,
  providerHash,
  publishProviderPages,
  readProviderArchive,
} from '../dataProviders';
jest.mock('../timescale/pool', () => ({ getPool: jest.fn() }));
const key = { scope: 'fixture', dataset: 'demo.flow', schemaVersion: 1 };
const snapshot = {
  scope: key.scope,
  sequence: 0,
  hash: providerHash({ scope: key.scope }),
};
const record: DataRecord = {
  kind: 'period',
  start: 100,
  end: 500,
  publishedAt: 510,
  subject: 'global',
  key: 'balance',
  sourceRevision: 1,
  value: { usd: 0 },
  provenance: 'observed',
};
const coverage = {
  subject: 'global',
  from: 100,
  to: 800,
  provenance: 'observed' as const,
};
const page: DataPage = {
  rows: [record],
  coverage: [coverage],
  complete: true,
  cursor: null,
};
const signal = new AbortController().signal;
const bind = (query: jest.Mock) => {
  const release = jest.fn();
  (getPool as jest.Mock).mockReturnValue({
    query,
    connect: async () => ({ query, release }),
  });
  return release;
};
it('reports an empty archive before the first import and never substitutes it for a requested version', async () => {
  const query = jest
    .fn()
    .mockRejectedValue(
      Object.assign(Error('undefined_table'), { code: '42P01' }),
    );
  bind(query);
  const empty = await pinProviderSnapshot(key.scope);
  expect(
    await readProviderArchive({
      ...key,
      snapshot: empty,
      subject: 'global',
      from: 100,
      to: 800,
    }),
  ).toEqual({ rows: [], coverage: [] });
  await expect(
    pinProviderSnapshot(key.scope, { ...empty, sequence: 1 }),
  ).rejects.toThrow('undefined_table');
  expect(query).toHaveBeenCalledTimes(2);
});
it('pins only a sealed version, checks scope and rejects changed manifests and rows', async () => {
  const manifest = { ...key, items: ['a'] };
  const digest = providerHash(manifest);
  const query = jest
    .fn()
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [] })
    .mockResolvedValueOnce({ rows: [{ seq: '2', digest, manifest }] })
    .mockResolvedValueOnce({
      rows: [{ seq: '2', digest: 'invalid', manifest }],
    })
    .mockResolvedValueOnce({ rows: [{ cursor: 'next' }] });
  bind(query);
  await ensureDataProviderSchema();
  expect(await pinProviderSnapshot(key.scope)).toEqual(snapshot);
  const current = await pinProviderSnapshot(key.scope);
  expect(current).toEqual({ scope: key.scope, sequence: 2, hash: digest });
  await expect(pinProviderSnapshot(key.scope, current)).rejects.toThrow(
    'checksum',
  );
  await expect(pinProviderSnapshot('other', current)).rejects.toThrow('scope');
  expect(await confirmedProviderCursor(current, 'feed', 800)).toBe('next');
  const q = {
    ...key,
    subject: 'global',
    from: 100,
    to: 800,
    snapshot: current,
  };
  const records = [
    record,
    {
      ...record,
      key: 'tick',
      kind: 'tick',
      eventAt: 650,
      sequence: '1',
      provenance: 'verified',
      availableAt: 640,
    },
    {
      ...record,
      key: 'release',
      kind: 'event',
      scheduledAt: 720,
      state: 'scheduled',
    },
  ];
  const rows = records.map((r) => ({
    record: r,
    revision: '2',
    observed_at: '520',
    sealed_at: '600',
    content_hash: providerHash(r),
  }));
  const spans = [{ record: coverage, sealed_at: '600', valid: true }];
  query.mockResolvedValueOnce({ rows }).mockResolvedValueOnce({ rows: spans });
  const result = await readProviderArchive(q);
  expect(result.rows.map((r) => r.availableAt)).toEqual([600, 650, 600]);
  expect(result.coverage[0].availableAt).toBe(600);
  query
    .mockResolvedValueOnce({ rows: [{ ...rows[0], content_hash: 'tampered' }] })
    .mockResolvedValueOnce({ rows: spans });
  await expect(readProviderArchive(q)).rejects.toThrow('checksum');
  query
    .mockResolvedValueOnce({ rows })
    .mockResolvedValueOnce({ rows: [{ ...spans[0], valid: false }] });
  await expect(readProviderArchive(q)).rejects.toThrow('coverage');
});
it('batches unique records, rolls back a conflict and releases the writer lock', async () => {
  const query = jest.fn().mockResolvedValue({ rows: [] });
  const release = bind(query);
  const publish = (p: DataPage) =>
    publishProviderPages(key, [p], { kind: 'global' }, snapshot, signal);
  await expect(publish({ ...page, complete: false })).rejects.toThrow(
    'Incomplete',
  );
  const rows = Array.from({ length: 501 }, (_, n) => ({
    ...record,
    key: String(n),
  }));
  const result = await publish({ ...page, rows: [...rows, rows.at(-1)!] });
  expect(result).toMatchObject({
    updates: 501,
    repeats: 1,
    snapshot: { sequence: 1 },
  });
  const writes = query.mock.calls.filter(([sql]) =>
    sql.includes('INSERT INTO provider_observations'),
  );
  expect(writes.map(([, params]) => JSON.parse(params[5]).length)).toEqual([
    500, 1,
  ]);
  expect(query.mock.calls.some(([sql]) => sql === 'COMMIT')).toBe(true);
  query.mockClear();
  query.mockImplementation(async (sql: string) => ({
    rows: sql.includes('DISTINCT ON')
      ? [
          {
            subject: 'global',
            item_key: record.key,
            revision: '1',
            record,
            content_hash: providerHash(record),
          },
        ]
      : [],
  }));
  await expect(
    publish({ ...page, rows: [{ ...record, value: { usd: 42 } }] }),
  ).rejects.toThrow('Conflicting');
  expect(query.mock.calls.map(([sql]) => sql)).toContain('ROLLBACK');
  expect(query.mock.calls.at(-1)?.[0]).toContain('pg_advisory_unlock');
  expect(release).toHaveBeenCalledTimes(2);
});
