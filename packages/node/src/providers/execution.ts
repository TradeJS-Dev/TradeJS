import {
  pinProviderSnapshot,
  providerFiles,
  readProviderArchive,
} from '@tradejs/infra/dataProviders';
import type { DataSnapshot, ExecutionArchive } from '@tradejs/types';
import { loadDataProviders, providerScope } from './catalog';

/** Offline only. An explicit project snapshot binds every stream of the report. */
export async function replayProviderExecution(
  projectRoot: string,
  dataset: string,
  spec: unknown,
) {
  if (!spec || typeof spec !== 'object' || !('snapshot' in spec))
    throw Error('Missing execution snapshot');
  const requested = spec.snapshot as DataSnapshot;
  if (
    !requested ||
    !Number.isSafeInteger(requested.sequence) ||
    requested.sequence < 1 ||
    typeof requested.hash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(requested.hash)
  )
    throw Error('Invalid execution snapshot');
  const catalog = await loadDataProviders(projectRoot);
  const entry = catalog.get(dataset);
  if (!entry || entry.dataset.kind !== 'execution' || !entry.dataset.replay)
    throw Error('Expected an execution replay dataset');
  const scope = await providerScope(projectRoot);
  const snapshot = await pinProviderSnapshot(scope, requested);
  const archive: ExecutionArchive = {
    snapshot,
    ...providerFiles(projectRoot, scope),
    async partitions(id, subject, from, to) {
      const source = catalog.get(id);
      if (
        !source ||
        source.packageName !== entry.packageName ||
        source.dataset.kind !== 'execution' ||
        !Number.isSafeInteger(from) ||
        !Number.isSafeInteger(to) ||
        from < 0 ||
        to <= from
      )
        throw Error('Invalid execution range');
      const ds = source.dataset;
      const { rows } = await readProviderArchive({
        scope,
        dataset: id,
        schemaVersion: ds.schemaVersion,
        subject,
        from,
        to,
        snapshot,
      });
      return ds.project({ asOf: to, subject, rows }, {});
    },
  };
  return entry.dataset.replay(archive, spec);
}
