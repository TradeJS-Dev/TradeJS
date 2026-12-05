import { createHash, randomUUID } from 'node:crypto';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  stat,
  statfs,
  unlink,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import type { BybitMarketSnapshot } from '@tradejs/connectors';

export const DAY_MS = 86_400_000;
const SNAPSHOT_MAX_BYTES = 128 * 1024;
const ARCHIVE_MAX_BYTES = 256 * 1024 ** 2;
const DISK_RESERVE_BYTES = 1024 ** 3;
const FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.json\.gz$/;
const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const filename = (at: number) => `${utcDay(at)}.json.gz`;
const isErrno = (error: unknown, code: string) =>
  error !== null &&
  typeof error === 'object' &&
  'code' in error &&
  error.code === code;

export const bybitArchiveDir = (projectRoot: string) =>
  join(projectRoot, 'data', 'market-universe', 'bybit');

const snapshotFiles = async (dir: string) => {
  try {
    return (await readdir(dir))
      .filter((name) => FILE_PATTERN.test(name))
      .sort();
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw error;
  }
};

export const getBybitArchiveUsage = async (dir: string) => {
  let allocatedBytes = 0;
  let files = 0;
  const entries = await readdir(dir, { withFileTypes: true }).catch(
    (error: unknown) => {
      if (isErrno(error, 'ENOENT')) return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const metadata = await stat(join(dir, entry.name)).catch(
      (error: unknown) => {
        if (isErrno(error, 'ENOENT')) return null;
        throw error;
      },
    );
    if (!metadata) continue;
    allocatedBytes += metadata.blocks * 512;
    if (FILE_PATTERN.test(entry.name)) files++;
  }
  let existing = resolve(dir);
  let filesystem = await statfs(existing).catch((error: unknown) => {
    if (!isErrno(error, 'ENOENT')) throw error;
    return null;
  });
  while (!filesystem) {
    existing = dirname(existing);
    filesystem = await statfs(existing).catch((error: unknown) => {
      if (!isErrno(error, 'ENOENT')) throw error;
      return null;
    });
  }
  const { bavail, bsize } = filesystem;
  return {
    files,
    allocatedBytes,
    diskAvailableBytes: bavail * bsize,
    dailyLimitBytes: SNAPSHOT_MAX_BYTES,
    maxAnnualPayloadBytes: 366 * SNAPSHOT_MAX_BYTES,
    projectedAnnualAllocatedBytes: files
      ? Math.ceil((allocatedBytes / files) * 366)
      : null,
    archiveLimitBytes: ARCHIVE_MAX_BYTES,
    diskReserveBytes: DISK_RESERVE_BYTES,
  };
};

export async function collectBybitSnapshot(
  dir: string,
  fetchSnapshot: () => Promise<BybitMarketSnapshot>,
  now = Date.now,
) {
  await mkdir(dir, { recursive: true });
  const day = filename(now());
  if ((await snapshotFiles(dir)).includes(day))
    return { file: day, written: false };
  const snapshot = await fetchSnapshot();
  const file = filename(snapshot.observedAt);
  if ((await snapshotFiles(dir)).includes(file))
    return { file, written: false };
  for await (const { snapshot: previous } of readBybitSnapshots(
    dir,
    snapshot.observedAt,
    snapshot.observedAt + 1,
  )) {
    if (previous.observedAt >= snapshot.observedAt) continue;
    const present = new Set(snapshot.instruments.map(({ symbol }) => symbol));
    const missing = previous.instruments.filter(
      ({ symbol }) => !present.has(symbol),
    ).length;
    if (missing >= 10 && missing / previous.instruments.length >= 0.1) {
      throw new Error(
        `Bybit snapshot rejected: ${missing} previously observed contracts disappeared at once`,
      );
    }
  }
  const raw = JSON.stringify(snapshot);
  if (Buffer.byteLength(raw) > 4 * 1024 ** 2)
    throw new Error('Bybit daily snapshot exceeds the uncompressed limit');
  const bytes = gzipSync(raw);
  if (bytes.length > SNAPSHOT_MAX_BYTES)
    throw new Error('Bybit daily snapshot exceeds 128 KiB');

  const usage = await getBybitArchiveUsage(dir);
  // Reserve space for allocation overhead and concurrent attempts before publish.
  const reservation = 2 * SNAPSHOT_MAX_BYTES;
  if (
    usage.allocatedBytes + reservation > ARCHIVE_MAX_BYTES ||
    usage.diskAvailableBytes < DISK_RESERVE_BYTES + reservation
  ) {
    throw new Error('Bybit snapshot archive has reached its storage budget');
  }

  const temporary = join(dir, `.${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // A hard link publishes an already complete file without replacing a winner.
    await link(temporary, join(dir, file));
    return {
      file,
      written: true,
      contracts: snapshot.instruments.length,
      bytes: bytes.length,
    };
  } catch (error) {
    if (isErrno(error, 'EEXIST')) return { file, written: false };
    throw error;
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!isErrno(error, 'ENOENT')) throw error;
    });
  }
}

export async function* readBybitSnapshots(
  dir: string,
  start: number,
  end: number,
) {
  const files = await snapshotFiles(dir);
  const prior = files.findLastIndex((file) => file < filename(start));
  for (const file of files.slice(Math.max(0, prior))) {
    if (file > filename(end - 1)) break;
    const bytes = await readFile(join(dir, file));
    const snapshot: BybitMarketSnapshot = JSON.parse(
      gunzipSync(bytes, { maxOutputLength: 4 * 1024 ** 2 }).toString('utf8'),
    );
    if (
      snapshot.version !== 1 ||
      snapshot.source !== 'bybit:/v5/market/instruments-info' ||
      filename(snapshot.observedAt) !== file ||
      !snapshot.instruments?.length
    ) {
      throw new Error(`Invalid Bybit snapshot: ${file}`);
    }
    if (snapshot.observedAt >= end) break;
    yield {
      snapshot,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }
}
