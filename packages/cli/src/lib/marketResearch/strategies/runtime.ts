import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BybitMarketSnapshot } from '@tradejs/connectors';
import type {
  PortfolioStrategyEntry,
  RegisteredStrategyEntry,
  StrategyConfig,
  InstrumentDescriptor,
} from '@tradejs/types';
import { sha256Json } from '../../coreResearch/io';

interface Declaration {
  strategyName: string;
  strategyPackage: string;
  strategyPackageVersion: string;
  runtimePackageVersion: string;
  strategyRevision: string;
  strategyConfig: StrategyConfig;
  enabled: boolean;
  controlState: string;
  deploymentCompositionId: string;
  accountId: string;
}
interface Binding {
  deploymentId: string;
  accountId: string;
  deploymentCompositionId: string;
  strategies: Declaration[];
  verification: {
    fresh: boolean;
    report: {
      userName: string;
      ok: boolean;
      accountId: string;
      deploymentId: string;
      deploymentCompositionId: string;
      verification: {
        ok: boolean;
        strategies: Pick<
          Declaration,
          'strategyName' | 'strategyRevision' | 'controlState'
        >[];
      };
      runtimePackageManifest: {
        manifest: { packages: Record<string, string> };
      };
    };
  };
}
export interface RuntimeSnapshot {
  resource: string;
  userName: string;
  deployments: Binding[];
}
export type Experiment = {
  name: string;
  packageName: string;
  config: StrategyConfig;
  packages: Record<string, string>;
  sources: {
    deployment: string;
    account: string;
    composition: string;
    revision: string;
  }[];
};
export function activeExperiments(snapshot: RuntimeSnapshot, risk: number) {
  assert.ok(Number.isFinite(risk) && risk > 0);
  const found = new Map<string, Experiment>();
  for (const d of snapshot.deployments) {
    const v = d.verification.report;
    assert.ok(
      d.verification.fresh &&
        v.ok &&
        v.verification.ok &&
        v.userName === snapshot.userName &&
        d.accountId === v.accountId &&
        d.deploymentId === v.deploymentId &&
        d.deploymentCompositionId === v.deploymentCompositionId,
      'Stale or mismatched deployment',
    );
    const packages = v.runtimePackageManifest.manifest.packages;
    for (const s of d.strategies) {
      assert.ok(
        s.accountId === d.accountId &&
          s.deploymentCompositionId === d.deploymentCompositionId &&
          v.verification.strategies.some(
            (x) =>
              x.strategyName === s.strategyName &&
              x.strategyRevision === s.strategyRevision &&
              x.controlState === s.controlState,
          ),
        'Unverified strategy',
      );
      if (!s.enabled || s.controlState !== 'active') continue;
      assert.match(s.strategyPackage, /^@tradejs\/strategy-[a-z0-9-]+$/);
      assert.match(s.strategyName, /^[A-Za-z0-9]+$/);
      assert.equal(packages[s.strategyPackage], s.strategyPackageVersion);
      assert.equal(packages['@tradejs/node'], s.runtimePackageVersion);
      const config = { ...s.strategyConfig, MAX_LOSS_VALUE: risk };
      const key = sha256Json([
        s.strategyName,
        s.strategyPackage,
        config,
        packages,
      ]);
      const exp: Experiment = found.get(key) ?? {
        name: s.strategyName,
        config,
        packages,
        packageName: s.strategyPackage,
        sources: [],
      };
      exp.sources.push({
        deployment: d.deploymentId,
        account: d.accountId,
        composition: d.deploymentCompositionId,
        revision: s.strategyRevision,
      });
      found.set(key, exp);
    }
  }
  assert.ok(found.size, 'No active strategies');
  return [...found.values()];
}

export function asPortfolio(
  entry: RegisteredStrategyEntry,
  config: StrategyConfig,
  size: number,
): PortfolioStrategyEntry {
  if (entry.kind === 'portfolio') return entry;
  return {
    kind: 'portfolio',
    manifest: entry.manifest,
    defaults: entry.defaults,
    parseConfig: entry.parseConfig,
    execution: { feeRate: 0.00055, slippageBps: 2, maxPositions: size },
    confirmEntry() {
      return null;
    },
    resolveChildren: () => [{ entry, config }],
    selectEntries: (batch) => ({
      ranked: batch.candidates.filter((c) => c.gate.approved).map((c) => c.id),
      pending: [],
    }),
  };
}
export function resolveExperiment(
  exp: Experiment,
  dependencyRoot: string,
  size: number,
) {
  for (const [id, version] of Object.entries(exp.packages)) {
    assert.match(id, /^@tradejs\/[a-z0-9-]+$/);
    const pkg = JSON.parse(
      readFileSync(
        join(dependencyRoot, 'node_modules', id, 'package.json'),
        'utf8',
      ),
    );
    assert.equal(pkg.version, version, id);
  }
  const entries: RegisteredStrategyEntry[] = createRequire(
    join(dependencyRoot, 'package.json'),
  )(exp.packageName).strategyEntries;
  const module = entries.find((x) => x.manifest.name === exp.name);
  assert.ok(module, exp.name);
  const config = module.parseConfig({
    ...exp.config,
    ...(module.kind === 'portfolio'
      ? {}
      : { ENV: 'PARITY', MAKE_ORDERS: true }),
  });
  const entry = asPortfolio(module, config, size);
  const children = entry.resolveChildren(config);
  for (const c of children) {
    assert.ok(
      c.config.AI_ENABLED !== true || c.config.AI_MODE === 'gate',
      'External AI not supported',
    );
    assert.equal(c.config.MAX_LOSS_VALUE, exp.config.MAX_LOSS_VALUE);
  }
  return {
    config,
    entry,
    portfolio: module.kind === 'portfolio',
    children: children.map((c) => ({
      name: c.entry.manifest.name,
      config: c.config,
    })),
  };
}
export function marketInstruments(market: BybitMarketSnapshot) {
  const descriptors: Record<string, InstrumentDescriptor> = {};
  for (const a of market.instruments) {
    descriptors[a.symbol] = {
      provider: 'bybit',
      symbol: a.symbol,
      kind: 'perpetual',
      assetClass: 'crypto',
      universe: 'crypto',
      status: 'trading',
      quoteAsset: 'USDT',
      settleAsset: 'USDT',
      venueMetadata: {
        category: 'linear',
        symbolType: a.symbolType,
        contractType: market.contractType,
        fundingInterval: a.fundingIntervalMinutes,
        maxLeverage: Number(a.leverageFilter.maxLeverage),
        qtyStep: Number(a.lotSizeFilter.qtyStep),
        minOrderQty: Number(a.lotSizeFilter.minOrderQty),
        minNotionalValue: Number(a.lotSizeFilter.minNotionalValue),
        tickSize: Number(a.priceFilter.tickSize),
      },
    };
  }
  return descriptors;
}
