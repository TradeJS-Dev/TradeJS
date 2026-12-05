import { parseArgs } from 'node:util';
import {
  buildEntryLifecycleReport,
  readEntryLifecycles,
  type EntryLifecycle,
} from '@tradejs/node/diagnostics';
import {
  entryLifecycleMaxRecordBytes,
  entryLifecycleMaxRecords,
  entryLifecycleRetentionMs,
  entryLifecycleStorage,
} from '@tradejs/infra/redis';

const usage =
  'tradejs entry-latency --strategy <name> --deployment <id> [--user root] [--account <id>] [--hours 24] [--rows]';

export async function main() {
  const { values } = parseArgs({
    options: {
      strategy: { type: 'string' },
      deployment: { type: 'string' },
      user: { type: 'string', default: 'root' },
      account: { type: 'string' },
      hours: { type: 'string', default: '24' },
      rows: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const strategy = values.strategy?.trim();
  const deploymentId = values.deployment?.trim();
  const userName = values.user.trim();
  const hours = Number(values.hours);
  if (
    !strategy ||
    !deploymentId ||
    !userName ||
    !Number.isInteger(hours) ||
    hours <= 0 ||
    hours * 3_600_000 > entryLifecycleRetentionMs
  ) {
    throw new Error(usage);
  }
  const endTime = Date.now();
  const startTime = endTime - hours * 3_600_000;
  const entries: EntryLifecycle[] = [];
  for await (const entry of readEntryLifecycles(
    { userName, deploymentId },
    startTime,
    endTime,
  )) {
    if (
      entry.strategy === strategy &&
      (!values.account || entry.accountId === values.account)
    )
      entries.push(entry);
  }
  const capacityEvictedThrough = await entryLifecycleStorage.evictedThrough();
  const { counts, latencyMs, rows } = buildEntryLifecycleReport(entries);
  console.log(
    JSON.stringify(
      {
        schema: 'tradejs-entry-latency/v1',
        userName,
        deploymentId,
        strategy,
        accountId: values.account ?? null,
        admissionWindow: { startTime, endTime },
        coverage: {
          scope: 'retained_admissions_only',
          capacityEvictedThrough,
          windowMayHaveCapacityEvictions:
            capacityEvictedThrough !== null &&
            capacityEvictedThrough >= startTime,
        },
        storageLimits: {
          retentionMs: entryLifecycleRetentionMs,
          maxRecords: entryLifecycleMaxRecords,
          maxRecordBytes: entryLifecycleMaxRecordBytes,
        },
        counts,
        latencyMs,
        ...(values.rows ? { rows } : {}),
      },
      null,
      2,
    ),
  );
}
