import { cachedBars, type SignalEvent } from '../lib/signalResearch/cache';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveResearchRoots } from '../lib/researchRoots';
import {
  analyzeSignals,
  readSignalBars,
  type SignalSpec,
} from '../lib/signalResearch';
import { sha256Text } from '../lib/coreResearch/io';

export const main = async () => {
  const args = process.argv.slice(2);
  const get = (flag: string) =>
    args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const file = get('--spec');
  if (args[0] !== 'run' || !file)
    throw new Error(
      'research:signal run --spec <spec.json> [--out <report.json>]',
    );
  const { projectRoot } = resolveResearchRoots();
  const raw = await fs.readFile(path.resolve(projectRoot, file), 'utf8');
  const spec = JSON.parse(raw) as SignalSpec;
  const digest = sha256Text(raw);
  const out = path.resolve(
    projectRoot,
    get('--out') ?? 'data/research/signal/' + digest + '/report.json',
  );
  const input = path.resolve(projectRoot, spec.file);
  const cache = async () => {
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    const { getKlineCandlesRange } = await import(
      '@tradejs/infra/timescale/candles'
    );
    return cachedBars(
      spec,
      readSignalBars<SignalEvent>(input, spec.sha256),
      getKlineCandlesRange,
    );
  };
  const report = await analyzeSignals(
    spec,
    spec.cache ? await cache() : readSignalBars(input, spec.sha256),
  );
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(
    out,
    JSON.stringify({ ...report, specSha256: digest }) + '\n',
    { flag: 'wx' },
  );
  console.log(
    out,
    report.signals,
    'signals',
    report.horizons.find((h) => h.primary)?.all.status,
  );
};
