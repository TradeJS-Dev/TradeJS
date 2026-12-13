import { validDataIdentity } from '@tradejs/core/config';
import { isDeepStrictEqual } from 'node:util';
import type {
  AssetClass,
  Interval,
  MarketUniverse,
  RuntimeDeployment,
  RuntimeLineage,
  RuntimeStrategySelection,
  RuntimeStrategyControlState,
  StrategyConfig,
} from '@tradejs/types';
import {
  getRuntimeDeployment,
  loadResolvedRuntimeStrategies,
} from '../runtimeStrategies';

export type RuntimeEvidenceStrategySnapshot = {
  dataInputs?: RuntimeLineage['dataInputs'];
  strategyName: string;
  strategyRevision: string;
  enabled: boolean;
  controlState: RuntimeStrategyControlState;
  interval: Interval;
  universe: MarketUniverse;
  accountId?: string;
  strategyPackage: string;
  strategyPackageVersion: string;
  strategyDependencyVersions: Record<string, string>;
  runtimePackageVersion: string;
  strategyConfig: StrategyConfig;
  selection?: RuntimeStrategySelection;
};

export type RuntimeEvidenceDeploymentSnapshot = {
  schemaVersion: 2 | 3;
  id: string;
  deploymentCompositionId: string;
  label: string;
  connectorName: string;
  provider: string;
  accountId: string;
  enabled: boolean;
  assetClasses?: AssetClass[];
  tickers?: string[];
  strategies: RuntimeEvidenceStrategySnapshot[];
};

