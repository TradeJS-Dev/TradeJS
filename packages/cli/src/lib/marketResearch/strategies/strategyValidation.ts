import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { sha256Json } from '../../coreResearch/io';
import {
  orderCoreResearchTrades,
  summarizeCoreResearchTrades,
} from '../../coreResearch/metrics';
import { openPortfolioSnapshot } from '../../replay/portfolioSnapshot';
import { DAY, M15 } from '../features';
import {
  type Plan,
  type Receipt,
  read,
  verifyPart,
  readPart,
  studyPaths,
  freeze,
} from './artifacts';
import type { Observation, Variant } from './features';
import type { StrategyDataset } from './strategyDataset';
import {
  strategyRuleSearch,
  type Split,
  type Estimate,
} from './strategyRuleSearch';
import { strategyExitSearch } from './strategyExitSearch';
export const control: Variant = { kind: 'control' };
export const selectionOrder = (a: Estimate, b: Estimate) =>
  Math.min(...b.blocks) - Math.min(...a.blocks) || b.delta - a.delta;

export function chooseEstimates(estimates: Estimate[]) {
  const eligible = estimates.filter((s) => s.eligible).sort(selectionOrder);
  return {
    evaluated: estimates.length,
    eligible: eligible.length,
    best: eligible[0] ?? null,
    variant: eligible[0]?.variant ?? control,
  };
}
export async function collectObservations(
  dir: string,
  plan: Plan,
  i: number,
  variant: Variant,
  sealed: boolean,
) {
  const { key, root, folder } = studyPaths(dir, plan, i, variant);
  if (sealed)
    assert.ok(
      existsSync(join(folder, 'selection.json')),
      'Selection must be frozen',
    );
  const complete = read<{ key: string; receipts: Receipt[] }>(
    join(root, 'complete.json'),
  );
  assert.equal(complete.key, key);
  const dataset = read<StrategyDataset>(join(dir, 'tape/dataset.json'));
  assert.deepEqual(
    complete.receipts.flatMap((r) => r.symbols).sort(),
    [...dataset.window.symbols].sort(),
  );
  const rows: Observation[] = [];
  for (const [j, r] of complete.receipts.entries()) {
    assert.equal(r.key, key);
    const path = join(root, String(j));
    await verifyPart(path, r, sealed);
    for (const x of readPart(path + '.dev.gz')) {
      assert.ok(
        x.time < plan.split.cutoff &&
          (!x.fill || x.fill.known < plan.split.cutoff),
        'Leaking development label',
      );
      rows.push(x);
    }
    if (sealed) for (const x of readPart(path + '.sealed.gz')) rows.push(x);
  }
  return rows.sort(
    (a, b) =>
      a.time - b.time ||
      a.symbol.localeCompare(b.symbol) ||
      a.strategy.localeCompare(b.strategy),
  );
}
export async function selectVariant(dir: string, plan: Plan, i: number) {
  const rows = await collectObservations(dir, plan, i, control, false);
  const { folder, root, key } = studyPaths(dir, plan, i, control);
  const { execution } = read<{
    execution: { feeRate: number; slippageBps: number };
  }>(join(root, 'manifest.json'));
  const tape = openPortfolioSnapshot(join(dir, 'tape'), [
    ...new Set(['BTCUSDT', ...rows.map((r) => r.symbol)]),
  ]);
  try {
    const bars = tape.candles(15);
    const closeAt = (s: string, t: number) => {
      assert.ok(t < plan.split.cutoff);
      return bars.series.get(s)?.at((t - bars.first) / M15 - 1)?.close ?? NaN;
    };
    const entries = strategyRuleSearch(rows, plan.split);
    const exits = strategyExitSearch(
      rows,
      plan.split,
      closeAt,
      execution.feeRate,
      execution.slippageBps,
    );
    const all = [...entries, ...exits];
    const result = {
      ...chooseEstimates(all),
      key,
      gridHash: sha256Json(all),
      devSignals: rows.length,
      devTrades: rows.filter((r) => r.fill).length,
    };
    freeze(join(folder, 'estimates.json'), all);
    freeze(join(folder, 'selection.json'), result);
    return result;
  } finally {
    tape.close();
  }
}
export const identity = (r: Observation) =>
  [r.time, r.symbol, r.strategy, r.side].join('/');
