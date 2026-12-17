import assert from 'node:assert/strict';
import { existsSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { sha256Json, sha256File } from '../../coreResearch/io';
import { resolveExperiment } from './runtime';
import { replayBatch, replayBatches } from './replay';
import type { StrategyDataset } from './strategyDataset';
import type { Variant } from './features';
import {
  freeze,
  read,
  type Plan,
  writePart,
  save,
  studyPaths,
  type Receipt,
  verifyPart,
} from './artifacts';

export async function capture(
  dir: string,
  plan: Plan,
  i: number,
  variant: Variant,
  deps: string,
) {
  const { root, stage, experiment, key } = studyPaths(dir, plan, i, variant);
  const market = read<BybitMarketSnapshot>(join(dir, 'bybit.json'));
  const tape = join(dir, 'tape');
  assert.equal(await sha256File(join(tape, 'dataset.json')), plan.datasetHash);
  const dataset = read<StrategyDataset>(join(tape, 'dataset.json'));
  assert.equal(sha256Json(market), dataset.marketHash);
  const { entry, portfolio, config, children } = resolveExperiment(
    experiment,
    deps,
    dataset.window.symbols.length,
  );
  const batches = replayBatches(dataset.window, portfolio, plan.batchSize);
  freeze(join(root, 'manifest.json'), {
    key,
    experiment,
    variant,
    config,
    children,
    execution: entry.execution,
    funding: plan.funding,
    portfolio,
    batches: batches.length,
    symbolHash: dataset.symbolHash,
  });
  const receipts: Receipt[] = [];
  const { cutoff } = plan.split;
  for (const [j, window] of batches.entries()) {
    const path = join(root, String(j));
    const symbols = window.symbols.filter(
      (s) => window.activeFrom[s] < window.end,
    );
    // Do not execute a discovery decision on the evaluation period, even for
    // positions whose natural exit lies beyond the boundary.
    const period =
      variant.kind === 'probe' ? { ...window, end: cutoff } : window;
    const progress = (time: number) => {
      const space = statfsSync(dir);
      if (space.bavail * space.bsize < 2 * 1024 ** 3)
        throw Error('Insufficient disk reserve');
      save(join(dir, 'progress.json'), {
        at: Date.now(),
        strategy: experiment.name,
        stage,
        batch: j + 1,
        batches: batches.length,
        from: window.start,
        through: time,
        end: period.end,
        symbols: symbols.length,
      });
    };
    if (existsSync(path + '.json')) {
      const receipt = read<Receipt>(path + '.json');
      assert.equal(receipt.key, key);
      assert.deepEqual(receipt.symbols, symbols);
      await verifyPart(path, receipt, true);
      receipts.push(receipt);
      continue;
    }
    for (const s of window.symbols)
      for (const m of [15, 60]) {
        assert.equal(
          await sha256File(join(tape, 'candles', String(m), s + '.bin')),
          dataset.digests[m + '/' + s],
        );
      }
    progress(window.start);
    const rows = await replayBatch({
      dir,
      market,
      dataset,
      experiment,
      deps,
      hookReason: plan.missedHook?.startsWith(experiment.name + ':')
        ? plan.missedHook.split(':')[1]
        : undefined,
      window: period,
      variant,
      progress,
    });
    const dev = rows.filter(
      (s) => s.time < cutoff && (!s.fill || s.fill.known < cutoff),
    );
    const sealed = rows.filter(
      (s) => s.time >= cutoff || (!!s.fill && s.fill.known >= cutoff),
    );
    assert.equal(dev.length + sealed.length, rows.length);
    writePart(path + '.dev.gz', dev);
    writePart(path + '.sealed.gz', sealed);
    const receipt: Receipt = {
      key,
      dev: await sha256File(path + '.dev.gz'),
      sealed: await sha256File(path + '.sealed.gz'),
      symbols,
      censored: sealed.filter((r) => r.time < cutoff).length,
    };
    freeze(path + '.json', receipt);
    receipts.push(receipt);
    console.log(
      new Date().toISOString(),
      experiment.name,
      stage,
      j + 1,
      '/',
      batches.length,
      'OK',
    );
  }
  assert.deepEqual(
    receipts.flatMap((r) => r.symbols).sort(),
    [...dataset.window.symbols].sort(),
  );
  freeze(join(root, 'complete.json'), { key, receipts });
}
