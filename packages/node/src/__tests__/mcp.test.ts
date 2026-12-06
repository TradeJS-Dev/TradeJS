/** @jest-environment node */
import {
  readMcpRuntimePage,
  readMcpChart,
  readMcpBacktestResult,
  readMcpSignal,
  readMcpDeployments,
  readMcpEntryLatency,
  readMcpStrategies,
  redactMcpData,
} from '../mcp';
import type { EntryLifecycle } from '../diagnostics/entryLifecycle';
const mockConnector = jest.fn();
const mockIndicators = jest.fn();
const mockStorage = new Map<string, unknown>();
const mockRead = jest.fn();
const mockScan = jest.fn();
const mockHash = jest.fn();
const mockField = jest.fn();
const mockAccount = jest.fn();
const mockStrategies = jest.fn();
const entryRetentionMs = 30 * 86_400_000;
const mockReadEntryRows = jest.fn();
const mockEntryEvictedThrough = jest.fn();
jest.mock('@tradejs/core/indicators', () => ({
  createIndicators: (...args: unknown[]) => mockIndicators(...args),
}));
jest.mock('../registry', () => ({
  ensureIndicatorPluginsLoaded: async () => undefined,
}));
jest.mock('../connectors', () => ({
  getConnectorCreatorByProvider: async () => mockConnector,
}));
jest.mock('../runtimeStrategies', () => ({
  listRuntimeDeployments: async () => [
    { id: 'production', accountId: 'account' },
    { id: 'other', accountId: 'other-account' },
  ],
  loadResolvedRuntimeStrategies: (...args: unknown[]) =>
    mockStrategies(...args),
}));
jest.mock('@tradejs/infra/runtimeHeartbeats', () => ({
  getRuntimeDeploymentHeartbeat: async () => null,
}));
jest.mock('@tradejs/infra/tradingAccounts', () => ({
  getTradingAccount: (...args: unknown[]) => mockAccount(...args),
}));
jest.mock('@tradejs/infra/redis', () => ({
  entryLifecycleRetentionMs: 30 * 86_400_000,
  entryLifecycleMaxRecords: 4096,
  entryLifecycleMaxRecordBytes: 16384,
  entryLifecycleStorage: {
    read: (...args: unknown[]) => mockReadEntryRows(...args),
    evictedThrough: (...args: unknown[]) => mockEntryEvictedThrough(...args),
  },
  getDataStrict: (...args: unknown[]) => mockRead(...args),
  getHashJsonField: (...args: unknown[]) => mockField(...args),
  scanDataKeys: (...args: unknown[]) => mockScan(...args),
  scanHashJson: (...args: unknown[]) => mockHash(...args),
  mcpStorage: {
    get: async (key: string) => mockStorage.get(key),
    put: async (key: string, value: unknown) => {
      mockStorage.set(key, structuredClone(value));
      return true;
    },
  },
  redisKeys: {
    runtimeSignalBuckets: (user: string) => `users:${user}:signals:days:`,
    runtimeSignalEvaluationBuckets: (user: string) =>
      `users:${user}:evaluations:days:`,
    runtimeTrades: (user: string) => `users:${user}:trades:`,
    storeSignal: (symbol: string, id: string) => `store:${symbol}:${id}`,
    runtimeSignalBucket: (user: string, day: string, strategy: string) =>
      `users:${user}:${day}:${strategy}`,
  },
}));
const request = {
  deploymentId: 'production',
  cursor: '0',
  startTime: 1000,
  endTime: 10000,
};
beforeEach(() => {
  jest.clearAllMocks();
  mockStorage.clear();
  mockAccount.mockImplementation(async (_user: string, account: string) =>
    account === 'account' ? {} : null,
  );
  mockScan.mockResolvedValue({
    cursor: '0',
    keys: ['users:alice:evaluations:days:1970-01-01:Test'],
  });
});
test('only account-bound deployments are visible', async () => {
  expect(
    (await readMcpDeployments('alice')).deployments.map((row) => row.id),
  ).toEqual(['production']);
  await expect(
    readMcpRuntimePage('alice', 'evaluations', {
      ...request,
      deploymentId: 'other',
    }),
  ).rejects.toThrow('Deployment unavailable');
});
test('entry latency summarizes only the requested account, deployment, strategy and user', async () => {
  const endTime = Date.now();
  const startTime = endTime - 10_000;
  const filters = {
    deploymentId: 'production',
    accountId: 'account',
    strategy: 'DoubleTap',
    startTime,
    endTime,
  };
  const entry: EntryLifecycle = {
    userName: 'alice',
    deploymentId: filters.deploymentId,
    accountId: filters.accountId,
    strategy: filters.strategy,
    connectorName: 'bybit',
    id: 'admission',
    signalId: 'signal',
    strategyRevision: 'sr1:test',
    deploymentCompositionId: 'dc1:test',
    symbol: 'BTCUSDT',
    admittedAt: startTime + 1_000,
    finishedAt: startTime + 2_000,
    attempts: [
      {
        attemptId: 'attempt',
        clientOrderId: 'order',
        qty: 1,
        preparedAt: startTime + 1_005,
        sentAt: startTime + 1_010,
        order: { id: 'order', status: 'filled', filledQty: 1 },
        fillsComplete: true,
        fills: [
          {
            executionId: 'fill',
            exchangeOrderId: 'exchange-order',
            exchangeTime: startTime + 1_030,
            receivedAt: startTime + 1_040,
            qty: 1,
            price: 100,
          },
        ],
      },
    ],
  };
  mockReadEntryRows.mockImplementationOnce(async function* () {
    yield JSON.stringify(entry);
    yield JSON.stringify({ ...entry, userName: 'bob' });
    yield JSON.stringify({ ...entry, deploymentId: 'other' });
    yield JSON.stringify({ ...entry, accountId: 'other-account' });
    yield JSON.stringify({ ...entry, strategy: 'OtherStrategy' });
  });
  mockEntryEvictedThrough.mockResolvedValueOnce(startTime);

  const report = await readMcpEntryLatency('alice', filters);

  expect(mockReadEntryRows).toHaveBeenCalledWith(startTime, endTime);
  expect(report).toMatchObject({
    schema: 'tradejs-entry-latency/v1',
    deploymentId: 'production',
    accountId: 'account',
    strategy: 'DoubleTap',
    admissionWindow: { startTime, endTime },
    coverage: {
      scope: 'retained_admissions_only',
      windowStartsBeforeRetention: false,
      windowMayHaveCapacityEvictions: true,
    },
    counts: { admittedSignals: 1, sentOrders: 1, executed: 1 },
    latencyMs: {
      admissionToSend: { n: 1, medianMs: 10, p95Ms: 10 },
      sendToFirstFill: { n: 1, medianMs: 20, p95Ms: 20 },
      admissionToFirstFill: { n: 1, medianMs: 30, p95Ms: 30 },
    },
  });
  expect(report).not.toHaveProperty('rows');
  expect(report.coverage).not.toHaveProperty('capacityEvictedThrough');
});

