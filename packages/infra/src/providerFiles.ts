import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdir, mkdtemp, rm, statfs, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ProviderFiles } from '@tradejs/types';

function digest(value: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value))
    throw Error('Invalid provider digest');
  return value;
}
const directory = (root: string, scope: string) =>
  join(root, 'data', 'providers', digest(scope), 'objects');

async function* checked(path: string, hash: string) {
  const checksum = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    checksum.update(chunk);
    yield chunk as Uint8Array;
  }
  if (checksum.digest('hex') !== hash)
    throw Error('Provider object checksum mismatch');
}

export function providerFiles(root: string, scope: string): ProviderFiles {
  const path = directory(root, scope);
  return { open: (hash) => checked(join(path, digest(hash)), hash) };
}

/** Only sealed database manifests make objects discoverable. Staging is per
 * import and linking never overwrites a previous snapshot's content. */
export async function stageProviderFiles(
  root: string,
  scope: string,
  maxBytes: number,
  signal: AbortSignal,
) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw Error('Expected explicit provider file budget');
  const path = directory(root, scope);
  await mkdir(path, { mode: 0o700, recursive: true });
  const stats = await statfs(path);
  const freeBytes = stats.bavail * stats.bsize;
  if (freeBytes < maxBytes) throw Error('Insufficient provider storage');
  const stage = await mkdtemp(join(path, '.import-'));
  const objects = new Map<string, string>();
  let total = 0,
    number = 0;
  const archive = {
    freeBytes,
    open: (hash: string) =>
      checked(objects.get(digest(hash)) ?? join(path, hash), hash),
    async put(source: AsyncIterable<Uint8Array>) {
      signal.throwIfAborted();
      const out = join(stage, String(++number));
      const checksum = createHash('sha256');
      let bytes = 0;
      async function* bounded() {
        for await (const part of source) {
          signal.throwIfAborted();
          bytes += part.byteLength;
          total += part.byteLength;
          if (total > maxBytes) throw Error('Provider storage budget exceeded');
          checksum.update(part);
          yield part;
        }
      }
      await pipeline(
        bounded(),
        createWriteStream(out, { mode: 0o600, flags: 'wx', flush: true }),
        { signal },
      );
      const sha256 = checksum.digest('hex');
      if (objects.has(sha256)) await unlink(out);
      else objects.set(sha256, out);
      return { sha256, bytes };
    },
  };
  return {
    archive,
    cleanup: () => rm(stage, { recursive: true, force: true }),
    async commit() {
      for (const [hash, file] of objects) {
        signal.throwIfAborted();
        const target = join(path, hash);
        try {
          await link(file, target);
        } catch (error) {
          if (
            !(
              typeof error === 'object' &&
              error !== null &&
              'code' in error &&
              error.code === 'EEXIST'
            )
          )
            throw error;
          for await (const _part of checked(target, hash))
            signal.throwIfAborted();
        }
      }
      return total;
    },
  };
}
