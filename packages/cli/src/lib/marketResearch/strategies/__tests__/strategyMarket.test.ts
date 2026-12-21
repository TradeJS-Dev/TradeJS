import {
  portfolioSizing,
  type PortfolioCombination,
} from '../portfolioCombination';
import {
  declined,
  missedBreakdown,
  missedGrid,
  pairedEntries,
  selectMissed,
} from '../missedSearch';
import { recoveryReview, recoveryContext } from '../recoveryReview';
import { refineEntry, possibleAdmissionSymbols } from '../splitRiskStudy';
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

it('narrows only recovered mature positions, enforcing support and a smaller development drawdown', () => {
  const candidate = Array.from({ length: 40 }, (_, i) =>
    recover(row(i * 3, i % 4 === 0 ? -3 : 3)),
  );
  const rule = { kind: 'admit' as const, where: [] };
  const result = refineEntry([...candidate, row(101, 2)], rule, split);
  expect(result.chosen?.moments).toBe(30);
  expect(result.chosen?.dd).toBe(0);
  expect(result.variant?.where[0].field).toBe('move15');
  expect(refineEntry(candidate.slice(0, 20), rule, split).variant).toBeNull();
  expect(() => refineEntry([row(130, 20)], rule, split)).toThrow('mature');
  expect(() =>
    refineEntry(
      [
        {
          ...candidate[0],
          fill: { ...candidate[0].fill!, known: split.cutoff },
        },
      ],
      rule,
      split,
    ),
  ).toThrow('mature');
});
it('separates entry clusters from exit streaks and ignores baseline exits', () => {
  const loss = recover(row(2, -4));
  const group = recoveryReview([
    recover(row(6, 7)),
    row(3, 14),
    recover(row(4, -2)),
    { ...loss, symbol: 'B' },
    loss,
  ]);
  expect(group.episodes[0]).toMatchObject({
    trades: 3,
    instruments: 2,
    moments: 2,
    net: -10,
    largestEntry: 2,
  });
  expect(group.entryGroups.simultaneous.net).toBe(-8);
  expect(group.entryGroups.single.net).toBe(5);
  expect(group.total.net).toBe(-3);
  expect(group.netWithoutTop3).toBe(0);
  expect(recoveryReview([]).episodes).toEqual([]);
  expect(() => recoveryReview([loss, loss])).toThrow();
});
it('covers every potential scoped intervention on the control, even without fills', () => {
  const declinedRow = {
    ...row(2, 2),
    approved: false,
    selected: false,
    fill: undefined,
  };
  const rule = {
    kind: 'admit' as const,
    scope: { side: 'LONG' as const, pattern: 'Flag' },
    where: [{ field: 'move15' as const, op: '>=' as const, value: 10 }],
  };
  const result = possibleAdmissionSymbols(
    [
      declinedRow,
      { ...declinedRow, symbol: 'B', side: 'SHORT' },
      { ...declinedRow, symbol: 'C', hardBlock: true },
      { ...declinedRow, symbol: 'D', approved: true },
      { ...declinedRow, symbol: 'E', features: { ...f, move15: null } },
    ],
    rule,
  );
  expect([...result]).toEqual(['ALTUSDT']);
});
it('counts all simultaneous recovered decisions before fills and uses the unsigned market direction', () => {
  const x: Observation = {
    ...row(3, 5),
    approved: false,
    recovered: true,
    side: 'SHORT',
    features: { ...f, btc60: -25 },
  };
  const r = recoveryContext(
    [
      x,
      { ...x, symbol: 'B', fill: undefined },
      { ...x, symbol: 'C', side: 'LONG', features: { ...f, btc60: 25 } },
      { ...row(3, 1), symbol: 'D' },
      { ...x, time: 4 * DAY, features: { ...f, btc60: null } },
    ],
    [0, 25, 50],
  );
  expect(r).toMatchObject({
    decisions: 4,
    times: 2,
    filled: 3,
    maxSimultaneous: 3,
  });
  expect(r.joint['3/2']).toMatchObject({ trades: 2, moments: 1, net: 10 });
  expect(r.byBtc.unknown.trades).toBe(1);
  expect(() => recoveryContext([x, x], [])).toThrow('Duplicate');
  expect(() => recoveryContext([], [1, 1])).toThrow('increasing');
  expect(recoveryContext([], []).maxSimultaneous).toBe(0);
});
it('groups remaining soft rejects by child and distinct eligible symbols, before fills', () => {
  const rules: PortfolioCombination = {
    veto: [{ field: 'turnover', op: '<', value: 0.5 }],
    recoveries: [
      {
        strategy: 'A',
        scope: { pattern: 'Flag', side: 'SHORT' },
        risk: 3,
        where: [{ field: 'btc60', op: '<', value: 0 }],
        minimumSymbols: 2,
      },
      {
        strategy: 'B',
        risk: 2,
        where: [{ field: 'rangeBps', op: '>=', value: 400 }],
      },
    ],
  };
  const candidates = [
    'x',
    'x',
    'y',
    'z',
    'other',
    'alreadyPending',
    'wrong',
    'long',
  ].map((symbol, index) => ({
    id: String(index),
    symbol,
    strategy: index === 4 ? 'B' : 'A',
    direction: index === 7 ? ('LONG' as const) : ('SHORT' as const),
    stop: 10,
    targets: [9],
    gate: {
      approved: false,
      reason: 'soft',
      rawQuality: 2,
      explicitHardBlock: false,
    },
  }));
  const data = new Map(
    candidates.map((c) => [
      c.id,
      { ...f, turnover: c.symbol === 'z' ? 0.49 : 1, rangeBps: 400, btc60: -1 },
    ]),
  );
  const patterns = new Map(
    candidates.map((c) => [c.id, c.symbol === 'wrong' ? 'Other' : 'Flag']),
  );
  const run = (ids: string[]) =>
    portfolioSizing(rules, candidates, data, patterns, new Set(ids));
  expect([...run(['0', '1', '3', '4', '6', '7'])]).toEqual([
    ['4', { risk: 2, simultaneous: 1 }],
  ]);
  expect([...run(['0', '2', '3', '4', '6', '7'])]).toEqual([
    ['0', { risk: 3, simultaneous: 2 }],
    ['2', { risk: 3, simultaneous: 2 }],
    ['4', { risk: 2, simultaneous: 1 }],
  ]);

  const pending = new Set(['5', '4']);
  const rejects = new Set(['0', '5', '4']);
  expect([
    ...portfolioSizing(rules, candidates, data, patterns, rejects, pending),
  ]).toEqual([]);
  rules.recoveries[0].replacePending = true;
  expect([
    ...portfolioSizing(
      rules,
      candidates,
      data,
      patterns,
      rejects,
      pending,
    ).keys(),
  ]).toEqual(['0', '5']);
});
it('sizes standalone shorts on the whole pre-submit group, even without pattern metadata', () => {
  const rules: PortfolioCombination = {
    recoveries: [
      {
        strategy: 'A',
        scope: { side: 'SHORT' },
        where: [{ field: 'btc60', op: '<', value: 0 }],
        risk: 3,
        groupRiskLimit: 10,
      },
    ],
  };
  const candidates = Array.from({ length: 6 }, (_, i) => ({
    id: String(i),
    symbol: 'ALT' + i,
    strategy: 'A',
    direction: i === 5 ? ('LONG' as const) : ('SHORT' as const),
    stop: 12,
    targets: [8],
    gate: {
      approved: false,
      reason: 'soft',
      rawQuality: 2,
      explicitHardBlock: false,
    },
  }));
  const data = new Map(candidates.map((c) => [c.id, { ...f, btc60: -1 }]));
  const choose = (ids: string[]) =>
    portfolioSizing(rules, candidates, data, new Map(), new Set(ids));
  const all = choose(candidates.map((c) => c.id));
  expect(all.size).toBe(5);
  expect(all.get('0')).toEqual({ risk: 2, simultaneous: 5 });
  expect(all.has('5')).toBe(false);
  expect(choose(['0', '1']).get('1')).toEqual({ risk: 3, simultaneous: 2 });
  rules.recoveries[0].groupRiskLimit = 0;
  expect(() => choose(['0'])).toThrow('Invalid group risk limit');
});
