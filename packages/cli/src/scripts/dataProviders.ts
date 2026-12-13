import { parseArgs } from 'node:util';
import { collectProvider, providerCoverage } from '@tradejs/node/dataProviders';
import { isDataParams } from '@tradejs/core/config';

export async function runDataCommand(
  operation: 'sync' | 'backfill' | 'coverage',
  args = process.argv.slice(2),
) {
  const option = { type: 'string' } as const;
  const { values } = parseArgs({
    args,
    options: {
      dataset: option,
      subjects: option,
      from: option,
      to: option,
      maxRequests: option,
      params: option,
    },
  });
  const { dataset, subjects, from, to, maxRequests } = values;
  if (!dataset || !subjects || !from || !to)
    throw Error(
      'Required: --dataset ID --subjects A,B --from UTC_MS --to UTC_MS',
    );
  const query = {
    projectRoot: process.env.PROJECT_CWD || process.cwd(),
    dataset,
    subjects: subjects.split(',').map((s) => s.trim()),
    from: Number(from),
    to: Number(to),
  };
  if (operation === 'coverage') {
    if (values.params || maxRequests)
      throw Error('Offline coverage accepts no collection options');
    console.log(JSON.stringify(await providerCoverage(query)));
    return;
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    const params: unknown = JSON.parse(values.params ?? '{}');
    if (!isDataParams(params)) throw Error('Invalid collection parameters');
    const stats = await collectProvider({
      ...query,
      params,
      operation,
      signal: controller.signal,
      maxRequests: Number(maxRequests),
    });
    const report = await providerCoverage({
      ...query,
      from: stats.from,
      snapshot: stats.snapshot,
    });
    console.log(JSON.stringify({ ...stats, coverage: report.subjects }));
  } catch {
    // External plugin errors can contain credentials and request URLs.
    throw Error(
      controller.signal.aborted
        ? 'Provider import cancelled'
        : 'Provider import failed. Check dataset, parameters, archive, credentials and --maxRequests.',
    );
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}
