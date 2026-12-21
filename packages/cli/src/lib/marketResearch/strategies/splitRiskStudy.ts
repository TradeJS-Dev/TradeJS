import assert from 'node:assert/strict';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import { sha256File, sha256Json } from '../../coreResearch/io';
import {
  freeze,
  read,
  readPart,
  verifyPart,
  type Receipt,
  type Plan,
} from './artifacts';
import {
  matches,
  type AdmissionScope,
  type Observation,
  type Predicate,
  type Variant,
} from './features';
import { replayBatch, replayBatches } from './replay';
import { recoveryReview } from './recoveryReview';
import { RiskReplay, type SizedObservation } from './riskReplay';
import { development, ruleGrid, type Split } from './strategyRuleSearch';
import { identity, measures } from './strategyValidation';
import type { StrategyDataset } from './strategyDataset';

type Admission = Extract<Variant, { kind: 'admit' }>;
export const budgets = [10, 2, 3, 4, 5] as const;
export function refineEntry(
  rows: Observation[],
  rule: Admission,
  split: Split,
) {
  const trades = rows.filter((r) => r.fill);
  assert.ok(
    trades.every((r) => development(r, split) && !r.fill?.forced),
    'Expected mature development trades',
  );
  const normal = trades.filter((r) => !r.recovered);
  const extra = trades.filter((r) => r.recovered);
  const reference = measures(trades, split).windows.development.ALL;
  const gain = extra.reduce((n, r) => n + r.fill!.net, 0);
  const assess = (predicate: Predicate) => {
    const chosen = extra.filter((r) => matches([predicate], r.features));
    const blocks = [0, 0, 0];
    for (const r of chosen)
      blocks[
        Math.floor((3 * (r.time - split.start)) / (split.cutoff - split.start))
      ] += r.fill!.net;
    const moments = new Set(chosen.map((r) => r.time)).size;
    const delta = blocks.reduce((a, b) => a + b, 0);
    const metrics = measures([...normal, ...chosen], split).windows.development
      .ALL;
    const dd = metrics.realizedMaxDrawdown;
    const eligible =
      moments >= 25 &&
      chosen.length < extra.length &&
      blocks.every((x) => x > 0) &&
      delta >= (gain * 2) / 3 &&
      dd < reference.realizedMaxDrawdown;
    return { predicate, blocks, moments, delta, dd, eligible };
  };
  const evaluated = Array.from(ruleGrid())
    .filter((a) => a.length === 1)
    .map((a) => assess(a[0]));
  const pool = evaluated
    .filter((x) => x.eligible)
    .sort((a, b) => a.dd - b.dd || b.delta - a.delta);
  const chosen = pool[0];
  return {
    reference,
    gain,
    evaluated,
    eligible: pool.length,
    chosen: chosen ?? null,
    variant: chosen
      ? { kind: 'admit' as const, where: [...rule.where, chosen.predicate] }
      : null,
  };
}

async function sourceRows(
  root: string,
  plan: Plan,
  i: number,
  variant: Variant,
  includeTest: boolean,
) {
  const path = join(root, variant.kind === 'control' ? 'control' : 'candidate');
  const receipt = read<{ key: string; receipts: Receipt[] }>(
    join(path, 'complete.json'),
  );
  assert.equal(receipt.key, sha256Json([plan, i, variant]));
  const rows: Observation[] = [];
  assert.ok(receipt.receipts.length > 0);
  const covered = receipt.receipts.flatMap((r) => r.symbols).sort();
  const dataset = read<StrategyDataset>(join(root, '../../tape/dataset.json'));
  assert.deepEqual(
    covered,
    [...dataset.window.symbols].sort(),
    'Incomplete control or trial',
  );
  for (const [j, r] of receipt.receipts.entries()) {
    assert.equal(r.key, receipt.key);
    const file = join(path, String(j));
    await verifyPart(file, r, includeTest);
    const dev = readPart(file + '.dev.gz');
    assert.ok(
      dev.every(
        (t) =>
          t.time < plan.split.cutoff && (!t.fill || development(t, plan.split)),
      ),
    );
    rows.push(...dev);
    if (includeTest) rows.push(...readPart(file + '.sealed.gz'));
  }
  return rows;
}