export function economicRows(rows: Observation[]) {
  const seen = new Set<string>();
  return orderCoreResearchTrades(
    rows.flatMap((r) => {
      if (!r.fill) return [];
      const signalId = identity(r);
      assert.ok(!seen.has(signalId), 'Duplicate trade identity ' + signalId);
      seen.add(signalId);
      const f = r.fill;
      assert.ok(
        Number.isFinite(f.net) &&
          f.known >= f.exit &&
          f.entry >= r.time &&
          f.exit >= f.entry,
      );
      return [
        {
          signalId,
          netProfit: f.net,
          entryTimestamp: f.entry,
          exitTimestamp: f.known,
          direction: r.side,
          signalTime: r.time,
        },
      ];
    }),
  );
}
export function measures(rows: Observation[], split: Split) {
  const trades = economicRows(rows);
  const { start, cutoff, end } = split;
  function segment(from: number, to: number, requireDecision = false) {
    // Include explicit terminal liquidation in the last slice. At internal boundaries
    // only use labels known strictly before that boundary.
    const sample = trades.filter(
      (r) =>
        (!requireDecision || r.signalTime >= from) &&
        r.exitTimestamp >= from &&
        (r.exitTimestamp < to || (to === end && r.exitTimestamp === end)),
    );
    const by = (side: 'ALL' | 'LONG' | 'SHORT') =>
      summarizeCoreResearchTrades(
        side === 'ALL' ? sample : sample.filter((r) => r.direction === side),
        (to - from) / DAY,
      );
    return {
      start: from,
      end: to,
      ALL: by('ALL'),
      LONG: by('LONG'),
      SHORT: by('SHORT'),
    };
  }
  const windows: Record<string, ReturnType<typeof segment>> = {
    full: segment(start, end),
    development: segment(start, cutoff),
    test: segment(cutoff, end, true),
  };
  for (const d of [365, 180, 90, 30, 7])
    if (end - start >= d * DAY) windows[d + 'd'] = segment(end - d * DAY, end);
  const risks: Record<
    string,
    {
      n: number;
      avgStop: number;
      maxStop: number;
      avgPlanned: number;
      plannedCount: number;
      maxPlanned: number;
    }
  > = {};
  const reasons: Record<string, number> = {};
  for (const r of rows) {
    const reason = !r.selected
      ? r.approved
        ? 'strategy-or-study-filter'
        : r.reason ?? 'declined'
      : r.fill
        ? 'filled'
        : 'not-filled';
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (!r.fill) continue;
    const f = r.fill,
      key = [
        r.strategy,
        r.side,
        f.delayed ? 'confirmation' : 'direct',
        f.requested,
      ].join('/');
    const risk = (risks[key] ??= {
      n: 0,
      avgStop: 0,
      maxStop: 0,
      avgPlanned: 0,
      plannedCount: 0,
      maxPlanned: 0,
    });
    const loss = Math.abs(f.price - r.stop) * f.qty;
    assert.ok(Number.isFinite(loss));
    risk.avgStop += (loss - risk.avgStop) / ++risk.n;
    risk.maxStop = Math.max(loss, risk.maxStop);
    if (f.planned != null) {
      risk.avgPlanned += (f.planned - risk.avgPlanned) / ++risk.plannedCount;
      risk.maxPlanned = Math.max(risk.maxPlanned, f.planned);
    }
  }
  assert.equal(windows.full.ALL.trades, trades.length);
  return {
    signals: rows.length,
    crossing: trades.filter(
      (r) => r.signalTime < cutoff && r.exitTimestamp >= cutoff,
    ).length,
    uniqueTimes: new Set(rows.map((r) => r.time)).size,
    reasons,
    risks,
    windows,
  };
}
type Measurement = ReturnType<typeof measures>;
export function compare(
  base: Measurement,
  other: Measurement,
  changed: number,
) {
  const compareWindow = (label: string, side: 'ALL' | 'SHORT' | 'LONG') => {
    const a = base.windows[label][side],
      b = other.windows[label][side];
    const pf = (m: typeof a) =>
      m.profitFactor ?? (m.grossProfit > 0 ? Infinity : 0);
    return {
      delta: b.pnl - a.pnl,
      count: b.trades - a.trades,
      moreNet: b.pnl > a.pnl,
      betterAverage:
        b.pnlPerTrade != null &&
        a.pnlPerTrade != null &&
        b.pnlPerTrade > a.pnlPerTrade,
      betterPF: pf(b) > pf(a),
      drawdownOk: b.realizedMaxDrawdown <= a.realizedMaxDrawdown,
      cadenceOk: b.trades >= a.trades * 0.7,
    };
  };
  const windows = Object.fromEntries(
    Object.keys(base.windows).map((k) => [
      k,
      {
        ALL: compareWindow(k, 'ALL'),
        LONG: compareWindow(k, 'LONG'),
        SHORT: compareWindow(k, 'SHORT'),
      },
    ]),
  );
  const improved = (side: 'ALL' | 'SHORT' | 'LONG') =>
    ['test', 'full'].every((k) => {
      const w = windows[k][side];
      return (
        w.moreNet &&
        w.betterAverage &&
        w.betterPF &&
        w.drawdownOk &&
        w.cadenceOk
      );
    });
  return {
    changed,
    windows,
    verdict:
      changed < 25
        ? 'insufficient-support'
        : improved('ALL')
          ? 'research-only-improvement'
          : 'reject',
    sides: { LONG: improved('LONG'), SHORT: improved('SHORT') },
  };
}
export function strategyValidation(
  controlRows: Observation[],
  candidateRows: Observation[] | undefined,
  split: Split,
) {
  const base = measures(controlRows, split);
  if (!candidateRows)
    return { base, other: undefined, verdict: 'no-candidate' as const };
  const other = measures(candidateRows, split);
  const changed = new Set<number>();
  function diff(rows: Observation[], otherRows: Observation[]) {
    const keys = new Map(
      otherRows.filter((r) => r.fill).map((r) => [identity(r), r.fill!]),
    );
    let absent = 0,
      altered = 0;
    for (const x of rows) {
      if (!x.fill || x.time < split.cutoff) continue;
      const b = keys.get(identity(x));
      if (!b) {
        absent++;
        changed.add(x.time);
      } else if (
        x.fill.exit !== b.exit ||
        Math.abs(x.fill.net - b.net) > 1e-8
      ) {
        altered++;
        changed.add(x.time);
      }
    }
    return { absent, altered };
  }
  const prev = diff(controlRows, candidateRows),
    next = diff(candidateRows, controlRows);
  return {
    base,
    other,
    added: next.absent,
    removed: prev.absent,
    altered: prev.altered,
    ...compare(base, other, changed.size),
  };
}
