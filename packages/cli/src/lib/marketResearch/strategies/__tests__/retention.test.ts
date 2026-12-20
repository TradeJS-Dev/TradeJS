/** @jest-environment node */
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { readMarketCandleBatches } from '@tradejs/infra/timescale/candles';
import { sha256File, sha256Json } from '../../../coreResearch/io';
import { activeExperiments } from '../runtime';
import { read, save, studyPaths, type Plan } from '../artifacts';
import { control, strategyValidation } from '../strategyValidation';
import { runStrategyMarket } from '../orchestrator';
import { DAY, M15 } from '../../features';
import { queryMarketFiles } from '../../chdb';
import { prepareStrategyDataset } from '../strategyDataset';
import { planStudy } from '../plan';

jest.mock('@tradejs/infra/timescale/candles', () => ({
  readMarketCandleBatches: jest.fn(),
}));
jest.mock('../../chdb', () => ({ queryMarketFiles: jest.fn() }));

const name = 'test-market';
let project: string;
const original = process.env;
beforeEach(() => {
  project = realpathSync(
    mkdtempSync(join(tmpdir(), 'tradejs-market-retention-')),
  );
  process.env = {
    ...original,
    PROJECT_CWD: project,
    TRADEJS_FRAMEWORK_REPOSITORY_ROOT: project,
  };
  jest.spyOn(process, 'cwd').mockReturnValue(project);
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = original;
  rmSync(project, { recursive: true, force: true });
});

async function study(
  options: {
    imported?: boolean;
    candidate?: 'hold' | 'admit';
    intake?: boolean;
  } = {},
) {
  const dir = join(project, 'data/research', name);
  const root = join(project, 'data/market-history/bybit/m15');
  const dependencies = join(project, 'output', name, 'runtime');
  const tape = join(dir, 'tape');
  const put = (path: string, data: unknown) => {
    mkdirSync(join(path, '..'), { recursive: true });
    save(path, data);
    return path;
  };
  const split = { start: DAY, cutoff: 4 * DAY, end: 6 * DAY };
  const contract = { symbol: 'BTCUSDT', listedAt: 1 };
  const market = {
    source: 'bybit:/v5/market/instruments-info',
    status: 'Trading',
    settleCoin: 'USDT',
    contractType: 'LinearPerpetual',
    category: 'linear',
    instruments: [contract],
  };
  put(join(dir, 'bybit.json'), market);
  const binding = {
    accountId: 'A',
    deploymentId: 'D',
    deploymentCompositionId: 'C',
  };
  const s = {
    ...binding,
    strategyName: 'Example',
    strategyRevision: 'R',
    strategyPackage: '@tradejs/strategy-example',
    strategyPackageVersion: '1',
    runtimePackageVersion: '2',
    strategyConfig: { MAX_LOSS_VALUE: 10 },
    enabled: true,
    controlState: 'active',
  };
  const packages = { '@tradejs/strategy-example': '1', '@tradejs/node': '2' };
  const runtime = {
    resource: 'local',
    userName: 'test',
    deployments: [
      {
        ...binding,
        strategies: [s],
        verification: {
          fresh: true,
          report: {
            ...binding,
            userName: 'test',
            ok: true,
            verification: { ok: true, strategies: [s] },
            runtimePackageManifest: { manifest: { packages } },
          },
        },
      },
    ],
  };
  const runtimeHash = await sha256File(put(join(dir, 'runtime.json'), runtime));
  const workerHash = await sha256File(
    put(join(dependencies, 'market-worker.cjs'), {}),
  );
  put(join(dependencies, 'node_modules/@tradejs/node/package.json'), {});
  const part = put(join(root, 'fixture'), {});
  const digest = await sha256File(part);
  const parquet = put(join(root, 'parts', digest + '.parquet'), {});
  const snapshot = {
    schema: 'tradejs-market-m15/v1',
    start: split.start,
    end: split.end,
    instruments: [contract],
    parts: [
      {
        start: split.start,
        end: split.end,
        sha256: digest,
        coverage: [{ ...contract, rows: 1, usable: 1, first: DAY, last: DAY }],
      },
    ],
  };
  const id = await sha256File(put(join(root, 'descriptor'), snapshot));
  put(join(root, 'snapshots', id + '.json'), snapshot);
  const candle = put(join(tape, 'candles/15/BTCUSDT.bin'), {});
  const unused = put(join(tape, 'candles/15/OLDUSDT.bin'), {});
  const pages = put(join(tape, 'tradejs-backtest-history-123abc/pages'), {});
  const unrelated = put(join(tape, 'user/pages'), {});
  const digests: Record<string, string> = { '15/BTCUSDT': digest };
  for (const file of [
    'candles/15/index.json',
    'candles/60/index.json',
    'breadth.bin',
  ])
    digests[file] = await sha256File(put(join(tape, file), {}));
  const warmup = put(join(tape, 'warmup.f64.gz'), {});
  const cache = put(join(tape, 'cache.json'), {
    study: name,
    snapshot: id,
    warmupSha256: digest,
    unused: { OLDUSDT: digest },
  });
  const datasetHash = await sha256File(
    put(join(tape, 'dataset.json'), {
      id,
      rows: [contract],
      skipped: { OLDUSDT: 'missing end' },
      marketHash: sha256Json(market),
      window: { symbols: ['BTCUSDT'] },
      digests,
    }),
  );
  const plan: Plan = {
    schema: 'tradejs-market-strategies/v1',
    risk: 10,
    datasetHash,
    ...(!options.imported ? { cacheHash: await sha256File(cache) } : {}),
    ...(options.intake
      ? {
          missedHook: 'Example:TEST',
          missedFrom: [{ name: 'other', hash: 'test' }],
        }
      : {}),
    runtimeHash,
    workerHash,
    ledgerHash: 'test',
    connector: 'bybit',
    split,
    batchSize: 32,
    experiments: activeExperiments(runtime, 10),
    funding: 'disabled',
    policy: {},
  };
  put(join(dir, 'plan.json'), plan);
  const { folder, key } = studyPaths(dir, plan, 0, control);
  const variant =
    options.candidate === 'hold'
      ? { kind: 'hold' as const, bars: 4 }
      : options.candidate === 'admit'
        ? { kind: 'admit' as const, where: [] }
        : control;
  const selection = { key, variant, gridHash: sha256Json([]) };
  const result = {
    key,
    selection,
    report: strategyValidation([], options.candidate ? [] : undefined, split),
  };
  const resultPath = put(join(folder, 'result.json'), result);
  put(join(folder, 'selection.json'), selection);
  put(join(folder, 'estimates.json'), []);
  const png = put(join(folder, 'comparison.png'), {});
  put(join(folder, 'comparison.summary.json'), {
    inputSha256: sha256Json({}),
    artifacts: { 'comparison.svg': digest, 'comparison.png': digest },
  });
  for (const file of [
    'comparison.svg',
    'signals.json',
    'report.md',
    'chart.json',
  ])
    put(join(folder, file), {});
  const batch = (phase: string, key: string) => {
    const root = join(folder, phase);
    put(join(root, 'manifest.json'), { key });
    put(join(root, 'complete.json'), {
      key,
      receipts: [{ key, dev: digest, sealed: digest, symbols: ['BTCUSDT'] }],
    });
    put(join(root, '0.sealed.gz'), {});
    return put(join(root, '0.dev.gz'), {});
  };
  const reusable = batch('control', key);
  if (options.candidate) batch('candidate', sha256Json([plan, 0, variant]));
  const run = () => runStrategyMarket(root, { name, dependencies, risk: 10 });
  return {
    run,
    dir,
    root,
    dependencies,
    plan,
    folder,
    batch,
    cache,
    candle,
    unused,
    pages,
    unrelated,
    parquet,
    png,
    warmup,
    reusable,
    resultPath,
    result,
  };
}

