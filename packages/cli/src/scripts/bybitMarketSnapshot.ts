import { parseArgs } from 'node:util';
import { fetchBybitMarketSnapshot } from '@tradejs/connectors';
import {
  bybitArchiveDir,
  collectBybitSnapshot,
  getBybitArchiveUsage,
} from '../lib/marketData/bybitSnapshotArchive';

export async function main() {
  const { values } = parseArgs({
    options: { usage: { type: 'boolean' }, help: { type: 'boolean' } },
  });
  if (values.help) {
    console.log('tradejs bybit:market-snapshot [--usage]');
    return;
  }
  const dir = bybitArchiveDir(process.env.PROJECT_CWD || process.cwd());
  const output = values.usage
    ? await getBybitArchiveUsage(dir)
    : await collectBybitSnapshot(dir, fetchBybitMarketSnapshot);
  console.log(JSON.stringify({ dir, ...output }));
}
