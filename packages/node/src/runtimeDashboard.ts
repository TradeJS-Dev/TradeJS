import { runWithConcurrency } from '@tradejs/core/async';
import { getRuntimeStorageDayKeys } from '@tradejs/core/time';
import { logger } from '@tradejs/infra/logger';
import { loadRuntimeDeploymentCompositionEvents } from '@tradejs/infra/runtimeDeploymentEvents';
import {
  listTradingAccounts,
  resolveTradingAccount,
} from '@tradejs/infra/tradingAccounts';
import {
  getData,
  getHashJsonValues,
  getKeys,
  redisKeys,
} from '@tradejs/infra/redis';
import type {
  Connector,
  RuntimeTradeRecord,
  Interval,
  RuntimeDeployment,
  RuntimeDeploymentCompositionEvent,
  RuntimeSourceStrategySummary,
  RuntimeStrategiesResponse,
  RuntimeStrategyRevisionChange,
  RuntimeStrategyTradeView,
  StrategyConfig,
  RuntimeStrategyControlState,
  RuntimeStrategySelection,
} from '@tradejs/types';
import { getConnectorCreatorByProvider } from './connectorsRegistry';
import {
  buildRuntimeStrategyAnalytics,
  isRuntimeTradeRecord,
  selectTradesForWindow,
  toRuntimeTradeView,
  buildRuntimeStrategyIdentityKey,
} from '@tradejs/core/runtimeTrades';
import {
  isRuntimeTradeInConnectorScope,
  syncRuntimeTrades,
} from './runtimeTradeSync';
import { buildExchangeFallbackRuntimeTrades } from './runtimeTrades';
import {
  listRuntimeDeployments,
  loadResolvedRuntimeStrategies,
} from './runtimeStrategies';

const DEFAULT_PROVIDER = 'bybit';
const DEFAULT_HOURS = 168;
const MIN_HOURS = 6;
const MAX_HOURS = 24 * 365;
const BYBIT_MAX_TIME_RANGE_MS = 7 * 24 * 60 * 60 * 1000 - 1_000;
// Keep longer windows within the previous 90-day peak of 13 weekly requests per endpoint.
const EXCHANGE_RANGE_CONCURRENCY = 13;
const EXCHANGE_REQUEST_TIMEOUT_MS = 15_000;
const ENABLED_BOOLEAN_ENV_VALUES = new Set(['1', 'true', 'yes', 'on']);

const getSignalsDaemonExecution = (deploymentId: string) => {
  const deploymentIds = String(process.env.SIGNALS_DAEMON_DEPLOYMENT_ID ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  const managedByDaemon = deploymentIds.includes(deploymentId);
  const configuredMakeOrders = process.env.SIGNALS_DAEMON_MAKE_ORDERS ?? 'true';

  return {
    runtimeMode: managedByDaemon ? ('CRON' as const) : null,
    makeOrders:
      managedByDaemon &&
      ENABLED_BOOLEAN_ENV_VALUES.has(configuredMakeOrders.toLowerCase()),
  };
};

interface RuntimeDashboardStrategyIdentity {
  strategyName: string;
  strategyModule: string;
  strategyPackage: string;
  strategyPackageVersion: string;
  configId: string;
  portfolioConfigId?: string;
  interval: Interval;
  universe: 'crypto' | 'tradfi';
  accountId?: string;
  accountLabel?: string;
  deploymentId: string;
  deploymentLabel: string;
  generation?: string;
  policyProfileId?: string;
  strategyRevision: string;
  controlState: RuntimeStrategyControlState;
  enabled: boolean;
  config: StrategyConfig;
  connected: boolean;
  selection?: RuntimeStrategySelection;
}

const groupRuntimeTradesByIdentity = (
  trades: RuntimeTradeRecord[],
  identities: Map<string, RuntimeDashboardStrategyIdentity>,
) => {
  const grouped = new Map<string, RuntimeTradeRecord[]>();
  const entries = [...identities.entries()];
  for (const trade of trades) {
    const matches = entries.filter(([, identity]) => {
      if (trade.universe && trade.universe !== identity.universe) {
        return false;
      }
      if (trade.runtimeConfigId?.startsWith('portfolio:')) {
        return (
          trade.runtimeConfigId === identity.portfolioConfigId &&
          trade.deploymentId === identity.deploymentId &&
          !!trade.accountId &&
          trade.accountId === identity.accountId
        );
      }
      if (trade.deploymentId && trade.deploymentId !== identity.deploymentId) {
        return false;
      }
      if (trade.accountId && trade.accountId !== identity.accountId) {
        return false;
      }
      // Exchange-recovered trades have no interval; scope must still match uniquely.
      return (
        trade.strategy === identity.strategyName &&
        (trade.interval == null ||
          String(trade.interval) === String(identity.interval))
      );
    });
    if (matches.length !== 1) continue;
    const [runtimeKey] = matches[0];
    const bucket = grouped.get(runtimeKey) ?? [];
    bucket.push(trade);
    grouped.set(runtimeKey, bucket);
  }
  return grouped;
};

const summarizeRuntimeSources = (orders: RuntimeStrategyTradeView[]) => {
  const groups = new Map<string, RuntimeSourceStrategySummary>();
  for (const { sourceStrategy, status, pnl } of orders) {
    if (!sourceStrategy) continue;
    const group = groups.get(sourceStrategy) ?? {
      name: sourceStrategy,
      trades: 0,
      active: 0,
      closedPnl: 0,
    };
    group.trades += 1;
    if (status === 'active') group.active += 1;
    if (status === 'closed') group.closedPnl += pnl ?? 0;
    groups.set(sourceStrategy, group);
  }
  return [...groups.values()].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
};

const coerceHours = (value: string | number | null | undefined) => {
  const parsed = Number(value ?? Number.NaN);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_HOURS;
  }

  return Math.min(MAX_HOURS, Math.max(MIN_HOURS, Math.trunc(parsed)));
};

