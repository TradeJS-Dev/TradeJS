import {
  declined,
  missedBreakdown,
  missedGrid,
  pairedEntries,
  selectMissed,
} from '../missedSearch';
import { controlSource } from '../controlSource';
/** @jest-environment node */
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { PortfolioEntryBatch } from '@tradejs/types';
import { M15, DAY } from '../../features';
import { hourly } from '../strategyDataset';
import { permits, features, type Observation } from '../features';
import {
  splitCalendar,
  development,
  strategyRuleSearch,
  estimate,
} from '../strategyRuleSearch';
import { strategyExitSearch } from '../strategyExitSearch';
import {
  collectObservations,
  selectVariant,
  chooseEstimates,
  strategyValidation,
} from '../strategyValidation';
import { activeExperiments, type RuntimeSnapshot } from '../runtime';
import { sha256File } from '../../../coreResearch/io';
import { signalDiagnostics } from '../signalDiagnostics';
import {
  freeze,
  readPart,
  writePart,
  studyPaths,
  type Plan,
} from '../artifacts';
import { replayBatches } from '../replay';
const split = splitCalendar(0, 200 * DAY);
const candle = (symbol: string, k: number) => ({
  timestamp: 100 * DAY - M15 * (1 + k),
  open: 102,
  close: k === 0 && symbol === 'ALTUSDT' ? 106 : 100,
  low: 100,
  high: 110,
  volume: k ? 1 : 10,
  turnover: k ? 20 : 400,
});
const batch: PortfolioEntryBatch = {
  closedAt: 100 * DAY,
  candidates: [],
  market: { candle },
};
const f = features(batch, 'ALTUSDT', 'LONG', 40);
const row = (k: number, net: number): Observation => {
  const time = k * DAY;
  return {
    time,
    side: 'LONG',
    strategy: 'A',
    symbol: 'ALTUSDT',
    approved: true,
    reason: null,
    quality: 4,
    selected: true,
    stop: 95,
    features: { ...f, move15: net > 0 ? 10 : -200 },
    fill: {
      entry: time,
      exit: time + 6 * M15,
      known: time + 7 * M15,
      net,
      qty: 1,
      price: 100,
      fee: 0.1,
      slippage: 0,
      requested: 10,
      planned: 9,
      delayed: false,
      forced: false,
    },
  };
};
it('uses only aligned closed bars and missing features never match an exclusion', () => {
  expect(f.impulse98969).toBe(1);
  expect(f.turnover).toBeCloseTo(400 / 39);
  expect(features(batch, 'ALTUSDT', 'SHORT', 40).breadth).toBe(60);
  expect(features(batch, 'ALTUSDT', 'LONG', 35).impulse98969).toBe(0);
  expect(
    permits(
      { kind: 'exclude', where: [{ field: 'breadth', op: '>=', value: 40 }] },
      { ...f, breadth: null },
    ),
  ).toBe(true);
  expect(
    permits(
      { kind: 'exclude', where: [{ field: 'breadth', op: '>=', value: 40 }] },
      f,
    ),
  ).toBe(false);
  expect(() =>
    features({ ...batch, closedAt: 1 }, 'ALTUSDT', 'LONG', 40),
  ).toThrow('future');
});
it('aggregates only complete UTC hours from a newly listed contract', () => {
  const data = Buffer.alloc(7 * 80);
  for (let i = 0; i < 7; i++)
    for (let j = 0; j < 6; j++) data.writeDoubleLE(i, i * 80 + 8 * j);
  const h = hourly(data, M15);
  expect(h.first).toBe(4 * M15);
  expect(h.n).toBe(1);
  expect([0, 1, 2, 3, 4, 5].map((i) => h.result.readDoubleLE(i * 8))).toEqual([
    3, 6, 3, 6, 18, 18,
  ]);
});
it('seals all rows at the boundary, purges immature labels and demands distinct timestamps', () => {
  const a = row(1, -10);
  a.fill!.known = split.cutoff;
  expect(development(a, split)).toBe(false);
  expect(() => estimate([a], split, { kind: 'control' }, () => 1)).toThrow(
    'mature',
  );
  const many = estimate(
    Array(100).fill(row(1, -10)),
    split,
    { kind: 'control' },
    () => 1,
  );
  expect(many.moments).toBe(1);
  expect(many.eligible).toBe(false);
  const train = Array.from({ length: 120 }, (_, i) => row(i, i % 4 ? 1 : -5));
  const a1 = chooseEstimates(strategyRuleSearch(train, split));
  const a2 = chooseEstimates(
    strategyRuleSearch([...train, a, row(120, -1e6)], split),
  );
  expect(a1.variant.kind).toBe('exclude');
  expect(a1).toEqual(a2);
});
it('ranks early exits without accessing future labels or replacing an earlier native stop', () => {
  const calls: number[] = [];
  const estimates = strategyExitSearch(
    [row(1, 1), row(120, 1)],
    split,
    (_, t) => {
      calls.push(t);
      return 110;
    },
    0,
    0,
  );
  expect(calls).toEqual([DAY + 2 * M15, DAY + 4 * M15]);
  expect(estimates[0].delta).toBe(9);
  expect(estimates[2].changed).toBe(0);
});
it('reports new trades, drawdown and terminal rows including an empty side', () => {
  const r = strategyValidation(
    [row(2, 1), row(125, -10)],
    [row(2, 1), row(126, 10)],
    split,
  );
  expect(r).toMatchObject({
    added: 1,
    removed: 1,
    verdict: 'insufficient-support',
  });
  expect(r.base.windows.full.ALL.realizedMaxDrawdown).toBe(10);
  expect(r.base.windows.full.SHORT.trades).toBe(0);
  expect(r.other?.windows['7d'].ALL.trades).toBe(0);
  expect(() =>
    strategyValidation([row(2, 1), row(2, 1)], undefined, split),
  ).toThrow('Duplicate');
});
it('never partitions a ranked portfolio or trades a reference twice', () => {
  const w = {
    start: 1,
    end: 3,
    warmupBars: 4,
    activeFrom: { BTCUSDT: 1, ETHUSDT: 1, ALTUSDT: 2 },
    symbols: ['ALTUSDT', 'BTCUSDT', 'ETHUSDT'],
  };
  expect(replayBatches(w, true, 1)).toEqual([w]);
  expect(
    replayBatches(w, false, 1).map((b) =>
      b.symbols.filter((s) => b.activeFrom[s] < b.end),
    ),
  ).toEqual([['ALTUSDT'], ['BTCUSDT'], ['ETHUSDT']]);
});
it('binds revisions, ignores paused entries and deduplicates only identical normalized configurations', () => {
  const binding = {
    accountId: 'A',
    deploymentId: 'd',
    deploymentCompositionId: 'c',
  };
  const packages = { '@tradejs/node': '3', '@tradejs/strategy-x': '2' };
  const s = {
    ...binding,
    strategyName: 'X',
    strategyRevision: 'v',
    strategyPackage: '@tradejs/strategy-x',
    strategyPackageVersion: '2',
    runtimePackageVersion: '3',
    strategyConfig: { MAX_LOSS_VALUE: 1 },
    enabled: true,
    controlState: 'active',
  };
  const paused = {
    ...s,
    strategyName: 'Paused',
    controlState: 'entries_paused',
  };
  const d = {
    ...binding,
    strategies: [s, paused],
    verification: {
      fresh: true,
      report: {
        ...binding,
        ok: true,
        userName: 'user',
        verification: { ok: true, strategies: [s, paused] },
        runtimePackageManifest: { manifest: { packages } },
      },
    },
  };
  const snapshot: RuntimeSnapshot = {
    resource: 'local',
    userName: 'user',
    deployments: [
      d,
      { ...d, strategies: [{ ...s, strategyConfig: { MAX_LOSS_VALUE: 20 } }] },
    ],
  };
  const a = activeExperiments(snapshot, 10);
  expect(a).toHaveLength(1);
  expect(a[0].sources).toHaveLength(2);
  expect(a[0].config.MAX_LOSS_VALUE).toBe(10);
  d.verification.fresh = false;
  expect(() => activeExperiments(snapshot, 10)).toThrow('Stale');
});
it('preserves frozen artifacts and round trips compressed signal shards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'strategy-market-'));
  try {
    const path = join(dir, 'spec');
    freeze(path, { risk: 10 });
    expect(() => freeze(path, { risk: 20 })).toThrow('Frozen');
    writePart(path + '.gz', [row(3, 10)]);
    expect(readPart(path + '.gz')).toEqual([row(3, 10)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
it('keeps positions crossing the split in the full replay but out of both partitions', () => {
  const x = row(119, 4);
  x.fill!.known = split.cutoff;
  const report = strategyValidation([x], undefined, split).base;
  expect(report.windows.full.ALL.trades).toBe(1);
  expect(report.windows.development.ALL.trades).toBe(0);
  expect(report.windows.test.ALL.trades).toBe(0);
  expect(report.crossing).toBe(1);
});
it('refuses partial and corrupt sets, freezes DEV before reading the last 40%, then validates the same calendar', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'market-selection-'));
  try {
    const plan: Plan = {
      schema: 'tradejs-market-strategies/v1',
      datasetHash: 'fixture',
      runtimeHash: 'runtime',
      workerHash: 'worker',
      ledgerHash: 'ledger',
      connector: 'bybit',
      split,
      risk: 10,
      batchSize: 32,
      funding: 'disabled',
      policy: {},
      experiments: [
        {
          name: 'Example',
          packageName: '@tradejs/strategy-x',
          packages: {},
          config: { MAX_LOSS_VALUE: 10 },
          sources: [],
        },
      ],
    };
    const symbols = ['ALTUSDT', 'BTCUSDT'];
    const tape = join(dir, 'tape'),
      candles = join(tape, 'candles/15');
    mkdirSync(candles, { recursive: true });
    freeze(join(tape, 'dataset.json'), { window: { symbols } });
    const n = 200 * 96;
    freeze(
      join(candles, 'index.json'),
      Object.fromEntries(symbols.map((s) => [s, { first: 0, n }])),
    );
    const bars = Buffer.alloc(n * 80);
    for (let j = 0; j < n; j++) {
      bars.writeDoubleLE(100, j * 80);
      bars.writeDoubleLE(101, j * 80 + 24);
    }
    writeFileSync(join(candles, 'ALTUSDT.bin'), bars);
    const v = { kind: 'control' } as const;
    const { key, root } = studyPaths(dir, plan, 0, v);
    const first = join(root, '0');
    freeze(join(root, 'manifest.json'), {
      execution: { feeRate: 0.00055, slippageBps: 2 },
    });
    const dev = Array.from({ length: 120 }, (_, i) => row(i, i % 4 ? 1 : -5));
    writePart(first + '.dev.gz', dev);
    writePart(first + '.sealed.gz', [row(130, 20)]);
    await expect(collectObservations(dir, plan, 0, v, false)).rejects.toThrow();
    const receipt = {
      key,
      symbols,
      dev: await sha256File(first + '.dev.gz'),
      sealed: await sha256File(first + '.sealed.gz'),
    };
    freeze(join(root, 'complete.json'), { key, receipts: [receipt] });
    await expect(collectObservations(dir, plan, 0, v, true)).rejects.toThrow(
      'Selection must be frozen',
    );
    const result = await selectVariant(dir, plan, 0);
    expect(result.devTrades).toBe(120);
    expect(result.evaluated).toBe(6875);
    const all = await collectObservations(dir, plan, 0, v, true);
    expect(all).toHaveLength(121);
    expect(
      signalDiagnostics(tape, all, split).find(
        (x) => x.key === 'test/filled/LONG/4',
      )?.grossBps,
    ).toBeCloseTo(100);
    writePart(first + '.sealed.gz', [row(130, -20)]);
    expect(await selectVariant(dir, plan, 0)).toEqual(result);
    freeze(join(dir, 'plan.json'), plan);
    const second = join(dir, 'new');
    const parent = join(dir, 'parent');
    mkdirSync(parent);
    freeze(join(parent, 'plan.json'), plan);
    const secondPlan = {
      ...plan,
      missedFrom: [
        { name: 'parent', hash: await sha256File(join(parent, 'plan.json')) },
      ],
    };
    const parentControl = studyPaths(parent, plan, 0, v);
    freeze(join(parentControl.folder, 'selection.json'), result);
    freeze(join(parentControl.root, 'complete.json'), {
      key,
      receipts: [receipt],
    });
    const from = await controlSource(second, secondPlan, 0);
    expect(from.dir).toBe(parent);
    await expect(
      controlSource(second, { ...secondPlan, risk: 1 }, 0),
    ).rejects.toThrow('Incompatible');
    await expect(
      selectMissed(second, secondPlan, 0, [
        { ...dev[0], fill: { ...dev[0].fill!, known: split.cutoff } },
      ]),
    ).rejects.toThrow('Development control only');
    const noRejections = await selectMissed(second, secondPlan, 0, dev);
    expect(noRejections.variant.kind).toBe('control');
    expect(noRejections.evaluated).toBe(0);
    writeFileSync(join(parent, 'plan.json'), '{}');
    await expect(controlSource(second, secondPlan, 0)).rejects.toThrow(
      'changed',
    );
    await expect(collectObservations(dir, plan, 0, v, true)).rejects.toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
const reject = (r: Observation): Observation => ({
  ...r,
  selected: false,
  approved: false,
  reason: 'AI_QUALITY_BELOW_MIN (0 < 4)',
  fill: undefined,
});
const recover = (r: Observation): Observation => ({
  ...reject(r),
  recovered: true,
  selected: true,
  fill: r.fill,
});

it('pairs only original soft rejects and separates displaced and changed trades', () => {
  const rows = [reject(row(1, 2)), reject(row(2, -1)), row(3, 10), row(4, -3)];
  const trial = [
    recover(row(1, 2)),
    recover(row(2, -1)),
    recover(row(5, 4)),
    row(4, -4),
  ];
  expect(pairedEntries(rows, trial)).toHaveLength(2);
  expect(missedBreakdown(rows, trial)).toMatchObject({
    rejected: 2,
    recovered: { ALL: { count: 2, wins: 1, losses: 1, net: 1 } },
    displaced: { ALL: { count: 1, net: 10 } },
    otherDelta: 3,
    netDelta: -6,
  });
  expect(pairedEntries(rows, [{ ...trial[0], stop: 94 }])).toHaveLength(0);
  expect(declined({ ...rows[0], hardBlock: true })).toBe(false);
  expect(declined({ ...rows[0], selected: true })).toBe(false);
  expect(declined({ ...rows[0], reason: 'NO_DATA' })).toBe(false);
  expect(() => pairedEntries(rows, [trial[0], trial[0]])).toThrow('Duplicate');
});
it('searches recovered fills across three development blocks, rejecting censored and future labels', () => {
  const rows = Array.from({ length: 119 }, (_, i) =>
    recover(row(i, i % 2 ? 3 : -4)),
  );
  const result = chooseEstimates(missedGrid(rows, split));
  expect(result.evaluated).toBe(6869);
  expect(result.variant.kind).toBe('admit');
  expect(result.best?.moments).toBe(59);
  expect(chooseEstimates(missedGrid(rows.slice(50), split)).variant.kind).toBe(
    'control',
  );
  const current = rows[0];
  for (const fill of [
    { ...current.fill!, known: split.cutoff },
    { ...current.fill!, forced: true },
  ]) {
    expect(() => missedGrid([{ ...current, fill }], split)).toThrow('mature');
  }
  expect(() => missedGrid([recover(row(121, 10))], split)).toThrow('mature');
});
