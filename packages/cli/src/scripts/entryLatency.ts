import { parseArgs } from 'node:util';
import { readEntryLatencyReport } from '@tradejs/node/diagnostics';
import { entryLifecycleRetentionMs } from '@tradejs/infra/redis';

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
  const { report, capacityEvictedThrough } = await readEntryLatencyReport({
    userName,
    deploymentId,
    strategy,
    accountId: values.account || undefined,
    startTime,
    endTime,
  });
  const { rows, ...summary } = report;
  console.log(
    JSON.stringify(
      {
        ...summary,
        userName,
        accountId: values.account ?? null,
        coverage: { ...summary.coverage, capacityEvictedThrough },
        ...(values.rows ? { rows } : {}),
      },
      null,
      2,
    ),
  );
}