const resolveConnectorCreatorByProvider = async (
  provider: string,
  projectRoot: string,
) =>
  (await getConnectorCreatorByProvider(provider, projectRoot)) ??
  (await getConnectorCreatorByProvider(DEFAULT_PROVIDER, projectRoot)) ??
  null;

const resolveConnectorAccountId = async ({
  userName,
  provider,
}: {
  userName: string;
  provider: string;
}) =>
  (
    await resolveTradingAccount({
      userName,
      provider,
      universe: 'crypto',
    })
  )?.id;

const loadRuntimeConnectorScopes = async ({
  userName,
  provider,
  connectorCreator,
  runtimeDeployments,
}: {
  userName: string;
  provider: string;
  connectorCreator: NonNullable<
    Awaited<ReturnType<typeof resolveConnectorCreatorByProvider>>
  >;
  runtimeDeployments: RuntimeDeployment[];
}) => {
  const providerDeployments = runtimeDeployments.filter(
    (deployment) => deployment.provider === provider,
  );

  if (!providerDeployments.length) {
    const accountId = await resolveConnectorAccountId({ userName, provider });
    return [
      {
        connector: await connectorCreator({
          userName,
          accountId,
          universe: 'crypto',
        }),
        strategyNames: [
          ...new Set(
            runtimeDeployments.flatMap((deployment) =>
              deployment.strategies.map(({ strategyName }) => strategyName),
            ),
          ),
        ],
      },
    ];
  }

  return Promise.all(
    providerDeployments.map(async (deployment) => ({
      connector: await connectorCreator({
        userName,
        accountId: deployment.accountId,
        deploymentId: deployment.id,
        universe: 'crypto',
      }),
      strategyNames: deployment.strategies.map(
        ({ strategyName }) => strategyName,
      ),
    })),
  );
};

const loadRuntimeTrades = async (
  userName: string,
  {
    startTime,
    endTime,
  }: {
    startTime: number;
    endTime: number;
  },
): Promise<RuntimeTradeRecord[]> => {
  const filterByWindow = (trade: RuntimeTradeRecord) =>
    trade.entryTimestamp >= startTime ||
    (typeof trade.exitTimestamp === 'number' &&
      trade.exitTimestamp >= startTime);
  const dayKeys = getRuntimeStorageDayKeys(startTime, endTime);
  const [bucketTradeGroups, legacyKeys] = await Promise.all([
    Promise.all(
      dayKeys.map((dayKey) =>
        getHashJsonValues<RuntimeTradeRecord>(
          redisKeys.runtimeTradeBucket(userName, dayKey),
        ),
      ),
    ),
    getKeys(redisKeys.runtimeTrades(userName)),
  ]);
  const legacyTradeKeys = legacyKeys.filter(
    (key) => !key.startsWith(redisKeys.runtimeTradeBuckets(userName)),
  );
  const legacyTrades = await Promise.all(
    legacyTradeKeys.map((key) => getData(key, null)),
  );
  const dedupedTrades = new Map<string, RuntimeTradeRecord>();

  for (const trade of [...legacyTrades, ...bucketTradeGroups.flat()]) {
    if (!isRuntimeTradeRecord(trade)) {
      continue;
    }
    const existing = dedupedTrades.get(trade.orderId);
    if (
      !existing ||
      (trade.lastSyncedAt ?? Number.NEGATIVE_INFINITY) >=
        (existing.lastSyncedAt ?? Number.NEGATIVE_INFINITY)
    ) {
      dedupedTrades.set(trade.orderId, trade);
    }
  }

  return [...dedupedTrades.values()]
    .filter(filterByWindow)
    .sort((left, right) => left.entryTimestamp - right.entryTimestamp);
};

