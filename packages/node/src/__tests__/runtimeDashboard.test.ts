const mockListRuntimeDeployments = jest.fn();
const mockLoadResolvedRuntimeStrategies = jest.fn();
const mockListTradingAccounts = jest.fn();
const mockResolveTradingAccount = jest.fn();
const mockGetAvailableStrategyNames = jest.fn();
const mockGetConnectorCreatorByProvider = jest.fn();
const mockGetData = jest.fn();
const mockGetHashJsonValues = jest.fn();
const mockGetKeys = jest.fn();
const mockSyncRuntimeTrades = jest.fn();
const mockLoadRuntimeDeploymentCompositionEvents = jest.fn();

jest.mock('../runtimeStrategies', () => ({
  listRuntimeDeployments: (...args: unknown[]) =>
    mockListRuntimeDeployments(...args),
  loadResolvedRuntimeStrategies: (...args: unknown[]) =>
    mockLoadResolvedRuntimeStrategies(...args),
}));

jest.mock('@tradejs/infra/tradingAccounts', () => ({
  listTradingAccounts: (...args: unknown[]) => mockListTradingAccounts(...args),
  resolveTradingAccount: (...args: unknown[]) =>
    mockResolveTradingAccount(...args),
}));

jest.mock('@tradejs/infra/runtimeDeploymentEvents', () => ({
  loadRuntimeDeploymentCompositionEvents: (...args: unknown[]) =>
    mockLoadRuntimeDeploymentCompositionEvents(...args),
}));

jest.mock('../strategies', () => ({
  getAvailableStrategyNames: (...args: unknown[]) =>
    mockGetAvailableStrategyNames(...args),
}));

jest.mock('../connectorsRegistry', () => ({
  getConnectorCreatorByProvider: (...args: unknown[]) =>
    mockGetConnectorCreatorByProvider(...args),
}));

jest.mock('@tradejs/infra/redis', () => ({
  getData: (...args: unknown[]) => mockGetData(...args),
  getHashJsonValues: (...args: unknown[]) => mockGetHashJsonValues(...args),
  getKeys: (...args: unknown[]) => mockGetKeys(...args),
  redisKeys: {
    runtimeTradeBucket: (userName: string, dayKey: string) =>
      `runtime-trades:${userName}:${dayKey}`,
    runtimeTradeBuckets: (userName: string) =>
      `runtime-trades:${userName}:days:`,
    runtimeTrades: (userName: string) => `runtime-trades:${userName}`,
    runtimeActiveTrades: (userName: string) =>
      `runtime-active-trades:${userName}`,
    runtimeLineageScopeBucket: (userName: string, dayKey: string) =>
      `runtime-lineage:${userName}:${dayKey}`,
  },
}));

jest.mock('../runtimeTradeSync', () => ({
  ...jest.requireActual('../runtimeTradeSync'),
  syncRuntimeTrades: (...args: unknown[]) => mockSyncRuntimeTrades(...args),
}));

jest.mock('@tradejs/infra/logger', () => ({
  logger: {
    warn: (...args: unknown[]) => args,
  },
}));

