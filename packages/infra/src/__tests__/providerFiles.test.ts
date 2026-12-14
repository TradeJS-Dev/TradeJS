/** @jest-environment node */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { providerFiles, stageProviderFiles } from '../dataProviders';

it('keeps content private until commit and verifies immutable objects in the project scope', async () => {
  const root = await mkdtemp(join(tmpdir(), 'provider-files-')),
    scope = 'a'.repeat(64),
    signal = new AbortController().signal;
  try {
    const open = providerFiles(root, scope).open;
    const stage = await stageProviderFiles(root, scope, 16, signal);
    async function* bytes() {
      yield Buffer.from('file');
    }
    const { sha256 } = await stage.archive.put(bytes());
    expect(() => open('../elsewhere')).toThrow('digest');
    await expect(buffer(open(sha256))).rejects.toThrow();
    expect(await buffer(stage.archive.open(sha256))).toEqual(
      Buffer.from('file'),
    );
    await stage.commit();
    await stage.cleanup();
    expect(await buffer(open(sha256))).toEqual(Buffer.from('file'));
    await expect(
      buffer(providerFiles(root, 'b'.repeat(64)).open(sha256)),
    ).rejects.toThrow();
    const repeat = await stageProviderFiles(root, scope, 6, signal);
    await repeat.archive.put(bytes());
    await repeat.commit();
    await expect(repeat.archive.put(bytes())).rejects.toThrow('budget');
    await repeat.cleanup();
    await writeFile(
      join(root, 'data', 'providers', scope, 'objects', sha256),
      'corrupt',
    );
    await expect(buffer(open(sha256))).rejects.toThrow('checksum');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