const buildStrategyRevisionChanges = ({
  events,
  strategyName,
  startTime,
  endTime,
}: {
  events: RuntimeDeploymentCompositionEvent[];
  strategyName: string;
  startTime: number;
  endTime: number;
}) => {
  const changes: RuntimeStrategyRevisionChange[] = [];
  let previousStrategy:
    | RuntimeDeploymentCompositionEvent['strategies'][number]
    | undefined;
  let wasPresent = false;

  for (const event of [...events].sort(
    (left, right) =>
      left.observedAt - right.observedAt ||
      left.eventId.localeCompare(right.eventId),
  )) {
    const strategy = event.strategies.find(
      (item) => item.strategyName === strategyName,
    );
    if (!strategy) {
      wasPresent = false;
      continue;
    }
    if (
      (!wasPresent ||
        strategy.strategyRevision !== previousStrategy?.strategyRevision) &&
      event.observedAt >= startTime &&
      event.observedAt <= endTime
    ) {
      const strategyPackageChanged = Boolean(
        previousStrategy?.strategyPackage &&
          previousStrategy.strategyPackageVersion &&
          strategy.strategyPackage &&
          strategy.strategyPackageVersion &&
          (strategy.strategyPackage !== previousStrategy.strategyPackage ||
            strategy.strategyPackageVersion !==
              previousStrategy.strategyPackageVersion),
      );
      changes.push({
        timestamp: event.observedAt,
        strategyRevision: strategy.strategyRevision,
        kind: strategyPackageChanged ? 'strategy_package' : 'other',
      });
    }
    previousStrategy = strategy;
    wasPresent = true;
  }

  return changes;
};

type ExchangeTimeRange = { startTime: number; endTime: number };

const loadExchangeRanges = async <T>(
  startTime: number,
  endTime: number,
  load: (range: ExchangeTimeRange) => Promise<T[]>,
) => {
  const ranges: ExchangeTimeRange[] = [];
  let cursor = startTime;

  while (cursor < endTime) {
    const rangeEnd = Math.min(endTime, cursor + BYBIT_MAX_TIME_RANGE_MS);
    ranges.push({ startTime: cursor, endTime: rangeEnd });
    cursor = rangeEnd + 1;
  }

  const results: T[][] = [];
  await runWithConcurrency(
    ranges,
    Math.min(ranges.length, EXCHANGE_RANGE_CONCURRENCY),
    async (range, index) => {
      results[index] = (await load(range)) ?? [];
    },
  );
  return results.flat();
};