it('binds the exact non-Parquet prefixes to the study before writing its plan', async () => {
  const { dir, root, parquet, dependencies } = await study();
  const tape = join(dir, 'tape');
  rmSync(tape, { recursive: true });
  rmSync(join(dir, 'plan.json'));
  const symbols = ['BTCUSDT', 'ETHUSDT'];
  const start = 2 * DAY,
    end = start + DAY;
  const instruments = symbols.map((symbol) => ({ symbol, listedAt: 1 }));
  const part = {
    start,
    end,
    sha256: await sha256File(parquet),
    coverage: symbols.map((symbol) => ({
      symbol,
      rows: 96,
      usable: 96,
      first: start,
      last: end - M15,
    })),
  };
  const snapshot = {
    schema: 'tradejs-market-m15/v1',
    start,
    end,
    instruments,
    parts: [part],
  };
  save(join(root, 'snapshot'), snapshot);
  const id = await sha256File(join(root, 'snapshot'));
  save(join(root, 'snapshots', id + '.json'), snapshot);
  const bybit = join(dir, 'bybit.json');
  save(bybit, { ...read<BybitMarketSnapshot>(bybit), instruments });
  jest
    .mocked(readMarketCandleBatches)
    .mockImplementationOnce(async function* () {
      for (const [i, symbol] of symbols.entries())
        yield Array.from({ length: 96 }, (_, k) => ({
          symbol,
          timestamp: start + (k - 96) * M15,
          open: 2 + i,
          high: 4,
          low: 1,
          close: 2,
          volume: null,
          turnover: null,
        }));
    });
  jest.mocked(queryMarketFiles).mockImplementationOnce((cwd) => {
    const data = Buffer.alloc(64 * 96 * 2);
    for (let i = 0; i < 192; i++)
      data.writeDoubleLE(start + (i % 96) * M15, i * 64);
    writeFileSync(join(cwd, 'bars.bin'), data);
    return [];
  });
  await prepareStrategyDataset(root, dir, read(bybit), id, 96);
  const cache = join(tape, 'cache.json');
  const warmup = join(tape, 'warmup.f64.gz');
  expect(read(cache)).toMatchObject({
    study: name,
    snapshot: id,
    warmupSymbols: symbols,
    warmupSha256: await sha256File(warmup),
  });
  expect(gunzipSync(readFileSync(warmup))).toEqual(
    Buffer.concat(
      symbols.map((symbol) =>
        readFileSync(join(tape, 'candles/15', symbol + '.bin')).subarray(
          0,
          96 * 80,
        ),
      ),
    ),
  );
  mkdirSync(join(project, 'data/research/core'));
  writeFileSync(join(project, 'data/research/core/trials.jsonl'), '');
  const plan = await planStudy(
    dir,
    join(dependencies, 'market-worker.cjs'),
    10,
  );
  expect(plan.cacheHash).toBe(await sha256File(cache));
});

