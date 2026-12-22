/** @jest-environment node */
import { POST } from '../route';
const mockUser = jest.fn();
const mockRead = jest.fn();
const mockConfig = jest.fn();
jest.mock('#app/lib/currentUser', () => ({
  getCurrentUserName: () => mockUser(),
}));
jest.mock('@tradejs/node/registry', () => ({
  ensureIndicatorPluginsLoaded: async () => undefined,
}));
jest.mock('@tradejs/core/indicators', () => ({
  getRegisteredIndicatorEntries: () => [
    {
      indicator: { id: 'macro' },
      renderer: { provider: { dataset: 'demo.flow' } },
    },
  ],
}));
jest.mock('@tradejs/node/dataProviders', () => ({
  readIndicatorSeries: (params: unknown) => mockRead(params),
}));
jest.mock('@tradejs/infra/redis', () => ({
  getData: (key: string) => mockConfig(key),
  redisKeys: { testConfig: (...args: string[]) => args.join('/') },
}));

const query = (overrides: Record<string, unknown> = {}) =>
  POST(
    new Request('http://localhost/api/indicators/series', {
      method: 'POST',
      body: JSON.stringify({
        id: 'macro',
        symbol: 'BTCUSDT',
        interval: '1',
        timestamps: [60000, 120000],
        ...overrides,
      }),
    }),
  );
const backtest = { name: 'backtest01', strategy: 'Probe' };
const dataRun = { inputs: [], snapshot: { sequence: 42 } };
const saved = {
  userName: 'tester',
  strategyName: 'Probe',
  name: 'backtest01',
  symbol: 'BTCUSDT',
  interval: '1',
  dataRun,
};

beforeEach(() => {
  jest.resetAllMocks();
  mockUser.mockResolvedValue('tester');
  mockRead.mockResolvedValue({ title: 'Example', points: {} });
  mockConfig.mockResolvedValue(saved);
});
it('resolves chart sources only from the registered renderer, never from client data', async () => {
  const res = await query({
    source: { dataset: 'other' },
    snapshot: { sequence: 2 },
    inputs: [{}],
  });
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toContain('no-store');
  expect(mockRead).toHaveBeenCalledWith(
    expect.objectContaining({
      source: { dataset: 'demo.flow' },
      saved: undefined,
    }),
  );
  expect(mockConfig).not.toHaveBeenCalled();
});
it('pins the authenticated user’s primary backtest without a live fallback', async () => {
  expect((await query({ backtest })).status).toBe(200);
  expect(mockConfig).toHaveBeenCalledWith('tester/Probe/backtest01');
  expect(mockRead).toHaveBeenCalledWith(
    expect.objectContaining({ saved: dataRun }),
  );
  for (const test of [
    null,
    { ...saved, userName: 'other' },
    { ...saved, symbol: 'SOLUSDT' },
    { ...saved, interval: '5' },
    { ...saved, dataRun: { inputs: [] } },
  ]) {
    mockConfig.mockResolvedValueOnce(test);
    expect((await query({ backtest })).status).toBe(404);
  }
  expect(mockRead).toHaveBeenCalledTimes(1);
});
it('rejects unknown, oversized, malformed and unauthorized requests before projection', async () => {
  for (const overrides of [
    { timestamps: [] },
    { timestamps: [120000, 60000] },
    { timestamps: Array(2049).fill(0) },
    { interval: 'unknown' },
    { backtest: null },
  ]) {
    expect((await query(overrides)).status).toBe(400);
  }
  expect((await query({ id: 'other' })).status).toBe(404);
  mockUser.mockResolvedValueOnce(null);
  expect((await query()).status).toBe(401);
  expect(mockRead).not.toHaveBeenCalled();
});
it('does not expose failed snapshot validation details', async () => {
  mockRead
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(Error('wrong scope'));
  expect((await query()).status).toBe(404);
  const response = await query();
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain('wrong scope');
});