type RuntimeEvidenceLineageScope = {
  strategy: string;
  symbol: string;
  deploymentId?: string;
  accountId?: string;
  lineage?: RuntimeLineage;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value != null && typeof value === 'object' && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

const isPackageVersionMap = (value: unknown): value is Record<string, string> =>
  isRecord(value) &&
  Object.keys(value).length > 0 &&
  Object.entries(value).every(
    ([name, version]) =>
      name.startsWith('@tradejs/') && isNonEmptyString(version),
  );

const INTERVALS = new Set([
  '1',
  '3',
  '5',
  '15',
  '30',
  '60',
  '120',
  '240',
  '360',
  '720',
  'D',
  'W',
  'M',
]);

const UNIVERSES = new Set(['crypto', 'tradfi']);

const isRuntimeStrategySelection = (
  value: unknown,
): value is RuntimeStrategySelection =>
  value === undefined ||
  (isRecord(value) &&
    Object.keys(value).length === 1 &&
    Object.keys(value).every((key) => key === 'tickers') &&
    Array.isArray(value.tickers) &&
    value.tickers.length > 0 &&
    value.tickers.every((ticker) => isNonEmptyString(ticker)));

const samePackageVersions = (
  left: Record<string, string> | undefined,
  right: Record<string, string> | undefined,
) => {
  if (!left || !right) return false;
  const leftEntries = Object.entries(left).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const rightEntries = Object.entries(right).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify(leftEntries) === JSON.stringify(rightEntries);
};

export const runtimeLineageMatchesStrategySnapshot = ({
  lineage,
  deployment,
  strategy,
}: {
  lineage: RuntimeLineage | undefined;
  deployment: RuntimeEvidenceDeploymentSnapshot;
  strategy: RuntimeEvidenceStrategySnapshot;
}) =>
  lineage?.schemaVersion === (deployment.schemaVersion === 3 ? 4 : 3) &&
  validDataIdentity(
    lineage.strategyRevision,
    lineage.deploymentCompositionId,
    lineage.dataInputs,
  ) &&
  isDeepStrictEqual(lineage.dataInputs, strategy.dataInputs) &&
  lineage.strategyRevision === strategy.strategyRevision &&
  lineage.deploymentCompositionId === deployment.deploymentCompositionId &&
  lineage.strategyPackageVersion === strategy.strategyPackageVersion &&
  lineage.runtimePackageVersion === strategy.runtimePackageVersion &&
  samePackageVersions(
    lineage.strategyDependencyVersions,
    strategy.strategyDependencyVersions,
  );

export const parseRuntimeEvidenceDeploymentSnapshot = (
  value: unknown,
): RuntimeEvidenceDeploymentSnapshot => {
  if (
    !isRecord(value) ||
    value.schemaVersion !==
      (String(value.deploymentCompositionId).startsWith('dc2:') ? 3 : 2) ||
    !isNonEmptyString(value.id) ||
    !isNonEmptyString(value.deploymentCompositionId) ||
    !/^dc[12]:[a-f0-9]{16}$/.test(value.deploymentCompositionId) ||
    !isNonEmptyString(value.label) ||
    !isNonEmptyString(value.connectorName) ||
    !isNonEmptyString(value.provider) ||
    !isNonEmptyString(value.accountId) ||
    typeof value.enabled !== 'boolean' ||
    !Array.isArray(value.strategies)
  ) {
    throw new Error(
      'Runtime evidence deployment snapshot is missing or invalid',
    );
  }

  const strategies = value.strategies.map((candidate) => {
    if (
      !isRecord(candidate) ||
      !isNonEmptyString(candidate.strategyName) ||
      !isNonEmptyString(candidate.strategyRevision) ||
      !validDataIdentity(
        candidate.strategyRevision,
        value.deploymentCompositionId,
        candidate.dataInputs,
      ) ||
      typeof candidate.enabled !== 'boolean' ||
      !['active', 'entries_paused'].includes(String(candidate.controlState)) ||
      !INTERVALS.has(String(candidate.interval)) ||
      !UNIVERSES.has(String(candidate.universe)) ||
      !isNonEmptyString(candidate.strategyPackage) ||
      !isNonEmptyString(candidate.strategyPackageVersion) ||
      !isPackageVersionMap(candidate.strategyDependencyVersions) ||
      !isNonEmptyString(candidate.runtimePackageVersion) ||
      !isRecord(candidate.strategyConfig) ||
      !isRuntimeStrategySelection(candidate.selection)
    ) {
      throw new Error(
        'Runtime evidence deployment strategy snapshot is invalid',
      );
    }
    if (
      String(candidate.strategyConfig.INTERVAL) !==
        String(candidate.interval) ||
      String(candidate.strategyConfig.UNIVERSE) !== String(candidate.universe)
    ) {
      throw new Error(
        `Runtime evidence strategy config does not match its scope: ${candidate.strategyName}`,
      );
    }
    if (
      candidate.accountId != null &&
      (!isNonEmptyString(candidate.accountId) ||
        candidate.accountId !== value.accountId)
    ) {
      throw new Error(
        `Runtime evidence strategy account does not match deployment: ${candidate.strategyName}`,
      );
    }
    return candidate as unknown as RuntimeEvidenceStrategySnapshot;
  });

  if (
    value.schemaVersion === 3 &&
    !strategies.some((s) => s.dataInputs?.length)
  )
    throw Error('Missing provider bindings in deployment');
  const identities = new Set<string>();
  for (const strategy of strategies) {
    if (identities.has(strategy.strategyName)) {
      throw new Error(
        `Duplicate runtime evidence strategy: ${strategy.strategyName}`,
      );
    }
    identities.add(strategy.strategyName);
  }

  return {
    ...(value as unknown as RuntimeEvidenceDeploymentSnapshot),
    strategies,
  };
};

export const activeRuntimeEvidenceStrategies = (
  deployment: RuntimeEvidenceDeploymentSnapshot,
) =>
  deployment.enabled
    ? deployment.strategies.filter((strategy) => strategy.enabled)
    : [];

const unwrapRuntimeEvidenceRows = (
  value: unknown,
  field: string,
): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : [])
    .map((candidate) => {
      const record = isRecord(candidate) ? candidate : null;
      const nested = record && isRecord(record[field]) ? record[field] : null;
      return nested ?? record;
    })
    .filter((record): record is Record<string, unknown> => record != null);

