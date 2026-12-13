import * as db from '@tradejs/infra/dataProviders';
import type {
  DataRequest,
  DataRecord,
  DataPage,
  DataSnapshot,
  DataObservation,
} from '@tradejs/types';
import { sealSchedule, selectSchedule } from '../providers/schedule';

jest.mock('@tradejs/infra/dataProviders', () => ({
  __esModule: true,
  ...jest.requireActual('@tradejs/infra/dataProviders'),
}));
const key = { scope: 'unit', dataset: 'demo.unlocks', schemaVersion: 1 };
const base: DataSnapshot = { scope: key.scope, sequence: 0, hash: 'test' };
const subject = 'token';
const monday = Date.UTC(2026, 11, 14);
const day = 86400000;
const friday = monday + 4 * day;
const sunday = monday + 6 * day;
const request: DataRequest = {
  operation: 'sync',
  from: monday,
  to: monday + 14 * day,
  params: {},
  subjects: [subject],
  cursor: null,
  maxRequests: 1,
  signal: new AbortController().signal,
};
function page(dates: number[], access = 'same'): DataPage {
  const rows: DataRecord[] = dates.map((at) => ({
    subject,
    key: String(at),
    kind: 'event',
    scheduledAt: at,
    state: 'scheduled',
    publishedAt: null,
    value: { amount: 100 },
    provenance: 'observed',
  }));
  return {
    rows,
    coverage: [
      {
        subject,
        from: request.from,
        to: request.to,
        provenance: 'observed',
        schedule: { access },
      },
    ],
    complete: true,
    cursor: null,
  };
}
function recorded(p: DataPage, at: number): db.ProviderArchive {
  return {
    rows: p.rows.map(
      (r): DataObservation => ({
        ...r,
        ...key,
        revision: 1,
        observedAt: at,
        availableAt: at,
      }),
    ),
    coverage: p.coverage.map((c) => ({
      ...c,
      observedAt: at,
      availableAt: at,
    })),
  };
}
afterEach(() => jest.restoreAllMocks());
it('withdraws only previously covered events with matching filters and entitlements', async () => {
  const initial = recorded(
    await sealSchedule(page([friday]), request, key, base),
    monday,
  );
  jest.spyOn(db, 'readProviderArchive').mockResolvedValue(initial);
  const next = { ...base, sequence: 1 };
  const changed = await sealSchedule(page([sunday]), request, key, next);
  expect(changed.rows).toMatchObject([
    { state: 'scheduled', scheduledAt: sunday },
    {
      state: 'cancelled',
      scheduledAt: friday,
      value: { reason: 'absentFromSchedule' },
    },
  ]);
  expect(changed.coverage[0].schedule?.events).toEqual([
    { key: String(sunday), scheduledAt: sunday },
  ]);
  expect(
    (await sealSchedule(page([], 'different'), request, key, next)).rows,
  ).toEqual([]);
  expect(
    (
      await sealSchedule(
        page([]),
        { ...request, params: { accessVersion: 2 } },
        key,
        next,
      )
    ).rows,
  ).toEqual([]);
  const narrow = page([]);
  narrow.coverage[0].to = friday;
  expect((await sealSchedule(narrow, request, key, next)).rows).toEqual([]);
  await expect(
    sealSchedule(page([friday, friday]), request, key, next),
  ).rejects.toThrow('duplicate');
  await expect(
    sealSchedule(page([request.to]), request, key, next),
  ).rejects.toThrow('event');
  await expect(sealSchedule(page([], ''), request, key, next)).rejects.toThrow(
    'coverage',
  );
});
it('uses the check time for freshness, the exact right edge and the latest complete manifest', async () => {
  const end = monday + 7 * day;
  const p = await sealSchedule(
    page([monday, friday, end, end + 1]),
    request,
    key,
    base,
  );
  const archive = recorded(p, monday);
  const select = (t: number) =>
    selectSchedule(
      archive.rows,
      archive.coverage,
      {},
      t,
      t + 1,
      t + 7 * day + 1,
      day,
      false,
    );
  expect(select(monday).rows.map((r) => r.key)).toEqual([
    String(friday),
    String(end),
  ]);
  expect(select(monday + day).status).toBe('available');
  expect(select(monday + day + 1).status).toBe('stale');
  archive.coverage[0].to = end;
  expect(select(monday).status).toBe('partial');
  archive.coverage[0].to = request.to;
  archive.rows = archive.rows.filter((r) => r.key !== String(friday));
  expect(select(monday).status).toBe('partial');
  const newer = recorded(
    await sealSchedule(page([], 'new'), request, key, base),
    monday + 100,
  );
  archive.coverage.push(...newer.coverage);
  expect(select(monday + 100)).toEqual({ rows: [], status: 'available' });
});
it('shows Friday on Tuesday and only Sunday once the Wednesday reschedule is visible', async () => {
  const initial = recorded(
    await sealSchedule(page([friday]), request, key, base),
    monday,
  );
  jest.spyOn(db, 'readProviderArchive').mockResolvedValue(initial);
  const updated = recorded(
    await sealSchedule(page([sunday]), request, key, { ...base, sequence: 1 }),
    monday + 2 * day,
  );
  const read = (t: number) =>
    selectSchedule(
      [...initial.rows, ...updated.rows],
      [...initial.coverage, ...updated.coverage].filter(
        (c) => c.availableAt <= t,
      ),
      {},
      t,
      t + 1,
      t + 7 * day + 1,
      day,
      false,
    );
  expect(read(monday - 1).status).toBe('unavailable');
  expect(read(monday + day).rows.map((r) => r.key)).toEqual([String(friday)]);
  expect(read(monday + 2 * day - 1).status).toBe('stale');
  expect(read(monday + 2 * day).rows.map((r) => r.key)).toEqual([
    String(sunday),
  ]);
});
it('keeps schedule values separate across access versions', async () => {
  const a = recorded(
    await sealSchedule(page([friday]), request, key, base),
    monday,
  );
  const changed = page([friday]);
  changed.rows[0].value = { amount: 200 };
  const b = recorded(
    await sealSchedule(
      changed,
      { ...request, params: { version: 2 } },
      key,
      base,
    ),
    monday + 5,
  );
  const select = (params: DataRequest['params']) =>
    selectSchedule(
      [...a.rows, ...b.rows],
      [...a.coverage, ...b.coverage],
      params,
      monday + 10,
      monday + 11,
      monday + 7 * day + 11,
      day,
      false,
    );
  expect(select({}).rows[0].value.amount).toBe(100);
  expect(select({ version: 2 }).rows[0].value.amount).toBe(200);
  expect(select({ version: 3 }).status).toBe('unavailable');
});