import { loadRuntimeDashboard } from '../runtimeDashboard';
describe('runtime dashboard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListRuntimeDeployments.mockResolvedValue([
      {
        id: 'trendline-forward',
        deploymentCompositionId: 'dc1:2222222222222222',
        label: 'TrendLine forward',
        connectorName: 'bybit',
        provider: 'bybit',
        accountId: 'crypto-main',
        enabled: true,
        strategies: [
          {
            strategyName: 'TrendLine',
            strategyRevision: 'sr1:2222222222222222',
            enabled: true,
            controlState: 'active',
          },
        ],
      },
    ]);
    mockLoadResolvedRuntimeStrategies.mockResolvedValue([
      {
        strategyName: 'TrendLine',
        strategyModule: '@tradejs/strategy-trend-line-forward',
        strategyPackage: '@tradejs/strategy-trend-line-forward',
        strategyPackageVersion: '3.0.4',
        strategyRevision: 'sr1:2222222222222222',
        deploymentCompositionId: 'dc1:2222222222222222',
        generation: 'forward',
        enabled: true,
        controlState: 'active',
        interval: '15',
        universe: 'crypto',
        accountId: 'crypto-main',
        sourceStrategyConfig: {
          INTERVAL: '15',
          UNIVERSE: 'crypto',
          POLICY_PROFILE_ID: 'crypto',
        },
        strategyConfig: {
          INTERVAL: '15',
          UNIVERSE: 'crypto',
          POLICY_PROFILE_ID: 'crypto',
        },
      },
    ]);
    mockListTradingAccounts.mockResolvedValue([
      { id: 'crypto-main', label: 'Crypto main' },
    ]);
    mockResolveTradingAccount.mockResolvedValue({ id: 'crypto-main' });
    mockGetAvailableStrategyNames.mockResolvedValue([]);
    mockGetData.mockResolvedValue(null);
    mockGetHashJsonValues.mockResolvedValue([]);
    mockGetKeys.mockResolvedValue([]);
    mockLoadRuntimeDeploymentCompositionEvents.mockResolvedValue([]);
    mockSyncRuntimeTrades.mockImplementation(async ({ trades }) => trades);
    mockGetConnectorCreatorByProvider.mockResolvedValue(
      jest.fn(async ({ accountId, deploymentId }) => ({
        universe: 'crypto',
        accountId,
        deploymentId,
      })),
    );
  });

  it.each(['entry', 'closed-pnl'])(
    'includes exchange-recovered losing trades without a recorded interval via %s',
    async (source) => {
      const now = Date.UTC(2026, 9, 8);
      const entryTimestamp = 1788646500000;
      const closedAt = 1788755665964;
      const orderLinkId = 'tjs-dragon-1d4yv--5d49d61599f0';
      const deployment = (await mockListRuntimeDeployments())[0];
      mockListRuntimeDeployments.mockResolvedValue([
        {
          ...deployment,
          strategies: [{ ...deployment.strategies[0], strategyName: 'Dragon' }],
        },
      ]);
      const strategy = (await mockLoadResolvedRuntimeStrategies())[0];
      mockLoadResolvedRuntimeStrategies.mockResolvedValue([
        { ...strategy, strategyName: 'Dragon' },
      ]);
      mockGetConnectorCreatorByProvider.mockResolvedValue(
        jest.fn(async ({ accountId, deploymentId }) => ({
          universe: 'crypto',
          accountId,
          deploymentId,
          getEntryExecutions: jest.fn(async ({ startTime, endTime }) =>
            source === 'entry' &&
            startTime <= entryTimestamp &&
            entryTimestamp <= endTime
              ? [
                  {
                    orderLinkId,
                    orderId: 'exchange-entry-id',
                    symbol: 'KAVAUSDT',
                    direction: 'SHORT',
                    qty: 368,
                    entryPrice: 0.05119,
                    entryTimestamp,
                  },
                ]
              : [],
          ),
          getClosedPnl: jest.fn(async ({ startTime, endTime }) =>
            startTime <= closedAt && closedAt <= endTime
              ? [
                  {
                    orderLinkId,
                    orderId: 'exchange-close-id',
                    symbol: 'KAVAUSDT',
                    direction: 'SHORT',
                    qty: 368,
                    entryPrice: 0.05119,
                    exitPrice: 0.05381,
                    entryTimestamp,
                    closedAt,
                    closedPnl: -1.05490699,
                  },
                ]
              : [],
          ),
        })),
      );
      const response = await loadRuntimeDashboard({
        userName: 'root',
        provider: 'bybit',
        hours: 24 * 60,
        now,
        projectRoot: '/project',
      });
      expect(response.dataSources?.exchangeFallbackTrades).toBe(1);
      expect(response.strategies[0]).toMatchObject({
        strategyName: 'Dragon',
        summary: { totalTrades: 1, closedTrades: 1 },
        stat: { orders: 1, netProfit: -1.05 },
        orders: [
          expect.objectContaining({ symbol: 'KAVAUSDT', pnl: -1.05490699 }),
        ],
      });
    },
  );

  it.each([
    [180, 180],
    [365, 365],
    [366, 365],
  ])(
    'loads %i days of runtime history up to one year',
    async (days, expectedDays) => {
      const now = Date.UTC(2026, 11, 26);
      let pending = 0;
      let peak = 0;
      const getClosedPnl = jest.fn(async () => {
        pending += 1;
        peak = Math.max(peak, pending);
        await Promise.resolve();
        pending -= 1;
        return [];
      });
      mockGetConnectorCreatorByProvider.mockResolvedValue(async () => ({
        universe: 'crypto',
        getClosedPnl,
      }));

      const response = await loadRuntimeDashboard({
        userName: 'root',
        hours: String(days * 24),
        now,
      });

      expect(response.hours).toBe(expectedDays * 24);
      expect(peak).toBeLessThanOrEqual(13);
      expect(getClosedPnl).toHaveBeenCalledTimes(Math.ceil(expectedDays / 7));
      expect(getClosedPnl).toHaveBeenCalledWith(
        expect.objectContaining({ startTime: now - expectedDays * 86_400_000 }),
      );
      expect(getClosedPnl).toHaveBeenCalledWith(
        expect.objectContaining({ endTime: now }),
      );
    },
  );

  it('builds the complete dashboard read model through one interface', async () => {
    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: ' bybit ',
      hours: 2,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(mockGetConnectorCreatorByProvider).toHaveBeenCalledWith(
      'bybit',
      '/project',
    );
    expect(response).toMatchObject({
      provider: 'bybit',
      hours: 6,
      generatedAt: 1_700_000_000_000,
      dataSources: {
        localTrades: 0,
        exchangeFallbackTrades: 0,
        exchangeErrors: [],
      },
      strategies: [
        {
          strategyName: 'TrendLine',
          strategyModule: '@tradejs/strategy-trend-line-forward',
          strategyPackage: '@tradejs/strategy-trend-line-forward',
          strategyPackageVersion: '3.0.4',
          configId: 'sr1:2222222222222222',
          strategyRevision: 'sr1:2222222222222222',
          generation: 'forward',
          interval: '15',
          universe: 'crypto',
          accountId: 'crypto-main',
          accountLabel: 'Crypto main',
          deploymentLabel: 'TrendLine forward',
          connected: true,
          enabled: true,
          config: {
            INTERVAL: '15',
            UNIVERSE: 'crypto',
            POLICY_PROFILE_ID: 'crypto',
          },
          symbols: [],
          orders: [],
        },
      ],
    });
  });

  it('keeps runtime-mode parser defaults out of the committed strategy config view', async () => {
    const previousDeploymentIds = process.env.SIGNALS_DAEMON_DEPLOYMENT_ID;
    const previousMakeOrders = process.env.SIGNALS_DAEMON_MAKE_ORDERS;
    process.env.SIGNALS_DAEMON_DEPLOYMENT_ID = 'trendline-forward';
    delete process.env.SIGNALS_DAEMON_MAKE_ORDERS;
    mockLoadResolvedRuntimeStrategies.mockResolvedValueOnce([
      {
        strategyName: 'TrendLine',
        strategyModule: '@tradejs/strategy-trend-line-forward',
        strategyPackage: '@tradejs/strategy-trend-line-forward',
        strategyPackageVersion: '3.0.4',
        strategyRevision: 'sr1:2222222222222222',
        deploymentCompositionId: 'dc1:2222222222222222',
        generation: 'forward',
        enabled: true,
        controlState: 'active',
        interval: '15',
        universe: 'crypto',
        accountId: 'crypto-main',
        sourceStrategyConfig: {
          INTERVAL: '15',
          UNIVERSE: 'crypto',
          POLICY_PROFILE_ID: 'crypto',
        },
        strategyConfig: {
          ENV: 'BACKTEST',
          MAKE_ORDERS: true,
          INTERVAL: '15',
          UNIVERSE: 'crypto',
          POLICY_PROFILE_ID: 'crypto',
        },
      },
    ]);

    try {
      const response = await loadRuntimeDashboard({
        userName: 'root',
        provider: 'bybit',
        hours: 6,
        now: 1_700_000_000_000,
        projectRoot: '/project',
      });

      expect(response.strategies[0]?.config).toEqual({
        INTERVAL: '15',
        UNIVERSE: 'crypto',
        POLICY_PROFILE_ID: 'crypto',
      });
      expect(response.strategies[0]).toMatchObject({
        runtimeMode: 'CRON',
        makeOrders: true,
      });
    } finally {
      if (previousDeploymentIds === undefined) {
        delete process.env.SIGNALS_DAEMON_DEPLOYMENT_ID;
      } else {
        process.env.SIGNALS_DAEMON_DEPLOYMENT_ID = previousDeploymentIds;
      }
      if (previousMakeOrders === undefined) {
        delete process.env.SIGNALS_DAEMON_MAKE_ORDERS;
      } else {
        process.env.SIGNALS_DAEMON_MAKE_ORDERS = previousMakeOrders;
      }
    }
  });

  it('binds the connector before reconciling deployment-scoped trades', async () => {
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'production-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        deploymentId: 'trendline-forward',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 60_000,
        status: 'active',
      },
    ]);

    await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(mockSyncRuntimeTrades).toHaveBeenCalledWith(
      expect.objectContaining({
        connector: expect.objectContaining({
          accountId: 'crypto-main',
          deploymentId: 'trendline-forward',
        }),
        trades: [expect.objectContaining({ orderId: 'production-order' })],
      }),
    );
  });

  it('surfaces an invalid Git-owned runtime declaration', async () => {
    mockLoadResolvedRuntimeStrategies.mockRejectedValue(
      new Error('Invalid runtime strategy declaration: production/TrendLine'),
    );

    await expect(
      loadRuntimeDashboard({
        userName: 'root',
        provider: 'bybit',
        hours: 6,
        now: 1_700_000_000_000,
        projectRoot: '/project',
      }),
    ).rejects.toThrow('Invalid runtime strategy declaration');
  });

  it('fails before reading sources when the connector is unavailable', async () => {
    mockGetConnectorCreatorByProvider.mockResolvedValue(null);

    await expect(
      loadRuntimeDashboard({ userName: 'root', provider: 'missing' }),
    ).rejects.toThrow('No connector available for provider "missing"');
    expect(mockListRuntimeDeployments).not.toHaveBeenCalled();
  });

  it('does not expose local assessment evidence in the runtime response', async () => {
    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(response.strategies[0]).not.toHaveProperty('evidenceTimeline');
    expect(JSON.stringify(response)).not.toContain('/private/evidence');
    expect(
      mockGetHashJsonValues.mock.calls.some(([key]) =>
        String(key).startsWith('runtime-lineage:'),
      ),
    ).toBe(false);
  });

  it('groups revisions only within the deployment and account scope', async () => {
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'old-revision',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:1111111111111111',
        deploymentId: 'trendline-forward',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 120_000,
        exitPrice: 101,
        exitTimestamp: 1_700_000_000_000 - 90_000,
        closedPnl: 1,
        status: 'closed',
      },
      {
        orderId: 'current-revision',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        deploymentId: 'another-deployment',
        policyProfileId: 'another-policy',
        universe: 'tradfi',
        accountId: 'another-account',
        symbol: 'ETHUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 60_000,
        exitPrice: 102,
        exitTimestamp: 1_700_000_000_000 - 30_000,
        closedPnl: 2,
        status: 'closed',
      },
      {
        orderId: 'other-timeframe',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'SOLUSDT',
        interval: '5',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 45_000,
        status: 'active',
      },
      {
        orderId: 'other-strategy',
        strategy: 'DoubleTap',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'XRPUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 30_000,
        status: 'active',
      },
    ]);

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(response.strategies[0]).toMatchObject({
      strategyName: 'TrendLine',
      summary: { totalTrades: 1, closedTrades: 1 },
      symbols: ['BTCUSDT'],
      revisionChanges: [],
    });
  });

  it('attributes portfolio trades to their parent and retains the source strategy across intervals and revisions', async () => {
    const now = 1_700_000_000_000;
    const [deployment] = await mockListRuntimeDeployments();
    const [strategy] = await mockLoadResolvedRuntimeStrategies();
    mockListRuntimeDeployments.mockResolvedValue([
      deployment,
      {
        ...deployment,
        id: 'agent',
        strategies: [{ ...deployment.strategies[0], strategyName: 'Selector' }],
      },
    ]);
    mockLoadResolvedRuntimeStrategies.mockImplementation(
      async ({ deploymentId }) => [
        deploymentId === 'agent'
          ? {
              ...strategy,
              strategyName: 'Selector',
              portfolioEntry: { manifest: { name: 'Selector' } },
            }
          : strategy,
      ],
    );
    const sourceTrade = {
      strategy: 'TrendLine',
      orderId: 'portfolio-closed',
      runtimeConfigId: 'portfolio:Selector',
      strategyRevision: 'sr1:1111111111111111',
      deploymentId: 'agent',
      accountId: 'crypto-main',
      universe: 'crypto',
      interval: '60',
      symbol: 'BTCUSDT',
      direction: 'LONG',
      qty: 1,
      entryPrice: 100,
      entryTimestamp: now - 120_000,
      exitPrice: 103,
      exitTimestamp: now - 30_000,
      closedPnl: 3,
      status: 'closed',
    };
    mockGetHashJsonValues.mockResolvedValue([
      sourceTrade,
      {
        ...sourceTrade,
        orderId: 'portfolio-active',
        strategy: 'DoubleTap',
        interval: '15',
        symbol: 'ETHUSDT',
        entryTimestamp: now - 60_000,
        exitTimestamp: undefined,
        closedPnl: undefined,
        currentPnl: 7,
        status: 'active',
      },
      {
        ...sourceTrade,
        orderId: 'standalone',
        runtimeConfigId: undefined,
        deploymentId: deployment.id,
        interval: '15',
      },
      {
        ...sourceTrade,
        orderId: 'wrong-deployment',
        deploymentId: deployment.id,
        interval: '15',
      },
      {
        ...sourceTrade,
        orderId: 'wrong-account',
        accountId: 'other-account',
      },
      {
        ...sourceTrade,
        orderId: 'missing-scope',
        accountId: undefined,
      },
    ]);

    const { strategies } = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now,
      projectRoot: '/project',
    });

    expect(
      strategies.find(({ deploymentId }) => deploymentId === 'agent'),
    ).toMatchObject({
      summary: { totalTrades: 2, activeTrades: 1, closedTrades: 1 },
      stat: { orders: 1, netProfit: 3 },
      orders: [
        { orderId: 'portfolio-closed', sourceStrategy: 'TrendLine' },
        { orderId: 'portfolio-active', sourceStrategy: 'DoubleTap' },
      ],
      sourceStrategies: [
        { name: 'DoubleTap', trades: 1, active: 1, closedPnl: 0 },
        { name: 'TrendLine', trades: 1, active: 0, closedPnl: 3 },
      ],
    });
    const standalone = strategies.find(
      ({ deploymentId }) => deploymentId === deployment.id,
    );
    expect(standalone).toMatchObject({ orders: [{ orderId: 'standalone' }] });
    expect(standalone).not.toHaveProperty('sourceStrategies');
    expect(standalone?.orders[0]).not.toHaveProperty('sourceStrategy');
  });

  it('aligns strategy revision markers to observed deployment events', async () => {
    const now = 1_700_000_000_000;
    const initialObservedAt = now - 240_000;
    const changedObservedAt = now - 180_000;
    mockListRuntimeDeployments.mockResolvedValue([
      {
        id: 'production',
        deploymentCompositionId: 'dc1:2222222222222222',
        label: 'Production',
        connectorName: 'bybit',
        provider: 'bybit',
        accountId: 'crypto-main',
        enabled: true,
        strategies: [
          {
            strategyName: 'Alpha',
            strategyRevision: 'sr1:aaaaaaaaaaaaaaaa',
            enabled: true,
            controlState: 'active',
          },
          {
            strategyName: 'Beta',
            strategyRevision: 'sr1:bbbbbbbbbbbbbbbb',
            enabled: true,
            controlState: 'active',
          },
        ],
      },
    ]);
    mockLoadResolvedRuntimeStrategies.mockResolvedValue([
      {
        strategyName: 'Alpha',
        strategyModule: '@tradejs/strategy-alpha',
        strategyPackage: '@tradejs/strategy-alpha',
        strategyPackageVersion: '3.0.0',
        strategyRevision: 'sr1:aaaaaaaaaaaaaaaa',
        enabled: true,
        controlState: 'active',
        interval: '15',
        universe: 'crypto',
        accountId: 'crypto-main',
        sourceStrategyConfig: { INTERVAL: '15', UNIVERSE: 'crypto' },
        strategyConfig: { INTERVAL: '15', UNIVERSE: 'crypto' },
      },
      {
        strategyName: 'Beta',
        strategyModule: '@tradejs/strategy-beta',
        strategyPackage: '@tradejs/strategy-beta',
        strategyPackageVersion: '3.0.0',
        strategyRevision: 'sr1:bbbbbbbbbbbbbbbb',
        enabled: true,
        controlState: 'active',
        interval: '15',
        universe: 'crypto',
        accountId: 'crypto-main',
        sourceStrategyConfig: { INTERVAL: '15', UNIVERSE: 'crypto' },
        strategyConfig: { INTERVAL: '15', UNIVERSE: 'crypto' },
      },
    ]);
    mockLoadRuntimeDeploymentCompositionEvents.mockResolvedValue([
      {
        schema: 'tradejs-runtime-deployment-composition-event/v1',
        eventId: 'initial',
        deploymentId: 'production',
        deploymentCompositionId: 'dc1:1111111111111111',
        observedAt: initialObservedAt,
        strategies: [
          {
            strategyName: 'Alpha',
            strategyRevision: 'sr1:1111111111111111',
            strategyPackage: '@tradejs/strategy-alpha',
            strategyPackageVersion: '2.9.0',
          },
          {
            strategyName: 'Beta',
            strategyRevision: 'sr1:2222222222222222',
            strategyPackage: '@tradejs/strategy-beta',
            strategyPackageVersion: '3.0.0',
          },
        ],
      },
      {
        schema: 'tradejs-runtime-deployment-composition-event/v1',
        eventId: 'changed',
        deploymentId: 'production',
        deploymentCompositionId: 'dc1:2222222222222222',
        observedAt: changedObservedAt,
        strategies: [
          {
            strategyName: 'Alpha',
            strategyRevision: 'sr1:aaaaaaaaaaaaaaaa',
            strategyPackage: '@tradejs/strategy-alpha',
            strategyPackageVersion: '3.0.0',
          },
          {
            strategyName: 'Beta',
            strategyRevision: 'sr1:bbbbbbbbbbbbbbbb',
            strategyPackage: '@tradejs/strategy-beta',
            strategyPackageVersion: '3.0.0',
          },
        ],
      },
    ]);
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'alpha-old',
        strategy: 'Alpha',
        strategyRevision: 'sr1:1111111111111111',
        deploymentId: 'production',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: now - 300_000,
        status: 'active',
      },
      {
        orderId: 'alpha-new',
        strategy: 'Alpha',
        strategyRevision: 'sr1:aaaaaaaaaaaaaaaa',
        deploymentId: 'production',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'ETHUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: now - 120_000,
        status: 'active',
      },
      {
        orderId: 'beta-old',
        strategy: 'Beta',
        strategyRevision: 'sr1:2222222222222222',
        deploymentId: 'production',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'SOLUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: now - 270_000,
        status: 'active',
      },
      {
        orderId: 'beta-new',
        strategy: 'Beta',
        strategyRevision: 'sr1:bbbbbbbbbbbbbbbb',
        deploymentId: 'production',
        accountId: 'crypto-main',
        universe: 'crypto',
        symbol: 'XRPUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: now - 60_000,
        status: 'active',
      },
    ]);

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now,
      projectRoot: '/project',
    });

    expect(
      Object.fromEntries(
        response.strategies.map((strategy) => [
          strategy.strategyName,
          strategy.revisionChanges,
        ]),
      ),
    ).toEqual({
      Alpha: [
        {
          timestamp: initialObservedAt,
          strategyRevision: 'sr1:1111111111111111',
          kind: 'other',
        },
        {
          timestamp: changedObservedAt,
          strategyRevision: 'sr1:aaaaaaaaaaaaaaaa',
          kind: 'strategy_package',
        },
      ],
      Beta: [
        {
          timestamp: initialObservedAt,
          strategyRevision: 'sr1:2222222222222222',
          kind: 'other',
        },
        {
          timestamp: changedObservedAt,
          strategyRevision: 'sr1:bbbbbbbbbbbbbbbb',
          kind: 'other',
        },
      ],
    });
  });

  it('returns a revision marker when the strategy has no trades', async () => {
    const now = 1_700_000_000_000;
    const observedAt = now - 60_000;
    mockLoadRuntimeDeploymentCompositionEvents.mockResolvedValue([
      {
        schema: 'tradejs-runtime-deployment-composition-event/v1',
        eventId: 'initial',
        deploymentId: 'trendline-forward',
        deploymentCompositionId: 'dc1:2222222222222222',
        observedAt,
        strategies: [
          {
            strategyName: 'TrendLine',
            strategyRevision: 'sr1:2222222222222222',
            strategyPackage: '@tradejs/strategy-trend-line-forward',
            strategyPackageVersion: '3.0.4',
          },
        ],
      },
    ]);

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now,
      projectRoot: '/project',
    });

    expect(response.strategies[0]).toMatchObject({
      strategyName: 'TrendLine',
      summary: { totalTrades: 0 },
      revisionChanges: [
        {
          timestamp: observedAt,
          strategyRevision: 'sr1:2222222222222222',
          kind: 'other',
        },
      ],
    });
    expect(response.strategies[0].orderLog).toHaveLength(2);
  });

  it('keeps duplicate strategy names isolated across deployments', async () => {
    mockListRuntimeDeployments.mockResolvedValue([
      {
        id: 'trendline-forward',
        deploymentCompositionId: 'dc1:1111111111111111',
        label: 'Forward',
        connectorName: 'bybit',
        provider: 'bybit',
        accountId: 'crypto-forward',
        enabled: true,
        strategies: [
          {
            strategyName: 'TrendLine',
            strategyRevision: 'sr1:1111111111111111',
            enabled: true,
            controlState: 'active',
          },
        ],
      },
      {
        id: 'trendline-scaled',
        deploymentCompositionId: 'dc1:2222222222222222',
        label: 'Scaled',
        connectorName: 'bybit',
        provider: 'bybit',
        accountId: 'crypto-scaled',
        enabled: true,
        strategies: [
          {
            strategyName: 'TrendLine',
            strategyRevision: 'sr1:2222222222222222',
            enabled: true,
            controlState: 'active',
          },
        ],
      },
    ]);
    mockListTradingAccounts.mockResolvedValue([
      { id: 'crypto-forward', label: 'Forward account' },
      { id: 'crypto-scaled', label: 'Scaled account' },
    ]);
    mockLoadResolvedRuntimeStrategies.mockImplementation(
      async ({ deploymentId }: { deploymentId: string }) => [
        {
          strategyName: 'TrendLine',
          strategyModule: `@tradejs/strategy-trend-line-${deploymentId}`,
          strategyPackage: `@tradejs/strategy-trend-line-${deploymentId}`,
          strategyPackageVersion:
            deploymentId === 'trendline-forward' ? '3.1.0' : '3.0.4',
          strategyRevision:
            deploymentId === 'trendline-forward'
              ? 'sr1:1111111111111111'
              : 'sr1:2222222222222222',
          generation:
            deploymentId === 'trendline-forward' ? 'candidate' : 'proven',
          enabled: true,
          controlState: 'active',
          interval: '15',
          universe: 'crypto',
          accountId:
            deploymentId === 'trendline-forward'
              ? 'crypto-forward'
              : 'crypto-scaled',
          sourceStrategyConfig: {
            INTERVAL: '15',
            UNIVERSE: 'crypto',
            MAX_LOSS_VALUE: deploymentId === 'trendline-forward' ? 1 : 10,
          },
          strategyConfig: {
            INTERVAL: '15',
            UNIVERSE: 'crypto',
            MAX_LOSS_VALUE: deploymentId === 'trendline-forward' ? 1 : 10,
          },
        },
      ],
    );
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'forward-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:1111111111111111',
        deploymentId: 'trendline-forward',
        accountId: 'crypto-forward',
        universe: 'crypto',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 120_000,
        status: 'active',
      },
      {
        orderId: 'scaled-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        deploymentId: 'trendline-scaled',
        accountId: 'crypto-scaled',
        universe: 'crypto',
        symbol: 'ETHUSDT',
        interval: '15',
        direction: 'SHORT',
        qty: 1,
        entryPrice: 200,
        entryTimestamp: 1_700_000_000_000 - 60_000,
        status: 'active',
      },
    ]);

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(
      response.strategies.find(
        ({ deploymentId }) => deploymentId === 'trendline-forward',
      ),
    ).toMatchObject({
      deploymentLabel: 'Forward',
      accountLabel: 'Forward account',
      strategyPackageVersion: '3.1.0',
      generation: 'candidate',
      symbols: ['BTCUSDT'],
      summary: { totalTrades: 1 },
    });
    expect(
      response.strategies.find(
        ({ deploymentId }) => deploymentId === 'trendline-scaled',
      ),
    ).toMatchObject({
      deploymentLabel: 'Scaled',
      accountLabel: 'Scaled account',
      strategyPackageVersion: '3.0.4',
      generation: 'proven',
      symbols: ['ETHUSDT'],
      summary: { totalTrades: 1 },
    });
  });

  it('keeps active orders in the card header and orders list but excludes them from the chart and footer stats', async () => {
    const now = 1_700_000_000_000;
    const startTime = now - 6 * 60 * 60 * 1000;
    const exitTimestamp = now - 90_000;
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'closed-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: now - 120_000,
        exitPrice: 112,
        exitTimestamp,
        closedPnl: 12,
        status: 'closed',
      },
      {
        orderId: 'active-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'ETHUSDT',
        interval: '15',
        direction: 'SHORT',
        qty: 1,
        entryPrice: 200,
        entryTimestamp: now - 60_000,
        currentPnl: -3,
        status: 'active',
      },
    ]);

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now,
      projectRoot: '/project',
    });

    const strategy = response.strategies[0];
    expect(strategy).toMatchObject({
      summary: {
        totalTrades: 2,
        activeTrades: 1,
        closedTrades: 1,
      },
      stat: {
        orders: 1,
        netProfit: 12,
        amount: 112,
      },
      orderLog: [
        [startTime, 100],
        [exitTimestamp, 112],
        [now, 112],
      ],
    });
    expect(strategy?.orders).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ orderId: 'closed-order', status: 'closed' }),
        expect.objectContaining({ orderId: 'active-order', status: 'active' }),
      ]),
    );
  });

  it('merges legacy runtime records with daily buckets', async () => {
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'bucket-other-timeframe',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'BTCUSDT',
        interval: '5',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 60_000,
        status: 'active',
      },
    ]);
    mockGetKeys.mockResolvedValue(['runtime-trades:root:legacy']);
    mockGetData.mockResolvedValue({
      orderId: 'legacy-matching-timeframe',
      strategy: 'TrendLine',
      strategyRevision: 'sr1:1111111111111111',
      symbol: 'ETHUSDT',
      interval: '15',
      direction: 'LONG',
      qty: 1,
      entryPrice: 100,
      entryTimestamp: 1_700_000_000_000 - 30_000,
      status: 'active',
    });

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(response.strategies[0]?.summary.totalTrades).toBe(1);
    expect(response.strategies[0]?.symbols).toEqual(['ETHUSDT']);
  });

  it('deduplicates legacy and bucket copies using the freshest trade record', async () => {
    mockGetHashJsonValues.mockResolvedValue([
      {
        orderId: 'duplicated-order',
        strategy: 'TrendLine',
        strategyRevision: 'sr1:2222222222222222',
        symbol: 'BTCUSDT',
        interval: '15',
        direction: 'LONG',
        qty: 1,
        entryPrice: 100,
        entryTimestamp: 1_700_000_000_000 - 60_000,
        exitPrice: 103,
        exitTimestamp: 1_700_000_000_000 - 15_000,
        closedPnl: 3,
        status: 'closed',
        lastSyncedAt: 200,
      },
    ]);
    mockGetKeys.mockResolvedValue(['runtime-trades:root:duplicated-order']);
    mockGetData.mockResolvedValue({
      orderId: 'duplicated-order',
      strategy: 'TrendLine',
      strategyRevision: 'sr1:2222222222222222',
      symbol: 'BTCUSDT',
      interval: '15',
      direction: 'LONG',
      qty: 1,
      entryPrice: 100,
      entryTimestamp: 1_700_000_000_000 - 60_000,
      currentPnl: 1,
      status: 'active',
      lastSyncedAt: 100,
    });

    const response = await loadRuntimeDashboard({
      userName: 'root',
      provider: 'bybit',
      hours: 6,
      now: 1_700_000_000_000,
      projectRoot: '/project',
    });

    expect(response.strategies[0]?.summary).toMatchObject({
      totalTrades: 1,
      activeTrades: 0,
      closedTrades: 1,
      closedPnl: 3,
    });
  });
});