export const assertCurrentRuntimeEvidenceArtifact = (artifact: unknown) => {
  if (!isRecord(artifact) || artifact.reportType !== 'runtime-evidence') {
    throw new Error('Invalid runtime evidence artifact');
  }
  const deployment = parseRuntimeEvidenceDeploymentSnapshot(
    artifact.deployment,
  );
  const activeStrategies = activeRuntimeEvidenceStrategies(deployment);
  if (activeStrategies.length === 0) {
    throw new Error('Runtime evidence deployment has no enabled strategies');
  }
  const runtime = isRecord(artifact.runtime) ? artifact.runtime : null;
  if (!runtime) {
    throw new Error('Runtime evidence payload is missing');
  }
  if ('strategyConfigs' in runtime) {
    throw new Error(
      'Runtime evidence payload contains removed strategyConfigs data',
    );
  }
  if ('evaluationStatsBuckets' in runtime) {
    throw new Error(
      'Runtime evidence payload contains removed lineage-less evaluationStatsBuckets data',
    );
  }
  const rowFields = [
    'trades',
    'signals',
    'evaluations',
    'lineageScopes',
  ] as const;
  for (const field of rowFields) {
    if (!Array.isArray(runtime[field])) {
      throw new Error(`Runtime evidence payload ${field} must be an array`);
    }
  }

  const snapshots = new Map(
    activeStrategies.map((strategy) => [strategy.strategyName, strategy]),
  );
  const assertRows = (
    label: string,
    rows: Record<string, unknown>[],
    lineageField: 'runtimeLineage' | 'lineage',
  ) => {
    for (const row of rows) {
      const strategyName = String(row.strategy ?? '').trim();
      const strategy = snapshots.get(strategyName);
      if (
        !strategy ||
        row.deploymentId !== deployment.id ||
        row.accountId !== deployment.accountId ||
        !runtimeLineageMatchesStrategySnapshot({
          lineage: isRecord(row[lineageField])
            ? (row[lineageField] as unknown as RuntimeLineage)
            : undefined,
          deployment,
          strategy,
        })
      ) {
        throw new Error(
          `Runtime evidence ${label} row is outside the current embedded deployment lineage`,
        );
      }
    }
  };

  assertRows(
    'trade',
    unwrapRuntimeEvidenceRows(runtime.trades, 'trade'),
    'runtimeLineage',
  );
  assertRows(
    'signal',
    unwrapRuntimeEvidenceRows(runtime.signals, 'signal'),
    'runtimeLineage',
  );
  assertRows(
    'evaluation',
    unwrapRuntimeEvidenceRows(runtime.evaluations, 'evaluation'),
    'runtimeLineage',
  );
  assertRows(
    'lineage scope',
    unwrapRuntimeEvidenceRows(runtime.lineageScopes, 'lineageScope'),
    'lineage',
  );
  return deployment;
};