test('entry latency rejects foreign bindings and invalid windows before scanning the journal', async () => {
  const filters = {
    deploymentId: 'production',
    accountId: 'account',
    strategy: 'DoubleTap',
    startTime: 1000,
    endTime: 2000,
  };
  await expect(
    readMcpEntryLatency('alice', { ...filters, accountId: 'other-account' }),
  ).rejects.toThrow('Account unavailable');
  await expect(
    readMcpEntryLatency('alice', { ...filters, deploymentId: 'other' }),
  ).rejects.toThrow('Deployment unavailable');
  await expect(
    readMcpEntryLatency('alice', { ...filters, endTime: filters.startTime }),
  ).rejects.toThrow('window');
  await expect(
    readMcpEntryLatency('alice', {
      ...filters,
      endTime: filters.startTime + entryRetentionMs + 1,
    }),
  ).rejects.toThrow('window');
  expect(mockReadEntryRows).not.toHaveBeenCalled();
});

test('runtime hash pages retain pending records and bind cursors to user and filters', async () => {
  mockHash.mockResolvedValue({
    cursor: '0',
    values: Array.from({ length: 55 }, (_, index) => ({
      evaluationId: index,
      deploymentId: 'production',
      accountId: 'account',
      timestamp: 2000,
    })),
  });
  const first = await readMcpRuntimePage('alice', 'evaluations', request);
  expect(first.items).toHaveLength(50);
  expect(first.cursor).not.toBe('0');
  await expect(
    readMcpRuntimePage('bob', 'evaluations', {
      ...request,
      cursor: first.cursor,
    }),
  ).rejects.toThrow('Invalid storage cursor');
  await expect(
    readMcpRuntimePage('alice', 'evaluations', {
      ...request,
      cursor: first.cursor,
      endTime: 9000,
    }),
  ).rejects.toThrow();
  const last = await readMcpRuntimePage('alice', 'evaluations', {
    ...request,
    cursor: first.cursor,
  });
  expect(last.items).toHaveLength(5);
  expect(last.cursor).toBe('0');
  expect(mockHash).toHaveBeenCalledTimes(1);
});
test('signal details require a user-owned bucket reference and matching deployment/account', async () => {
  mockField.mockResolvedValue(null);
  await expect(
    readMcpSignal('alice', 'id', 'production', 2000, 'TrendLine'),
  ).rejects.toThrow('Signal not found');
  expect(mockRead).not.toHaveBeenCalled();
  mockField.mockResolvedValue({ symbol: 'BTCUSDT' });
  mockRead.mockResolvedValue({
    deploymentId: 'production',
    accountId: 'other-account',
  });
  await expect(
    readMcpSignal('alice', 'id', 'production', 2000, 'TrendLine'),
  ).rejects.toThrow();
});
test('shared payloads cannot leak records from another deployment, account or user', async () => {
  mockHash.mockResolvedValue({
    cursor: '0',
    values: [
      {
        deploymentId: 'production',
        accountId: 'account',
        userName: 'alice',
        timestamp: 2000,
        figures: ['large'],
        indicators: {},
      },
      {
        deploymentId: 'production',
        accountId: 'account',
        userName: 'bob',
        timestamp: 2000,
      },
      { deploymentId: 'other', accountId: 'account', timestamp: 2000 },
      {
        deploymentId: 'production',
        accountId: 'other-account',
        timestamp: 2000,
      },
    ],
  });
  const result = await readMcpRuntimePage('alice', 'evaluations', request);
  expect(result.items).toEqual([
    {
      deploymentId: 'production',
      accountId: 'account',
      userName: 'alice',
      timestamp: 2000,
    },
  ]);
  expect(
    redactMcpData({
      config: { API_KEY: 'secret', accessToken: 'token', safe: 1 },
    }),
  ).toEqual({ config: { safe: 1 } });
});

