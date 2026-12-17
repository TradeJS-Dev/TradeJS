import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { sha256File } from '../../coreResearch/io';
import { read, freeze, type Plan } from './artifacts';
import { cuts } from './features';
import { activeExperiments, type RuntimeSnapshot } from './runtime';
import { holdingBars } from './strategyExitSearch';
import { ruleGrid, splitCalendar } from './strategyRuleSearch';
import type { StrategyDataset } from './strategyDataset';

export async function planStudy(
  dir: string,
  worker: string,
  risk: number,
  batchSize = 32,
  missedFrom?: string[],
  missedHook?: string,
) {
  assert.ok(Number.isInteger(batchSize) && batchSize > 0);
  const datasetPath = join(dir, 'tape/dataset.json');
  const dataset = read<StrategyDataset>(datasetPath);
  const runtimePath = join(dir, 'runtime.json');
  const experiments = activeExperiments(
    read<RuntimeSnapshot>(runtimePath),
    risk,
  );
  if (missedHook !== undefined) {
    assert.match(missedHook, /^[A-Za-z0-9]+:[A-Z0-9_]+$/);
    assert.ok(
      missedFrom &&
        experiments.some((e) => missedHook.startsWith(e.name + ':')),
      'Unknown strategy hook',
    );
  }
  const parents = [];
  for (const name of missedFrom ?? []) {
    assert.match(name, /^[a-z0-9][a-z0-9_-]{2,100}$/);
    assert.notEqual(name, basename(dir));
    parents.push({
      name,
      hash: await sha256File(join(dirname(dir), name, 'plan.json')),
    });
  }
  if (missedFrom)
    assert.ok(
      parents.length &&
        dataset.window.start % 900000 === 0 &&
        splitCalendar(dataset.window.start, dataset.window.end).cutoff %
          900000 ===
          0,
      'Expected a closed candle split',
    );
  const cache = join(dir, 'tape/cache.json');
  const plan: Plan = {
    ...(missedFrom ? { missedFrom: parents, missedHook } : {}),
    schema: 'tradejs-market-strategies/v1',
    datasetHash: await sha256File(datasetPath),
    ...(existsSync(cache) &&
    read<{ study: string }>(cache).study === basename(dir)
      ? { cacheHash: await sha256File(cache) }
      : {}),
    runtimeHash: await sha256File(runtimePath),
    workerHash: await sha256File(worker),
    ledgerHash: await sha256File(
      join(process.cwd(), 'data/research/core/trials.jsonl'),
    ),
    connector: 'bybit',
    split: splitCalendar(dataset.window.start, dataset.window.end),
    experiments,
    risk,
    batchSize,
    funding: 'disabled',
    policy: {
      hypothesis: missedFrom
        ? 'Local quality filters may discard profitable setups when price action, breadth and participation agree. Test one symmetric additional admission on the deployed order plan per configuration. Only originally rejected, unselected soft decisions including the single specified hook reason. No change to execution or risk.'
        : 'Entries in adverse momentum or participation regimes and stale positions erode net returns. Test one symmetric veto or time cap per deployed configuration. Retrospective only.',
      coverage:
        'Trading Bybit USDT snapshot, both native directions, all eligible instruments after warmup. No historical membership guarantee.',
      gates:
        'Recompute deployed deterministic admission before applying any additional rule. No provider calls.',
      previousExposure: missedFrom
        ? 'Retrospective. The same dates and control outcomes were examined in the parent market studies. No new prospective data.'
        : 'Prior all-market history used by market research. Existing strategy thresholds unchanged. Test incremental filters and earlier exits in native replay only.',
      execution:
        'Single-strategy controls, no shared collateral constraint. Preserve portfolio-native ranking, pending orders and slots. Per-leg fees 0.00055 and 2 bps unless declared in portfolio.',
      grid: {
        cuts,
        entryRules: [...ruleGrid()].length,
        holdingBars: missedFrom ? [] : holdingBars,
      },
      dev: missedFrom
        ? 'First 60% only. Replay all soft admissions, excluding explicit hard blocks and native pending. Pair filled orders to rejected control decisions by time, child, symbol, direction and stop. No forced or immature outcomes. Rank filters by minimum of three positive calendar thirds. Require 25 decision times, net above 10 USDT and equal-size seeded (98969) random admissions. Freeze one winner or none. No retuning.'
        : 'First 60% of calendar. Purge immature labels. Positive net gain in each third and above 10 USDT in total. At least 25 independent changes. At most 30% of trades removed for an exclusion. Beat fixed-seed 98969 random exclusion. One highest minimum-block winner. No second choice after unsealing.',
      check:
        'Final 40% after freeze. Require 25 changed decision timestamps and improvements in net, PF and profit per trade. No higher realized drawdown. Retain at least 70% of cadence. Check each direction and every terminal slice. No automatic promotion.',
      stop: 'No eligible rules: preserve diagnostics. Degradation: reject. Positive: independent new dates and portfolio review required.',
    },
  };
  freeze(join(dir, 'plan.json'), plan);
  return plan;
}
