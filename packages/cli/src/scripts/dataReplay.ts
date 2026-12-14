import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { replayProviderExecution } from '@tradejs/node/dataProviders';

export async function main(args = process.argv.slice(2)) {
  const {
    values: { dataset, spec },
  } = parseArgs({
    args,
    options: { dataset: { type: 'string' }, spec: { type: 'string' } },
  });
  if (!dataset || !spec) throw Error('Required: --dataset ID --spec JSON_FILE');
  const request: unknown = JSON.parse(await readFile(spec, 'utf8'));
  const result = await replayProviderExecution(
    process.env.PROJECT_CWD || process.cwd(),
    dataset,
    request,
  );
  console.log(JSON.stringify(result));
}