const loadExchangeRange = async <T>({
  label,
  startTime,
  endTime,
  load,
  errors,
}: {
  label: string;
  startTime: number;
  endTime: number;
  load: () => Promise<T[]>;
  errors?: string[];
}) => {
  try {
    return await Promise.race([
      load(),
      new Promise<T[]>((_, reject) => {
        setTimeout(
          () =>
            reject(
              new Error(
                `${label} timed out for ${new Date(startTime).toISOString()} - ${new Date(endTime).toISOString()}`,
              ),
            ),
          EXCHANGE_REQUEST_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    errors?.push(`${label}: ${message}`);
    logger.warn('strategies runtime: %s failed: %s', label, message);
    return [];
  }
};

const loadActiveRuntimeOrderIds = async (userName: string) => {
  const keys = await getKeys(redisKeys.runtimeActiveTrades(userName));
  const refs = await Promise.all(keys.map((key) => getData(key, null)));

  return new Set(
    refs
      .map((ref) =>
        typeof ref?.orderId === 'string' && ref.orderId.trim()
          ? ref.orderId.trim()
          : null,
      )
      .filter((value): value is string => Boolean(value)),
  );
};

const loadClosedPnlRows = async ({
  connector,
  startTime,
  endTime,
  errors,
}: {
  connector: Connector;
  startTime: number;
  endTime: number;
  errors?: string[];
}) => {
  if (typeof connector.getClosedPnl !== 'function') {
    return [];
  }

  try {
    const rows = await loadExchangeRanges(startTime, endTime, (range) =>
      loadExchangeRange({
        label: 'getClosedPnl',
        ...range,
        errors,
        load: () =>
          connector.getClosedPnl?.({
            ...range,
            limit: 100,
          }) ?? Promise.resolve([]),
      }),
    );

    return rows.sort((left, right) => left.closedAt - right.closedAt);
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    errors?.push(`getClosedPnl: ${message}`);
    logger.warn('strategies runtime: getClosedPnl failed: %s', message);
    return [];
  }
};

const loadExchangeEntryRows = async ({
  connector,
  startTime,
  endTime,
  errors,
}: {
  connector: Connector;
  startTime: number;
  endTime: number;
  errors?: string[];
}) => {
  if (typeof connector.getEntryExecutions !== 'function') {
    return [];
  }

  try {
    const rows = await loadExchangeRanges(startTime, endTime, (range) =>
      loadExchangeRange({
        label: 'getEntryExecutions',
        ...range,
        errors,
        load: () =>
          connector.getEntryExecutions?.({
            ...range,
            limit: 100,
          }) ?? Promise.resolve([]),
      }),
    );

    return rows.sort(
      (left, right) => left.entryTimestamp - right.entryTimestamp,
    );
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    errors?.push(`getEntryExecutions: ${message}`);
    logger.warn('strategies runtime: getEntryExecutions failed: %s', message);
    return [];
  }
};

const loadOpenPositions = async (
  connector: Connector,
  errors?: string[],
): Promise<{
  positions: Awaited<ReturnType<NonNullable<Connector['getOpenPositionPnl']>>>;
  reliable: boolean;
}> => {
  if (typeof connector.getOpenPositionPnl !== 'function') {
    return { positions: [], reliable: false };
  }

  try {
    return {
      positions: await connector.getOpenPositionPnl(),
      reliable: true,
    };
  } catch (error) {
    const message = (error as Error)?.message || String(error);
    errors?.push(`getOpenPositionPnl: ${message}`);
    logger.warn('strategies runtime: getOpenPositionPnl failed: %s', message);
    return { positions: [], reliable: false };
  }
};

export interface RuntimeDashboardQuery {
  userName: string;
  provider?: string | null;
  hours?: string | number | null;
  now?: number;
  projectRoot?: string;
}

export const loadRuntimeDashboard = async ({
  userName,
  provider: requestedProvider,
  hours: requestedHours,
  now,
  projectRoot: requestedProjectRoot,
}: RuntimeDashboardQuery): Promise<RuntimeStrategiesResponse> => {
  const provider = requestedProvider?.trim() || DEFAULT_PROVIDER;
  const hours = coerceHours(requestedHours);
  const endTime = now ?? Date.now();
  const startTime = endTime - hours * 60 * 60 * 1000;
  const projectRoot =
    requestedProjectRoot?.trim() ||
    String(process.env.PROJECT_CWD || process.cwd()).trim() ||
    process.cwd();
  const exchangeErrors: string[] = [];
  const connectorCreator = await resolveConnectorCreatorByProvider(
    provider,
    projectRoot,
  );

  if (!connectorCreator) {
    throw new Error(`No connector available for provider "${provider}"`);
  }

  const [runtimeTrades, activeOrderIds, runtimeDeployments, tradingAccounts] =
    await Promise.all([
      loadRuntimeTrades(userName, { startTime, endTime }),
      loadActiveRuntimeOrderIds(userName),
      listRuntimeDeployments({ userName, projectRoot }),
      listTradingAccounts(userName),
    ]);
  const connectorScopes = await loadRuntimeConnectorScopes({
    userName,
    provider,
    connectorCreator,
    runtimeDeployments,
  });
  const exchangeScopes = await Promise.all(
    connectorScopes.map(async ({ connector, strategyNames }) => {
      const [closedPnlRows, entryRows, openPositionsSnapshot] =
        await Promise.all([
          loadClosedPnlRows({
            connector,
            startTime,
            endTime,
            errors: exchangeErrors,
          }),
          loadExchangeEntryRows({
            connector,
            startTime,
            endTime,
            errors: exchangeErrors,
          }),
          loadOpenPositions(connector, exchangeErrors),
        ]);

      return {
        connector,
        strategyNames,
        closedPnlRows,
        entryRows,
        openPositionsSnapshot,
      };
    }),
  );
  const relevantTrades = selectTradesForWindow(
    runtimeTrades,
    startTime,
    activeOrderIds,
  );
  const claimedOrderIds = new Set<string>();
  const syncedConnectorTrades: RuntimeTradeRecord[] = [];

  for (const {
    connector,
    closedPnlRows,
    openPositionsSnapshot,
  } of exchangeScopes) {
    const scopeTrades = relevantTrades.filter(
      (trade) =>
        !claimedOrderIds.has(trade.orderId) &&
        isRuntimeTradeInConnectorScope(trade, connector),
    );
    scopeTrades.forEach((trade) => claimedOrderIds.add(trade.orderId));
    syncedConnectorTrades.push(
      ...(await syncRuntimeTrades({
        userName,
        connector,
        trades: scopeTrades,
        endTime,
        openPositions: openPositionsSnapshot.positions,
        openPositionsReliable: openPositionsSnapshot.reliable,
        closedPnlRows,
      })),
    );
  }
  const unsyncedTrades = relevantTrades.filter(
    (trade) => !claimedOrderIds.has(trade.orderId),
  );
  const syncedTrades = [...unsyncedTrades, ...syncedConnectorTrades];
  const fallbackTrades: RuntimeTradeRecord[] = [];

  for (const {
    connector,
    strategyNames,
    entryRows,
    closedPnlRows,
    openPositionsSnapshot,
  } of exchangeScopes) {
    fallbackTrades.push(
      ...buildExchangeFallbackRuntimeTrades({
        entryRows,
        closedPnlRows,
        openPositions: openPositionsSnapshot.positions,
        strategyNames,
        existingTrades: [...syncedTrades, ...fallbackTrades],
        endTime,
        scope: {
          accountId: connector.accountId,
          deploymentId: connector.deploymentId,
          universe: connector.universe,
        },
      }),
    );
  }
  const allTrades = [...syncedTrades, ...fallbackTrades].filter(
    isRuntimeTradeRecord,
  );
  const accountsById = new Map(
    tradingAccounts.map((account) => [account.id, account]),
  );
  const [resolvedStrategyEntries, deploymentEventEntries] = await Promise.all([
    Promise.all(
      runtimeDeployments.map(
        async (deployment) =>
          [
            deployment.id,
            await loadResolvedRuntimeStrategies({
              userName,
              projectRoot,
              deploymentId: deployment.id,
            }),
          ] as const,
      ),
    ),
    Promise.all(
      runtimeDeployments.map(
        async (deployment) =>
          [
            deployment.id,
            await loadRuntimeDeploymentCompositionEvents(
              userName,
              deployment.id,
            ),
          ] as const,
      ),
    ),
  ]);
  const resolvedStrategiesByDeployment = new Map(resolvedStrategyEntries);
  const deploymentEventsById = new Map(deploymentEventEntries);
  const identityByKey = new Map<string, RuntimeDashboardStrategyIdentity>();
  for (const deployment of runtimeDeployments) {
    for (const resolvedStrategy of resolvedStrategiesByDeployment.get(
      deployment.id,
    ) ?? []) {
      const strategyUniverse = resolvedStrategy.universe;
      const strategyInterval = resolvedStrategy.interval;
      const strategyConfigId = resolvedStrategy.strategyRevision;
      const strategyPolicyProfileId =
        typeof resolvedStrategy.strategyConfig.POLICY_PROFILE_ID === 'string'
          ? resolvedStrategy.strategyConfig.POLICY_PROFILE_ID
          : undefined;
      const runtimeKey = buildRuntimeStrategyIdentityKey({
        strategyName: resolvedStrategy.strategyName,
        configId: strategyConfigId,
        universe: strategyUniverse,
        accountId: deployment.accountId,
        deploymentId: deployment.id,
        policyProfileId: strategyPolicyProfileId,
      });
      identityByKey.set(runtimeKey, {
        strategyName: resolvedStrategy.strategyName,
        strategyModule: resolvedStrategy.strategyModule,
        strategyPackage: resolvedStrategy.strategyPackage,
        strategyPackageVersion: resolvedStrategy.strategyPackageVersion,
        configId: strategyConfigId,
        ...(resolvedStrategy.portfolioEntry
          ? {
              portfolioConfigId: `portfolio:${resolvedStrategy.portfolioEntry.manifest.name}`,
            }
          : {}),
        strategyRevision: resolvedStrategy.strategyRevision,
        controlState: resolvedStrategy.controlState,
        interval: strategyInterval,
        universe: strategyUniverse,
        accountId: deployment.accountId,
        accountLabel: accountsById.get(deployment.accountId)?.label,
        deploymentId: deployment.id,
        deploymentLabel: deployment.label,
        ...(resolvedStrategy.generation
          ? { generation: resolvedStrategy.generation }
          : {}),
        policyProfileId: strategyPolicyProfileId,
        enabled: resolvedStrategy.controlState !== 'entries_paused',
        config: resolvedStrategy.sourceStrategyConfig,
        connected: deployment.enabled,
        ...(resolvedStrategy.selection
          ? { selection: resolvedStrategy.selection }
          : {}),
      });
    }
  }
  const tradesByRuntimeKey = groupRuntimeTradesByIdentity(
    allTrades,
    identityByKey,
  );
  const strategies = await Promise.all(
    [...identityByKey.entries()].map(async ([runtimeKey, identity]) => {
      const { strategyName } = identity;
      const strategyTrades = (tradesByRuntimeKey.get(runtimeKey) ?? []).sort(
        (left, right) => right.entryTimestamp - left.entryTimestamp,
      );
      const toOrder = (
        trade: RuntimeTradeRecord,
      ): RuntimeStrategyTradeView => ({
        ...toRuntimeTradeView(trade, endTime),
        ...(identity.portfolioConfigId === trade.runtimeConfigId &&
        identity.portfolioConfigId
          ? { sourceStrategy: trade.strategy }
          : {}),
      });
      const orders = strategyTrades
        .sort((left, right) => {
          const leftDate = left.exitTimestamp ?? left.entryTimestamp;
          const rightDate = right.exitTimestamp ?? right.entryTimestamp;

          return rightDate - leftDate;
        })
        .map(toOrder);
      const analytics = buildRuntimeStrategyAnalytics({
        trades: strategyTrades,
        startTime,
        endTime,
      });
      const committedStrategyConfig = identity.config;
      const daemonExecution = getSignalsDaemonExecution(identity.deploymentId);

      return {
        runtimeKey,
        strategyName,
        strategyModule: identity.strategyModule,
        strategyPackage: identity.strategyPackage,
        strategyPackageVersion: identity.strategyPackageVersion,
        configId: identity.configId,
        strategyRevision: identity.strategyRevision,
        ...(identity.generation ? { generation: identity.generation } : {}),
        controlState: identity.controlState,
        interval: identity.interval,
        universe: identity.universe,
        accountId: identity.accountId,
        accountLabel: identity.accountLabel,
        deploymentId: identity.deploymentId,
        deploymentLabel: identity.deploymentLabel,
        ...(identity.selection ? { selection: identity.selection } : {}),
        policyProfileId: identity.policyProfileId,
        ...daemonExecution,
        connected: identity.connected,
        enabled: identity.enabled,
        config: committedStrategyConfig,
        symbols: [...new Set(strategyTrades.map((trade) => trade.symbol))],
        stat: analytics.stat,
        summary: analytics.summary,
        orderLog: analytics.orderLog,
        revisionChanges: buildStrategyRevisionChanges({
          events: deploymentEventsById.get(identity.deploymentId) ?? [],
          strategyName,
          startTime,
          endTime,
        }),
        recentTrades: orders.slice(0, 8),
        orders,
        ...(identity.portfolioConfigId
          ? { sourceStrategies: summarizeRuntimeSources(orders) }
          : {}),
      };
    }),
  );

  strategies.sort((left, right) => {
    if (left.stat.netProfit !== right.stat.netProfit) {
      return right.stat.netProfit - left.stat.netProfit;
    }
    if (left.summary.totalPnl !== right.summary.totalPnl) {
      return right.summary.totalPnl - left.summary.totalPnl;
    }
    if (left.connected !== right.connected) {
      return left.connected ? -1 : 1;
    }
    return left.strategyName.localeCompare(right.strategyName);
  });

  const response: RuntimeStrategiesResponse = {
    provider,
    hours,
    generatedAt: endTime,
    dataSources: {
      localTrades: syncedTrades.length,
      exchangeFallbackTrades: fallbackTrades.length,
      exchangeErrors: [...new Set(exchangeErrors)].sort(),
    },
    strategies,
  };

  return response;
};