function identical(actual: Observation[], expected: Observation[]) {
  const view = (rows: Observation[]) =>
    rows
      .filter((r) => r.fill)
      .map((r) => [
        identity(r),
        r.stop,
        r.fill!.entry,
        r.fill!.exit,
        r.fill!.price,
        r.fill!.qty,
        r.fill!.net,
        !!r.recovered,
      ])
      .sort();
  assert.deepEqual(
    view(actual),
    view(expected),
    'Parent execution did not reproduce',
  );
}

// A symbol can first diverge from the original independent strategy only
// at a previously refused, matching signal. Include unfilled decisions too.
export function possibleAdmissionSymbols(
  control: Observation[],
  rule: Admission,
) {
  return new Set(
    control
      .filter(
        (r) =>
          !r.approved &&
          !r.hardBlock &&
          (!rule.scope || rule.scope.side === r.side) &&
          matches(rule.where, r.features),
      )
      .map((r) => r.symbol),
  );
}

export async function splitRiskStudy(
  dir: string,
  deps: string,
  i: number,
  refine: boolean,
  scope?: AdmissionScope,
) {
  assert.ok(
    process.cwd() === process.env.PROJECT_CWD &&
      process.env.TRADEJS_TIMESCALE_READ_ONLY === 'true',
  );
  const input = join(dir, 'input');
  const plan = read<Plan>(join(input, 'plan.json'));
  const original = read<Plan>(join(input, 'control-plan.json'));
  const market = read<BybitMarketSnapshot>(join(input, 'market.json'));
  const universe = read<BybitMarketSnapshot>(join(dir, 'bybit.json'));
  const dataset = read<StrategyDataset>(join(dir, 'tape/dataset.json'));
  const experiment = plan.experiments[i];
  assert.ok(plan.risk === 10 && original.risk === 10 && experiment);
  assert.deepEqual(experiment, original.experiments[i]);
  assert.deepEqual(plan.split, original.split);
  assert.equal(
    await sha256File(join(dir, 'tape/dataset.json')),
    plan.datasetHash,
  );
  assert.equal(plan.datasetHash, original.datasetHash);
  assert.equal(dataset.marketHash, sha256Json(market));
  assert.equal(universe.status, 'Trading');
  assert.equal(universe.contractType, 'LinearPerpetual');
  assert.equal(universe.settleCoin, 'USDT');
  assert.equal(universe.category, 'linear');
  for (const name of [
    'breadth.bin',
    'candles/15/index.json',
    'candles/60/index.json',
  ])
    assert.equal(
      await sha256File(join(dir, 'tape', name)),
      dataset.digests[name],
    );
  const use = new Set<string>();
  for (const x of universe.instruments) {
    const before = market.instruments.find((t) => t.symbol === x.symbol);
    if (
      !before &&
      x.listedAt >= plan.split.end &&
      !dataset.window.symbols.includes(x.symbol)
    ) {
      use.add(x.symbol);
      continue;
    }
    assert.ok(
      before && before.listedAt === x.listedAt && x.symbol.endsWith('USDT'),
    );
    assert.equal(before.lotSizeFilter.qtyStep, x.lotSizeFilter.qtyStep);
    assert.equal(before.lotSizeFilter.minOrderQty, x.lotSizeFilter.minOrderQty);
    use.add(x.symbol);
  }
  assert.ok(
    use.size === universe.instruments.length &&
      use.has('BTCUSDT') &&
      use.has('ETHUSDT'),
  );
  const folder = i + '-' + experiment.name,
    root = join(input, folder),
    out = join(dir, folder);
  mkdirSync(out, { recursive: true });
  const selection = read<{ variant: Admission }>(join(root, 'selection.json'));
  const wide = selection.variant;
  assert.equal(wide.kind, 'admit');
  if (scope) {
    assert.ok(
      !refine &&
        ['LONG', 'SHORT'].includes(scope.side) &&
        typeof scope.pattern === 'string' &&
        /^[A-Za-z0-9]+$/.test(scope.pattern),
    );
  }
  const dev = (await sourceRows(root, plan, i, wide, false)).filter((r) =>
    use.has(r.symbol),
  );
  const narrow = refine ? refineEntry(dev, wide, plan.split) : null;
  freeze(join(out, 'selection.json'), {
    wide,
    narrow,
    ...(scope ? { scope } : {}),
    budgets,
    source: sha256Json(plan),
    market: sha256Json(universe),
    symbols: dataset.window.symbols.filter((s) => use.has(s)).length,
  });
  console.log('frozen', folder, narrow?.chosen);
  const parent = (await sourceRows(root, plan, i, wide, true)).filter((r) =>
    use.has(r.symbol),
  );
  const base = (
    await sourceRows(root, original, i, { kind: 'control' }, true)
  ).filter((r) => use.has(r.symbol));
  freeze(join(out, 'baseline.json'), measures(base, plan.split));
  const trades = (scope ? base : parent).filter((r) => r.fill);
  const repro = new Set(trades.filter((r) => r.recovered).map((r) => r.symbol));
  const byBudget = new Map<number, SizedObservation[]>();
  const variants: [string, Admission | null | undefined][] = scope
    ? [['scoped', { ...wide, scope }]]
    : [
        ['wide', wide],
        ['narrow', narrow?.variant],
      ];
  for (const [label, variant] of variants) {
    if (!variant) continue;
    // Independent strategies have no shared capacity. The earliest different
    // order must be a recovered decision. Reuse unchanged symbol paths.
    const touched = variant.scope
      ? possibleAdmissionSymbols(base, variant)
      : label === 'wide'
        ? repro
        : new Set(
            parent
              .filter((r) => r.recovered && !matches(variant.where, r.features))
              .map((r) => r.symbol),
          );
    const symbols = dataset.window.symbols.filter((s) => touched.has(s));
    assert.equal(symbols.length, touched.size);
    if (variant.scope) {
      assert.ok(symbols.length, 'No matching rejected signals');
      freeze(join(out, 'scope.json'), { variant, symbols });
    }
    const batches = replayBatches({ ...dataset.window, symbols }, false, 32);
    const all = new Map<number, SizedObservation[]>();
    for (const b of budgets)
      all.set(
        b,
        (byBudget.get(b) ?? trades).filter((r) => !touched.has(r.symbol)),
      );
    for (const [j, window] of batches.entries()) {
      const key = sha256Json([
        plan,
        i,
        window,
        variant,
        budgets,
        universe.observedAt,
        await sha256File(__filename),
      ]);
      const file = join(out, label + '-' + j + '.json');
      if (!existsSync(file)) {
        for (const s of window.symbols)
          for (const m of [15, 60])
            assert.equal(
              await sha256File(
                join(dir, 'tape/candles', String(m), s + '.bin'),
              ),
              dataset.digests[m + '/' + s],
            );
        const riskReplay = new RiskReplay();
        const observed = await replayBatch({
          dir,
          market,
          dataset,
          experiment,
          deps,
          window,
          variant,
          riskReplay,
        });
        if (variant.scope)
          for (const row of observed) {
            if (row.recovered)
              assert.ok(
                row.fill &&
                  row.side === variant.scope.side &&
                  !row.approved &&
                  !row.hardBlock &&
                  matches(variant.where, row.features),
                'Unexpected scoped admission',
              );
          }
        if (label === 'wide')
          identical(
            observed,
            trades.filter(
              (r) =>
                window.symbols.includes(r.symbol) &&
                window.activeFrom[r.symbol] < window.end,
            ),
          );
        const fills: Record<number, SizedObservation[]> = {};
        for (const b of budgets) fills[b] = await riskReplay.run(b);
        freeze(file, { key, fills });
      }
      const result = read<{
        key: string;
        fills: Record<number, SizedObservation[]>;
      }>(file);
      assert.equal(result.key, key);
      for (const b of budgets) all.get(b)!.push(...result.fills[b]);
      console.log(
        new Date().toISOString(),
        folder,
        label,
        j + 1,
        '/',
        batches.length,
      );
    }
    for (const b of budgets) {
      const orders = all.get(b)!;
      if (label === 'wide') byBudget.set(b, orders);
      if (label === 'wide' && b === 10) identical(orders, trades);
      if (variant.scope) {
        for (const row of orders)
          if (row.recovered)
            assert.ok(
              row.pattern === variant.scope.pattern &&
                row.side === variant.scope.side &&
                row.fill?.requested === b,
              'Wrong recovery scope',
            );
      }
      const stats = measures(orders, plan.split);
      freeze(join(out, label + '-' + b + 'usdt-review.json'), {
        full: recoveryReview(orders),
        test: recoveryReview(orders.filter((t) => t.time >= plan.split.cutoff)),
      });
      freeze(join(out, label + '-' + b + 'usdt.json'), stats);
      console.log(
        label,
        b,
        stats.windows.test.ALL.pnl,
        stats.windows.test.ALL.realizedMaxDrawdown,
      );
    }
  }
}
