import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { mcpStorage } from '@tradejs/infra/redis';
import {
  listDataCoverageDatasets,
  resolveDataBackfill,
} from '@tradejs/infra/timescale/dataCoverage';
import type {
  DataBackfillJob,
  DataBackfillRequest,
  DataBackfillResult,
} from '@tradejs/types';
import {
  getDataCoverageEntry,
  invalidateDataCoverage,
} from './dataCoverageCache';

type Entry = DataBackfillJob & { startedAt?: number };
const ttl = 30 * 24 * 60 * 60;
const timeout = 5 * 60_000;
const key = (user: string) => `data-backfill:${user}`;
const AUTO_BATCH_SIZE = 4;
const AUTO_INTERVAL_SECONDS = 5 * 60;
const AUTO_RETRY_MS = 60 * 60_000;

async function changeQueue<T>(
  user: string,
  update: (jobs: Entry[]) => { jobs?: Entry[]; value: T },
) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const previous = await mcpStorage.get<Entry[]>(key(user));
    const { jobs, value } = update(previous ?? []);
    if (!jobs) return value;
    const saved = previous
      ? await mcpStorage.compare(key(user), previous, jobs, ttl)
      : await mcpStorage.put(key(user), jobs, ttl, true);
    if (saved) return value;
  }
  throw new Error('The queue is busy. Try again.');
}

export const listDataBackfillJobs = async (user: string) =>
  ((await mcpStorage.get<Entry[]>(key(user))) ?? []).toReversed();

export async function updateCoverageGaps(
  user: string,
  period: { from: number; to: number },
) {
  // Share one small batch across tabs. Only repair gaps confirmed by a fresh scan.
  if (
    !(await mcpStorage.rateLimit(
      `data-coverage-update:${user}`,
      1,
      AUTO_INTERVAL_SECONDS,
    ))
  )
    return;
  const jobs = await listDataBackfillJobs(user);
  if (jobs.some(({ status }) => status === 'queued' || status === 'running'))
    return drainDataBackfillQueue(user);

  const now = Date.now();
  const recent = new Set(
    jobs
      .filter((job) => now - job.createdAt < AUTO_RETRY_MS)
      .map((job) => job.id),
  );
  // Continue with the next dataset so a large gap cannot starve the others.
  const datasets = listDataCoverageDatasets();
  const start = datasets.findIndex(({ id }) => id === jobs[0]?.dataset) + 1;
  const ordered = [...datasets.slice(start), ...datasets.slice(0, start)];
  let queued = 0;
  for (const { id: dataset } of ordered) {
    const entry = getDataCoverageEntry(dataset, period);
    if (!entry?.snapshot || entry.expiresAt <= now) continue;
    for (const { day, missing } of entry.snapshot.coverage.days.toReversed()) {
      if (!missing) continue;
      for (const row of entry.snapshot.readDay(day)) {
        if (!row.missing) continue;
        const request = { dataset, series: row.key, day };
        if (!resolveDataBackfill(request) || recent.has(jobId(request)))
          continue;
        const job = await enqueueDataBackfill(user, request);
        if (job.status !== 'queued') continue;
        queued += 1;
        if (queued === AUTO_BATCH_SIZE) return drainDataBackfillQueue(user);
      }
    }
  }
  if (queued) await drainDataBackfillQueue(user);
}

const jobId = (request: DataBackfillRequest) =>
  createHash('sha256').update(JSON.stringify(request)).digest('hex');

export async function enqueueDataBackfill(
  user: string,
  request: DataBackfillRequest,
  { retry = true }: { retry?: boolean } = {},
) {
  const id = jobId(request);
  return changeQueue(user, (jobs) => {
    const previous = jobs.find((job) => job.id === id);
    const currentDayAdvanced =
      previous?.status === 'completed' &&
      request.day + 86_400_000 > previous.createdAt &&
      Math.floor(Date.now() / 60_000) > Math.floor(previous.createdAt / 60_000);
    if (
      previous &&
      !currentDayAdvanced &&
      (!retry || ['queued', 'running', 'completed'].includes(previous.status))
    )
      return { value: previous };
    const pending = jobs.filter(
      (job) => job.status === 'queued' || job.status === 'running',
    );
    if (pending.length >= 40)
      throw new Error('The queue has 40 pending jobs. Wait for one to finish.');
    const history = jobs
      .filter((job) => job.id !== id && !pending.includes(job))
      .slice(-59);
    const job: Entry = {
      ...request,
      id,
      status: 'queued',
      createdAt: Date.now(),
    };
    return { jobs: [...history, ...pending, job], value: job };
  });
}

async function runBackfill(
  user: string,
  job: Entry,
): Promise<DataBackfillResult> {
  const project = process.env.PROJECT_CWD?.trim() || process.cwd();
  const checkout = path.resolve(
    process.cwd(),
    '../../packages/cli/dist/cli.js',
  );
  const installed = path.join(
    project,
    'node_modules',
    '@tradejs',
    'cli',
    'dist',
    'cli.js',
  );
  const entry =
    process.env.TRADEJS_CLI_ENTRYPOINT ||
    (existsSync(checkout) ? checkout : installed);
  if (!existsSync(entry))
    throw new Error('Build or install the TradeJS CLI to run backfills.');
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      process.execPath,
      [
        entry,
        'coverage:backfill',
        user,
        job.dataset,
        job.series,
        String(job.day),
      ],
      { cwd: project, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (error, output) => {
        if (error)
          reject(
            new Error(
              'The backfill failed. Check provider access and the installed TradeJS CLI before retrying.',
            ),
          );
        else resolve(output);
      },
    );
  });
  const marker = 'TRADEJS_DATA_BACKFILL ';
  const result = stdout.split('\n').findLast((line) => line.startsWith(marker));
  if (!result)
    throw new Error('The TradeJS CLI did not return a backfill result.');
  return JSON.parse(result.slice(marker.length)) as DataBackfillResult;
}

export async function drainDataBackfillQueue(user: string) {
  for (;;) {
    const current = await changeQueue<Entry | undefined>(user, (jobs) => {
      const now = Date.now();
      if (
        jobs.some(
          (job) =>
            job.status === 'running' &&
            now - (job.startedAt ?? 0) < timeout + 30_000,
        )
      )
        return { value: undefined };
      const next = jobs.find((job) => job.status === 'queued');
      const interrupted = jobs.some((job) => job.status === 'running');
      if (!next && !interrupted) return { value: undefined };
      const active: Entry | undefined = next && {
        ...next,
        status: 'running',
        startedAt: now,
      };
      return {
        value: active,
        jobs: jobs.map((job) =>
          job === next && active
            ? active
            : job.status === 'running'
              ? {
                  ...job,
                  status: 'failed',
                  error:
                    'The worker stopped before reporting a result. Retry this job.',
                }
              : job,
        ),
      };
    });
    if (!current) return;
    let finished: Entry;
    try {
      const result = await runBackfill(user, current);
      finished = {
        ...current,
        result,
        status: result.missing ? 'partial' : 'completed',
      };
      invalidateDataCoverage(current.dataset, current.day);
    } catch (error) {
      finished = {
        ...current,
        status: 'failed',
        error: error instanceof Error ? error.message : 'Backfill failed.',
      };
    }
    await changeQueue(user, (jobs) => ({
      jobs: jobs.map((job) =>
        job.id === current.id &&
        job.status === 'running' &&
        job.startedAt === current.startedAt
          ? finished
          : job,
      ),
      value: undefined,
    }));
  }
}
