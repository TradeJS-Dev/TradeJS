import {
  portfolioSizing,
  sizePortfolioOrder,
  type PortfolioCombination,
  type Sizing,
} from './portfolioCombination';
import type { RiskReplay } from './riskReplay';
import { missedAdmission, selectedPattern } from './missedAdmission';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import {
  replayPortfolioStrategy,
  type PortfolioReplayWindow,
} from '../../replay/portfolioStrategyReplay';
import { M15 } from '../features';
import {
  type Variant,
  features,
  matches,
  permits,
  type Observation,
} from './features';
import {
  type Experiment,
  marketInstruments,
  resolveExperiment,
} from './runtime';
import type { StrategyDataset } from './strategyDataset';
export function replayBatches(
  window: PortfolioReplayWindow,
  portfolio: boolean,
  limit = 40,
) {
  assert.ok(Number.isInteger(limit) && limit > 0);
  if (portfolio) return [window];
  const result: PortfolioReplayWindow[] = [];
  for (let i = 0; i < window.symbols.length; i += limit) {
    const list = window.symbols.slice(i, i + limit);
    const symbols = [...new Set([...list, 'BTCUSDT', 'ETHUSDT'])];
    result.push({
      ...window,
      symbols,
      activeFrom: Object.fromEntries(
        symbols.map((s) => [
          s,
          list.includes(s) ? window.activeFrom[s] : window.end,
        ]),
      ),
    });
  }
  return result;
}
export async function replayBatch(params: {
  dir: string;
  market: BybitMarketSnapshot;
  dataset: StrategyDataset;
  experiment: Experiment;
  deps: string;
  window: PortfolioReplayWindow;
  variant: Variant;
  hookReason?: string;
  riskReplay?: RiskReplay;
  combination?: PortfolioCombination;
  progress?: (t: number) => void;
}) {
  const { dir, market, dataset, experiment, deps, window, variant } = params;
  const snapshotDirectory = join(dir, 'tape');
  const { entry, config, portfolio } = resolveExperiment(
    experiment,
    deps,
    dataset.window.symbols.length,
  );
  const combo = params.combination;
  if (combo)
    assert.ok(
      (portfolio ||
        [...combo.recoveries, ...(combo.direct ?? [])].every(
          (rule) =>
            rule.strategy === experiment.name &&
            !('replacePending' in rule && rule.replacePending),
        )) &&
        !params.riskReplay &&
        !params.hookReason &&
        (combo.recoveries.length
          ? variant.kind === 'admit' &&
            variant.where.length === 0 &&
            !variant.scope
          : variant.kind === 'control'),
      'Invalid combination experiment',
    );
  if (params.riskReplay)
    assert.ok(
      !portfolio && variant.kind === 'admit',
      'Require independent direct entries',
    );
  const admission =
    variant.kind === 'probe' ||
    variant.kind === 'admit' ||
    (variant.kind === 'control' && params.hookReason)
      ? missedAdmission(entry, variant, params.hookReason)
      : undefined;
  const breadth = readFileSync(join(snapshotDirectory, 'breadth.bin'));
  const signals = new Map<string, Observation>();
  // The archive supplies strategy, indicator and order logic. Only temporary
  // indicator storage uses the CLI's compressed pages.
  const storage: typeof import('@tradejs/infra/backtestArtifacts') =
    createRequire(
      join(
        process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT!,
        'packages/cli/package.json',
      ),
    )('@tradejs/infra/backtestArtifacts');
  const replay = await replayPortfolioStrategy({
    entry: admission?.entry ?? entry,
    config,
    userName: 'market-research',
    connectorName: 'bybit',
    snapshotDirectory,
    window,
    progress: ({ time }) => params.progress?.(time),
    marketStudy: {
      historyFactory: (folder) =>
        storage.createDiskBacktestHistory(folder, { compress: true }),
      instruments: marketInstruments(market),
      funding: 'disabled',
      recordOrders: params.riskReplay?.record,
      scopeIdsBySymbol: !portfolio,
      maxHoldBars: variant.kind === 'hold' ? variant.bars : undefined,
      selectEntries(batch, captures) {
        const time = batch.closedAt;
        const value = breadth.readDoubleLE(
          ((time - M15 - dataset.window.start) / M15) * 8,
        );
        const data = new Map(
          batch.candidates.map((c) => [
            c.id,
            features(
              batch,
              c.symbol,
              c.direction,
              Number.isFinite(value) ? value : null,
            ),
          ]),
        );
        const patterns = new Map(
          batch.candidates.map((c, j) => [
            c.id,
            selectedPattern(captures[j].signal),
          ]),
        );
        let recover = new Map<string, Sizing>();
        const retry = admission?.select(
          batch,
          captures,
          data,
          combo
            ? (rejected, pending) => {
                recover = portfolioSizing(
                  combo,
                  batch.candidates,
                  data,
                  patterns,
                  rejected,
                  pending,
                );
                return new Set(recover.keys());
              }
            : undefined,
        );
        const chosen = retry?.chosen ?? entry.selectEntries(batch);
        const direct = new Set(chosen.ranked);
        const selected = new Set([
          ...chosen.ranked,
          ...chosen.pending.map((p) => p.candidateId),
        ]);
        const keep = new Set<string>();
        for (const [j, c] of batch.candidates.entries()) {
          const f = data.get(c.id)!;
          const original = retry?.restored.get(c.id) ?? c.gate;
          assert.ok(!signals.has(c.id), 'Duplicate captured signal ' + c.id);
          const take =
            selected.has(c.id) &&
            permits(variant, f) &&
            !matches(combo?.veto ?? [], f);
          const sizing = recover.get(c.id);
          const pattern = patterns.get(c.id);
          const targetRisk =
            combo && take && direct.has(c.id)
              ? sizePortfolioOrder(
                  combo,
                  c,
                  captures[j],
                  pattern,
                  Number(config.MAX_LOSS_VALUE),
                  sizing,
                )
              : undefined;
          if (take) keep.add(c.id);
          signals.set(c.id, {
            strategy: c.strategy,
            pattern,
            targetRisk,
            simultaneous: sizing?.simultaneous,
            ...(sizing && retry?.pending.has(c.id)
              ? { replacedPending: true }
              : {}),
            symbol: c.symbol,
            side: c.direction,
            time,
            approved: original.approved,
            ...(original.explicitHardBlock ? { hardBlock: true } : {}),
            ...(take && retry?.eligible.has(c.id) ? { recovered: true } : {}),
            quality: c.gate.rawQuality,
            reason: original.reason,
            stop: c.stop,
            selected: take,
            features: f,
          });
        }
        return {
          ranked: chosen.ranked.filter((id) => keep.has(id)),
          pending: chosen.pending.filter((x) => keep.has(x.candidateId)),
        };
      },
    },
  });
  for (const t of replay.trades) {
    const s = signals.get(t.signalId!);
    assert.ok(
      s &&
        s.selected &&
        !s.fill &&
        s.symbol === t.symbol &&
        s.side === t.direction &&
        s.time <= t.entry &&
        t.entry <= t.exit &&
        t.exit <= window.end,
      'Missing or inconsistent order identity',
    );
    assert.ok(
      Number.isFinite(t.pnl) &&
        t.qty > 0 &&
        t.entryPrice > 0 &&
        t.requestedRisk > 0 &&
        t.requestedRisk <= experiment.config.MAX_LOSS_VALUE + 1e-8,
      'Bad trade economics',
    );
    s.fill = {
      entry: t.entry,
      exit: t.exit,
      known: t.outcomeKnownAt!,
      net: t.pnl,
      price: t.entryPrice,
      qty: t.qty,
      requested: t.requestedRisk,
      planned: t.plannedRisk ?? null,
      fee: t.fee,
      slippage: t.slippage,
      delayed: t.delayed,
      forced: !!t.forcedClose,
    };
  }
  assert.equal(replay.stats.filled, replay.trades.length);
  params.riskReplay?.bind(signals);
  return [...signals.values()];
}