test('chart context excludes the forming candle, warms indicators and bounds returned series', async () => {
  const candles = [0, 60000, 120000, 180000].map((timestamp) => ({
    timestamp,
  }));
  mockConnector.mockReturnValue({ kline: async () => candles });
  mockIndicators.mockReturnValue({
    result: () => ({ maFast: [1, 2, 3], macd: [4, 5, 6] }),
  });
  const context = await readMcpChart('alice', {
    provider: 'bybit',
    universe: 'crypto',
    symbol: 'BTCUSDT',
    interval: '1',
    endTime: 180001,
    bars: 2,
    cacheOnly: true,
    indicatorNames: ['maFast'],
  });
  expect(context.candles.map((candle) => candle.timestamp)).toEqual([
    60000, 120000,
  ]);
  expect(context.indicators).toEqual({ maFast: [2, 3] });
  expect(mockIndicators.mock.calls[0][0]).toHaveLength(3);
  expect(context.closedCandlesOnly).toBe(true);
});

test('saved results paginate all result groups without returning filesystem paths or raw errors', async () => {
  mockRead.mockResolvedValue({
    config: 'TrendLine:mcp',
    results: [{ id: 1 }, { id: 2 }, { id: 3 }],
    resultsByTickers: [{ id: 4 }],
    markdownReportPath: '/private/path',
    errors: ['raw error'],
  });
  const result = await readMcpBacktestResult(
    'alice',
    'TrendLine:mcp:timestamp',
    0,
    2,
  );
  expect(result.result.results).toEqual([{ id: 1 }, { id: 2 }]);
  expect(result.nextOffset).toBe(2);
  expect(result.result).not.toHaveProperty('markdownReportPath');
  expect(result.result).not.toHaveProperty('errors');
  expect(mockRead).toHaveBeenCalledWith(
    'users:alice:backtests:results:TrendLine:mcp:timestamp',
  );
});

test('cursor accepts reordered equivalent filters and retries return the same page', async () => {
  mockHash.mockResolvedValue({
    cursor: '0',
    values: Array.from({ length: 55 }, (_, i) => ({
      evaluationId: i,
      deploymentId: 'production',
      accountId: 'account',
      timestamp: 2000,
    })),
  });
  const first = await readMcpRuntimePage('alice', 'evaluations', request);
  const reordered = {
    endTime: request.endTime,
    startTime: request.startTime,
    cursor: first.cursor,
    deploymentId: request.deploymentId,
  };
  const second = await readMcpRuntimePage('alice', 'evaluations', reordered);
  expect(second.items).toHaveLength(5);
  expect(
    (await readMcpRuntimePage('alice', 'evaluations', reordered)).items,
  ).toEqual(second.items);
});