export const resolveRuntimeEvidenceTickerUniverse = ({
  deployment,
  lineageScopes,
  fallbackTickers,
}: {
  deployment: RuntimeEvidenceDeploymentSnapshot;
  lineageScopes: RuntimeEvidenceLineageScope[];
  fallbackTickers?: string[];
}): RuntimeEvidenceDeploymentSnapshot => {
  const declaredTickers = deployment.tickers?.filter(isNonEmptyString) ?? [];
  if (declaredTickers.length > 0) {
    return {
      ...deployment,
      tickers: [
        ...new Set(declaredTickers.map((ticker) => ticker.trim())),
      ].sort(),
    };
  }

  const activeStrategies = activeRuntimeEvidenceStrategies(deployment);
  if (
    activeStrategies.length > 0 &&
    activeStrategies.every((strategy) => strategy.selection?.tickers?.length)
  ) {
    return {
      ...deployment,
      tickers: [
        ...new Set(
          activeStrategies.flatMap(
            (strategy) => strategy.selection?.tickers ?? [],
          ),
        ),
      ].sort(),
    };
  }

  const strategiesByName = new Map(
    activeStrategies.map((strategy) => [strategy.strategyName, strategy]),
  );
  const tickers = new Set<string>();
  for (const scope of lineageScopes) {
    const strategy = strategiesByName.get(scope.strategy);
    if (
      !strategy ||
      scope.deploymentId !== deployment.id ||
      scope.accountId !== deployment.accountId ||
      !isNonEmptyString(scope.symbol) ||
      !runtimeLineageMatchesStrategySnapshot({
        lineage: scope.lineage,
        deployment,
        strategy,
      })
    ) {
      continue;
    }
    tickers.add(scope.symbol.trim());
  }
  if (tickers.size === 0) {
    const verifiedFallbackTickers =
      fallbackTickers?.filter(isNonEmptyString) ?? [];
    if (verifiedFallbackTickers.length > 0) {
      return {
        ...deployment,
        tickers: [
          ...new Set(verifiedFallbackTickers.map((ticker) => ticker.trim())),
        ].sort(),
      };
    }
    throw new Error(
      'Runtime evidence has no immutable ticker universe for the embedded deployment composition',
    );
  }

  return { ...deployment, tickers: [...tickers].sort() };
};

export const runtimeDeploymentFromEvidence = (
  deployment: RuntimeEvidenceDeploymentSnapshot,
): RuntimeDeployment => ({
  id: deployment.id,
  deploymentCompositionId: deployment.deploymentCompositionId,
  label: deployment.label,
  connectorName: deployment.connectorName,
  provider: deployment.provider,
  accountId: deployment.accountId,
  enabled: deployment.enabled,
  strategies: deployment.strategies.map(
    ({ strategyName, strategyRevision, enabled, controlState, selection }) => ({
      strategyName,
      strategyRevision,
      enabled,
      controlState,
      ...(selection ? { selection } : {}),
    }),
  ),
  ...(deployment.assetClasses
    ? { assetClasses: [...deployment.assetClasses] }
    : {}),
  ...(deployment.tickers ? { tickers: [...deployment.tickers] } : {}),
});

export const resolveRuntimeEvidenceDeploymentSnapshot = async ({
  userName,
  projectRoot,
  deploymentId,
}: {
  userName: string;
  projectRoot: string;
  deploymentId: string;
}): Promise<RuntimeEvidenceDeploymentSnapshot> => {
  const [deployment, strategies] = await Promise.all([
    getRuntimeDeployment({ userName, projectRoot, deploymentId }),
    loadResolvedRuntimeStrategies({ userName, projectRoot, deploymentId }),
  ]);
  if (!deployment) {
    throw new Error(`Runtime deployment not found: ${deploymentId}`);
  }

  return {
    schemaVersion: deployment.deploymentCompositionId.startsWith('dc2:')
      ? 3
      : 2,
    id: deployment.id,
    deploymentCompositionId: deployment.deploymentCompositionId,
    label: deployment.label,
    connectorName: deployment.connectorName,
    provider: deployment.provider,
    accountId: deployment.accountId,
    enabled: deployment.enabled,
    strategies: strategies.map(
      ({
        strategyName,
        strategyRevision,
        enabled,
        controlState,
        interval,
        universe,
        accountId,
        strategyPackage,
        strategyPackageVersion,
        strategyDependencyVersions,
        runtimePackageVersion,
        strategyConfig,
        dataInputs,
        selection,
      }) => ({
        strategyName,
        strategyRevision,
        enabled,
        controlState,
        interval,
        universe,
        ...(accountId ? { accountId } : {}),
        strategyPackage,
        strategyPackageVersion,
        strategyDependencyVersions,
        runtimePackageVersion,
        strategyConfig,
        ...(dataInputs ? { dataInputs } : {}),
        ...(selection ? { selection } : {}),
      }),
    ),
    ...(deployment.assetClasses
      ? { assetClasses: [...deployment.assetClasses] }
      : {}),
    ...(deployment.tickers ? { tickers: [...deployment.tickers] } : {}),
  };
};
