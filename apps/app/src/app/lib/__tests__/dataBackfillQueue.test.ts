/** @jest-environment node */
import { execFile } from 'node:child_process';
import { mcpStorage } from '@tradejs/infra/redis';
import { readDataCoverageSnapshot } from '@tradejs/infra/timescale/dataCoverage';
import {
  getCachedDataCoverage,
  getDataCoverageEntry,
} from '../dataCoverageCache';
import {
  drainDataBackfillQueue,
  enqueueDataBackfill,
  listDataBackfillJobs,
  updateCoverageGaps,
} from '../dataBackfillQueue';

jest.mock('node:fs', () => ({ existsSync: () => true }));
jest.mock('node:child_process', () => ({ execFile: jest.fn() }));
jest.mock('@tradejs/infra/redis', () => ({
  mcpStorage: {
    get: jest.fn(),
    put: jest.fn(),
    compare: jest.fn(),
    rateLimit: jest.fn(),
  },
}));
jest.mock('@tradejs/infra/timescale/dataCoverage', () => ({
  ...jest.requireActual('@tradejs/infra/timescale/dataCoverage'),
  readDataCoverageSnapshot: jest.fn(),
}));

const day = Date.UTC(2026, 0, 1);
const request = { dataset: 'binance-candles-15m', series: 'BTCUSDT', day };

beforeEach(() => {
  jest.clearAllMocks();
  let state: unknown = null;
  jest.mocked(mcpStorage.get).mockImplementation(async () => state as never);
  jest.mocked(mcpStorage.put).mockImplementation(async (_key, value) => {
    if (state !== null) return false;
    state = value;
    return true;
  });
  jest
    .mocked(mcpStorage.compare)
    .mockImplementation(async (_key, previous, next) => {
      if (previous !== state) return false;
      state = next;
      return true;
    });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('rotates bounded repairs across datasets and skips invalid, stale and recently attempted gaps', async () => {
  jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 3));
  const { dataset } = request;
  const nextDataset = 'binance-candles-1h';
  const period = { from: day, to: day + 86_400_000 };
  const symbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'BNBUSDT'];
  jest.mocked(readDataCoverageSnapshot).mockResolvedValue({
    coverage: {
      first: day,
      last: day,
      series: 7,
      days: [{ day, loaded: 10, missing: 6, series: 7 }],
    },
    readDay: () => [
      { key: 'DOGEUSDT', loaded: 96, missing: 0 },
      { key: 'invalid', loaded: 1, missing: 1 },
      ...symbols.map((key) => ({ key, loaded: 95, missing: 1 })),
    ],
  });
  const scan = (id = dataset) =>
    getCachedDataCoverage({ dataset: id, period, annual: true, refresh: false })
      .result;
  jest
    .mocked(mcpStorage.rateLimit)
    .mockResolvedValueOnce(false)
    .mockResolvedValue(true);
  jest.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const done = args.at(-1) as (error: null, stdout: string) => void;
    done(null, 'TRADEJS_DATA_BACKFILL {"loaded":95,"added":0,"missing":1}\n');
    return {} as ReturnType<typeof execFile>;
  });
  await scan();
  await scan(nextDataset);
  await updateCoverageGaps('root', period);
  expect(execFile).not.toHaveBeenCalled();
  await updateCoverageGaps('root', period);
  expect(execFile).toHaveBeenCalledTimes(4);
  expect((await listDataBackfillJobs('root')).map((job) => job.series)).toEqual(
    symbols.slice(0, 4).reverse(),
  );
  expect(getDataCoverageEntry(dataset, period)?.expiresAt).toBe(0);
  await scan();
  await updateCoverageGaps('root', period);
  expect(execFile).toHaveBeenCalledTimes(8);
  expect(
    (await listDataBackfillJobs('root'))
      .slice(0, 4)
      .every((job) => job.dataset === nextDataset),
  ).toBe(true);
  await updateCoverageGaps('root', period);
  expect(execFile).toHaveBeenCalledTimes(9);
  expect((await listDataBackfillJobs('root'))[0]).toMatchObject({
    dataset,
    series: 'BNBUSDT',
    status: 'partial',
  });
});

it('deduplicates a gap and lets only one worker run it, preserving a partial result for retry', async () => {
  const [a, b] = await Promise.all([
    enqueueDataBackfill('root', request),
    enqueueDataBackfill('root', request),
  ]);
  expect(a.id).toEqual(b.id);
  jest.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1) as (
      error: null,
      stdout: string,
      stderr: string,
    ) => void;
    callback(
      null,
      'TRADEJS_DATA_BACKFILL {"loaded":95,"added":1,"missing":1}\n',
      '',
    );
    return {} as ReturnType<typeof execFile>;
  });
  await Promise.all([
    drainDataBackfillQueue('root'),
    drainDataBackfillQueue('root'),
  ]);
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(await listDataBackfillJobs('root')).toMatchObject([
    { id: a.id, status: 'partial', result: { missing: 1, added: 1 } },
  ]);
  await enqueueDataBackfill('root', request);
  expect(await listDataBackfillJobs('root')).toMatchObject([
    { id: a.id, status: 'queued' },
  ]);
});

it('reopens a completed current-day repair after the closed-data horizon advances', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(day + 3_600_000);
  try {
    const first = await enqueueDataBackfill('root', request);
    jest.mocked(execFile).mockImplementation((...args: unknown[]) => {
      (args.at(-1) as Function)(
        null,
        'TRADEJS_DATA_BACKFILL {"loaded":1,"added":1,"missing":0}\n',
        '',
      );
      return {} as ReturnType<typeof execFile>;
    });
    await drainDataBackfillQueue('root');
    expect(await enqueueDataBackfill('root', request)).toMatchObject({
      id: first.id,
      status: 'completed',
    });
    now.mockReturnValue(day + 3_660_000);
    expect(await enqueueDataBackfill('root', request)).toMatchObject({
      id: first.id,
      status: 'queued',
    });
  } finally {
    now.mockRestore();
  }
});