test('runtime pages fill across empty storage scans within a bounded budget', async () => {
  mockScan
    .mockReset()
    .mockResolvedValueOnce({ cursor: '1', keys: [] })
    .mockResolvedValueOnce({
      cursor: '0',
      keys: ['users:alice:evaluations:days:1970-01-01:Test'],
    });
  mockHash.mockResolvedValue({
    cursor: '0',
    values: [
      {
        evaluationId: 'found',
        deploymentId: 'production',
        accountId: 'account',
        timestamp: 2000,
      },
    ],
  });
  const page = await readMcpRuntimePage('alice', 'evaluations', request);
  expect(page.items).toHaveLength(1);
  expect(page.cursor).toBe('0');
});

test('expired cursors have a recoverable code and sparse scans remain bounded', async () => {
  await expect(
    readMcpRuntimePage('alice', 'evaluations', {
      ...request,
      cursor: 'f'.repeat(64),
    }),
  ).rejects.toMatchObject({ code: 'CURSOR_EXPIRED' });
  mockScan.mockResolvedValue({ cursor: '1', keys: [] });
  const page = await readMcpRuntimePage('alice', 'evaluations', request);
  expect(page.items).toHaveLength(0);
  expect(page.cursor).not.toBe('0');
  expect(page.pagination).toMatchObject({
    storageReads: 40,
    scanComplete: false,
  });
  expect(mockScan).toHaveBeenCalledTimes(40);
});

test('storage filters exclude day buckets outside the requested window', async () => {
  mockScan.mockResolvedValue({
    cursor: '0',
    keys: [
      'users:alice:evaluations:days:1969-12-31:Test',
      'users:alice:evaluations:days:1970-01-02:Test',
    ],
  });
  expect(
    (await readMcpRuntimePage('alice', 'evaluations', request)).items,
  ).toEqual([]);
  expect(mockHash).not.toHaveBeenCalled();
});

test('closed trades use exit time and keep it bound to the page cursor', async () => {
  const prefix = 'users:alice:trades:';
  mockScan.mockResolvedValue({
    cursor: '0',
    keys: ['carry', 'new', 'boundary', 'open'].map((id) => prefix + id),
  });
  const trades: Record<
    string,
    { entryTimestamp: number; exitTimestamp: number | null }
  > = {
    carry: { entryTimestamp: 500, exitTimestamp: 1000 },
    new: { entryTimestamp: 2000, exitTimestamp: 3000 },
    boundary: { entryTimestamp: 3000, exitTimestamp: 10000 },
    open: { entryTimestamp: 4000, exitTimestamp: null },
  };
  mockRead.mockImplementation(async (key: string) => {
    const orderId = key.slice(prefix.length);
    return {
      ...trades[orderId],
      orderId,
      deploymentId: 'production',
      accountId: 'account',
    };
  });

  const first = await readMcpRuntimePage('alice', 'orders', {
    ...request,
    timeField: 'exit',
    limit: 1,
  });
  expect(first.items.map((row) => row.orderId)).toEqual(['carry']);
  expect(first.cursor).not.toBe('0');
  await expect(
    readMcpRuntimePage('alice', 'orders', {
      ...request,
      cursor: first.cursor,
    }),
  ).rejects.toMatchObject({ code: 'CURSOR_MISMATCH' });
  const next = await readMcpRuntimePage('alice', 'orders', {
    ...request,
    timeField: 'exit',
    cursor: first.cursor,
  });
  expect(next.items.map((row) => row.orderId)).toEqual(['new']);
  const byEntry = await readMcpRuntimePage('alice', 'orders', request);
  expect(byEntry.items.map((row) => row.orderId)).toEqual([
    'new',
    'boundary',
    'open',
  ]);
});

test('strategy details can select a name and omit large configuration in summary mode', async () => {
  mockStrategies.mockResolvedValue([
    {
      strategyName: 'DoubleTap',
      strategyRevision: 'sr1:123',
      strategyConfig: { TICKERS: ['BTCUSDT'] },
    },
    { strategyName: 'Dragon', strategyRevision: 'sr1:456' },
  ]);
  const summary = await readMcpStrategies('alice', 'production', {
    strategy: 'DoubleTap',
    detail: 'summary',
  });
  expect(summary.strategies).toHaveLength(1);
  expect(summary.strategies[0]).toMatchObject({
    strategyName: 'DoubleTap',
    strategyRevision: 'sr1:123',
  });
  expect(summary.strategies[0]).not.toHaveProperty('strategyConfig');
  expect(
    (await readMcpStrategies('alice', 'production')).strategies[0],
  ).toHaveProperty('strategyConfig');
});
