/** @jest-environment node */
import { getPool, closePool } from '../timescale/pool';
import {
  confirmedProviderCursor,
  ensureDataProviderSchema,
  pinProviderSnapshot,
  providerHash,
  publishProviderPages,
  readProviderArchive,
} from '../dataProviders';
import type { DataPage, DataSnapshot } from '@tradejs/types';

const integration = process.env.TRADEJS_PROVIDER_TEST_DB === '1' ? it : it.skip;
integration(
  'publishes once, rejects conflicts, retains both revisions and isolates readers on PostgreSQL',
  async () => {
    const prior = process.env.PG_POOL_MAX;
    process.env.PG_POOL_MAX = '1';
    const pool = getPool();
    try {
      // All test tables belong to one temporary schema and disappear with this session.
      await pool.query(
        'SET search_path=pg_temp; CREATE TEMP TABLE provider_test_session (n integer)',
      );
      expect(
        (await pool.query('SELECT current_schema() AS name')).rows[0].name,
      ).toMatch(/^pg_temp_/);
      await ensureDataProviderSchema();
      await ensureDataProviderSchema();
      const scope = providerHash('fixture');
      const key = { scope, dataset: 'demo.flow', schemaVersion: 1 };
      const empty = await pinProviderSnapshot(scope);
      const signal = new AbortController().signal;
      const page = (version: number, usd: number): DataPage => ({
        rows: [
          {
            kind: 'period',
            subject: 'global',
            start: 100,
            end: 999,
            key: 'period',
            provenance: 'verified',
            proof: 'fixture',
            availableAt: version === 1 ? 1000 : 1300,
            sourceRevision: version,
            value: { usd },
            publishedAt: null,
          },
        ],
        coverage: [
          {
            subject: 'global',
            from: 100,
            to: 1500,
            provenance: 'verified',
            availableAt: 1000,
            proof: 'fixture',
          },
        ],
        complete: true,
        cursor: 'position-' + version,
      });
      const commit = (snapshot: DataSnapshot, ...pages: DataPage[]) =>
        publishProviderPages(key, pages, { kind: 'global' }, snapshot, signal, {
          stream: 'a',
          to: 1500,
        });
      const read = (snapshot: DataSnapshot) =>
        readProviderArchive({
          ...key,
          snapshot,
          subject: 'global',
          from: 100,
          to: 1500,
        });
      const a = await commit(empty, page(1, 1));
      await expect(
        commit(a.snapshot, { ...page(2, 2), complete: false }, page(2, 9)),
      ).rejects.toThrow('Conflicting');
      expect(await pinProviderSnapshot(scope)).toEqual(a.snapshot);
      expect(await confirmedProviderCursor(a.snapshot, 'a', 1500)).toBe(
        'position-1',
      );
      const b = await commit(a.snapshot, page(2, 2));
      await expect(commit(a.snapshot, page(3, 3))).rejects.toThrow('Stale');
      const repeat = await commit(b.snapshot, page(2, 2));
      expect(repeat).toMatchObject({ updates: 0, repeats: 1 });
      expect((await read(a.snapshot)).rows).toHaveLength(1);
      expect(
        (await read(repeat.snapshot)).rows.map((r) => [
          r.revision,
          r.availableAt,
          r.value.usd,
        ]),
      ).toEqual([
        [1, 1000, 1],
        [2, 1300, 2],
      ]);
      await expect(
        pinProviderSnapshot(scope, { ...a.snapshot, hash: 'changed' }),
      ).rejects.toThrow('changed');
      const observed = page(3, 3);
      const now = Date.now();
      const latest = await commit(repeat.snapshot, {
        ...observed,
        rows: [{ ...observed.rows[0], provenance: 'observed' }],
      });
      expect(
        (await read(latest.snapshot)).rows.at(-1)?.availableAt,
      ).toBeGreaterThanOrEqual(now);
      const open = { ...observed.rows[0], key: 'today' };
      const correction = {
        ...observed.rows[0],
        provenance: 'observed' as const,
        sourceRevision: 4,
        value: { usd: 4 },
      };
      const checks = {
        ...observed,
        rows: [],
        rechecks: [correction, { ...correction, key: 'unknown' }],
        diagnostics: [open],
      };
      const updated = await commit(latest.snapshot, checks);
      expect(updated).toMatchObject({ updates: 1, diagnostics: [open] });
      expect((await read(latest.snapshot)).rows.at(-1)?.value.usd).toBe(3);
      const revised = (await read(updated.snapshot)).rows;
      expect(revised.at(-1)?.value.usd).toBe(4);
      expect(revised.every((r) => r.key === 'period')).toBe(true);
      const backfill = await commit(updated.snapshot, {
        ...observed,
        rows: [
          { ...correction, provenance: 'reconstructed', value: { usd: 99 } },
        ],
      });
      expect(backfill.updates).toBe(0);
      expect(await commit(backfill.snapshot, checks)).toMatchObject({
        updates: 0,
        repeats: 1,
      });
      const delayed = {
        ...observed.rows[0],
        key: 'estimate',
        availableAt: now + 3600000,
        provenance: 'reconstructed' as const,
      };
      const historical = await commit(await pinProviderSnapshot(scope), {
        ...observed,
        rows: [delayed],
      });
      const real = await commit(historical.snapshot, {
        ...observed,
        rows: [
          {
            ...delayed,
            sourceRevision: 4,
            availableAt: 1000,
            provenance: 'observed',
          },
        ],
      });
      expect(
        (await read(historical.snapshot)).rows.filter(
          (r) => r.key === 'estimate',
        ),
      ).toHaveLength(1);
      expect(
        (await read(real.snapshot)).rows.find(
          (r) => r.key === 'estimate' && r.revision === 2,
        )?.availableAt,
      ).toBeGreaterThanOrEqual(now);
      const fixed = { ...key, dataset: 'demo.fixed' };
      const save = async (p: DataPage) =>
        publishProviderPages(
          fixed,
          [p],
          { kind: 'global' },
          await pinProviderSnapshot(scope),
          signal,
          undefined,
          ['global'],
        );
      await save(page(1, 1));
      const stable = await save(page(1, 1));
      expect(stable.repeats).toBe(1);
      await expect(save(page(1, 2))).rejects.toThrow('conflict');
      await expect(save(page(1, 1))).rejects.toThrow('quarantined');
      expect(await pinProviderSnapshot(scope)).toEqual(stable.snapshot);
      expect(
        (await pool.query('SELECT original,incoming FROM provider_conflicts'))
          .rows,
      ).toMatchObject([
        { original: { value: { usd: 1 } }, incoming: { value: { usd: 2 } } },
      ]);
      const skew = Date.now() + 60000;
      const clock = jest.spyOn(Date, 'now').mockReturnValue(skew);
      try {
        const ahead = await commit(await pinProviderSnapshot(scope), {
          ...observed,
          rows: [{ ...correction, key: 'clock-skew', sourceRevision: 1 }],
          coverage: [
            { ...observed.coverage[0], provenance: 'observed', from: 101 },
          ],
        });
        const archive = await read(ahead.snapshot);
        const row = archive.rows.find((r) => r.key === 'clock-skew')!;
        expect(row.availableAt).toBeGreaterThanOrEqual(skew);
        expect(archive.coverage.find((c) => c.from === 101)?.availableAt).toBe(
          row.availableAt,
        );
      } finally {
        clock.mockRestore();
      }
      await pool.query(
        "UPDATE pg_temp.provider_observations SET content_hash='changed' WHERE revision=1",
      );
      await expect(read(a.snapshot)).rejects.toThrow('checksum');
    } finally {
      await closePool();
      if (prior === undefined) delete process.env.PG_POOL_MAX;
      else process.env.PG_POOL_MAX = prior;
    }
  },
);