it('reclaims only the completed replay cache and can reopen the verified report', async () => {
  const x = await study();
  const first = await x.run();
  expect(first.retention).toMatchObject({ status: 'completed', files: 3 });
  for (const p of [x.candle, x.unused, x.pages])
    expect(existsSync(p)).toBe(false);
  for (const p of [
    x.unrelated,
    x.parquet,
    x.warmup,
    x.reusable,
    x.png,
    x.resultPath,
  ])
    expect(existsSync(p)).toBe(true);
  const status = read<{ receiptPath: string }>(
    join(x.dir, 'retention-status.json'),
  );
  expect(read(status.receiptPath)).toMatchObject({ status: 'completed' });
  expect((await x.run()).retention).toEqual(first.retention);
});

it.each(['candle', 'png', 'parquet', 'warmup', 'cache', 'reusable'] as const)(
  'leaves all inputs on a damaged %s and retries after repair',
  async (field) => {
    const x = await study();
    const original = readFileSync(x[field]);
    writeFileSync(x[field], 'damage');
    expect((await x.run()).retention).toMatchObject({ status: 'pending' });
    expect(existsSync(x.candle) && existsSync(x.pages)).toBe(true);
    writeFileSync(x[field], original);
    expect((await x.run()).retention).toMatchObject({
      status: 'completed',
      files: 3,
    });
  },
);
it('does not follow a symlink to a different cache', async () => {
  const x = await study();
  rmSync(x.candle);
  symlinkSync(x.unrelated, x.candle);
  expect((await x.run()).retention).toMatchObject({ status: 'pending' });
  expect(existsSync(x.unrelated)).toBe(true);
});
it('leaves an imported tape without a bound cache hash untouched', async () => {
  const x = await study({ imported: true });
  expect((await x.run()).retention).toMatchObject({
    status: 'completed',
    files: 0,
  });
  expect(existsSync(x.unused)).toBe(true);
});
it('protects linked inputs and preserves the controls needed by later studies', async () => {
  const x = await study({ candidate: 'hold' });
  linkSync(x.candle, join(x.dir, 'shared'));
  const probe = x.batch('probe', sha256Json([x.plan, 0, { kind: 'probe' }]));
  expect((await x.run()).retention).toMatchObject({
    status: 'completed',
    files: 6,
  });
  expect(existsSync(probe)).toBe(false);
  expect(existsSync(join(x.folder, 'candidate/0.sealed.gz'))).toBe(false);
  expect(existsSync(x.reusable) && existsSync(x.candle)).toBe(true);
});
it('preserves admitted entries for risk replay', async () => {
  const x = await study({ candidate: 'admit' });
  expect((await x.run()).retention).toMatchObject({
    status: 'completed',
    files: 3,
  });
  expect(existsSync(join(x.folder, 'candidate/0.sealed.gz'))).toBe(true);
});
it('never runs retention on an intake preview', async () => {
  const x = await study({ intake: true });
  rmSync(join(x.folder, 'control/complete.json'));
  await runStrategyMarket(x.root, {
    name,
    dependencies: x.dependencies,
    risk: 10,
    intake: true,
    missedHook: 'Example:TEST',
    missedFrom: ['other'],
  });
  expect(existsSync(join(x.dir, 'retention-status.json'))).toBe(false);
  expect(existsSync(x.candle)).toBe(true);
});
it('leaves a failed study resumable', async () => {
  const x = await study();
  save(x.resultPath, { ...x.result, key: 'wrong' });
  await expect(x.run()).rejects.toThrow('Incomplete strategy studies');
  expect(existsSync(join(x.dir, 'retention-status.json'))).toBe(false);
  expect(existsSync(x.candle)).toBe(true);
});
