import {
  closeRedisConnection,
  entryLifecycleStorage,
} from '@tradejs/infra/redis';
import type {
  Connector,
  EntryExecutionFill,
  PortfolioOrderObservation,
} from '@tradejs/types';
import {
  beginEntryLifecycle,
  buildEntryLifecycleReport,
  readEntryLifecycles,
  createEntryLifecycleReconciler,
} from '../entryLifecycle';

const mockRecords = new Map<string, string>();
jest.mock('@tradejs/infra/redis', () => {
  const actual = jest.requireActual<typeof import('@tradejs/infra/redis')>(
    '@tradejs/infra/redis',
  );
  if (process.env.TRADEJS_ENTRY_TEST_REDIS === '1') return actual;
  return {
    ...actual,
    entryLifecycleStorage: {
      create: async (id: string, _time: number, value: string) => {
        mockRecords.set(id, value);
      },
      get: async (id: string) => mockRecords.get(id) ?? null,
      compare: async (id: string, previous: string, value: string) => {
        if (mockRecords.get(id) !== previous) return false;
        mockRecords.set(id, value);
        return true;
      },
      read: async function* () {
        yield* mockRecords.values();
      },
    },
  };
});

const scope = {
  userName: 'entry-lifecycle-test',
  deploymentId: 'test-deployment',
  accountId: 'example-account',
  connectorName: 'bybit',
};

afterEach(async () => {
  jest.restoreAllMocks();
  mockRecords.clear();
  await closeRedisConnection();
});

it('recovers DoubleTap executions, reconciles late and duplicate fills, and counts incomplete outcomes', async () => {
  const start = Date.now() - 3_000;
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start + 10);
  const admit = (signalId: string) =>
    beginEntryLifecycle({
      ...scope,
      admittedAt: start,
      strategy: 'DoubleTap',
      strategyRevision: 'sr1:example',
      deploymentCompositionId: 'dc1:example',
      symbol: 'BTCUSDT',
      signalId,
    });
  const submit = async (id: string, clientOrderId: string) => {
    clock.mockReturnValue(start + 10);
    const entry = await admit(id);
    const receipt = await entry.prepare(clientOrderId, 2);
    // Exercise CAS with the evidence observed before the dispatch write commits.
    await Promise.all([
      receipt.response({
        status: 'accepted',
        code: 0,
        exchangeOrderId: `exchange-${id}`,
        exchangeTime: start + 35,
        receivedAt: start + 45,
      }),
      receipt.sent(start + 30),
    ]);
    clock.mockReturnValue(start + 90);
    await entry.finish();
  };
  await submit('full', 'full-client');
  await submit('partial', 'partial-client');
  await submit('cancelled', 'cancel-client');
  await submit('missing-time', 'missing-client');
  await (await admit('not-sent')).finish();
  const interrupted = await admit('interrupted');
  await interrupted.prepare('ambiguous-client', 2);
  // Drop both the runtime recorder and its Redis connection before observation.
  await closeRedisConnection();

  const row = (
    id: string,
    executionId: string,
    offset: number | null,
    qty = 2,
  ): EntryExecutionFill => ({
    executionId,
    exchangeOrderId: `exchange-${id}`,
    exchangeTime: offset === null ? null : start + offset,
    receivedAt: start + 200,
    price: 101,
    qty,
  });
  const laterFill = row('partial', 'second', 85, 1);
  const orderById = new Map<string, PortfolioOrderObservation['status']>([
    ['full-client', 'filled'],
    ['partial-client', 'partial'],
    ['cancel-client', 'cancelled'],
    ['missing-client', 'filled'],
  ]);
  const fills = new Map<string, EntryExecutionFill[]>([
    ['full-client', [row('full', 'single', 50)]],
    ['partial-client', [laterFill]],
    ['missing-client', [row('missing-time', 'no-clock', null)]],
  ]);
  const connector: Connector = {
    ...scope,
    universe: 'crypto',
    capabilities: { supportedUniverses: ['crypto'], defaultUniverse: 'crypto' },
    listInstruments: async () => [],
    kline: async () => [],
    getTickers: async () => [],
    getState: async () => ({}),
    setState: async () => {},
    getPosition: async () => null,
    getPositions: async () => [],
    placeOrder: async () => false,
    setTakeProfits: async () => false,
    setStopLoss: async () => false,
    closePosition: async () => false,
    getEntryOrderObservation: async ({ orderId }) => {
      const status = orderById.get(orderId);
      return status
        ? {
            id: orderId,
            status,
            filledQty:
              status === 'cancelled' ? 0 : status === 'partial' ? 1 : 2,
            exchangeTime: start + 100,
            receivedAt: Date.now(),
          }
        : null;
    },
    getEntryExecutionFills: async ({ clientOrderId }) => ({
      complete: true,
      fills: fills.get(clientOrderId) ?? [],
    }),
  };
  const reconcileEntryLifecycles = createEntryLifecycleReconciler();
  for (const offset of [1_000, 61_000]) {
    clock.mockReturnValue(start + offset);
    await reconcileEntryLifecycles(scope, async () => connector);
  }
  orderById.set('partial-client', 'filled');
  fills.set('partial-client', [
    { ...laterFill, receivedAt: start + 130_000 },
    row('partial', 'first', 60, 1),
  ]);
  clock.mockReturnValue(start + 182_000);
  await reconcileEntryLifecycles(scope, async () => connector);
  const entries = [];
  for await (const entry of readEntryLifecycles(scope, start, Date.now()))
    entries.push(entry);

  const report = buildEntryLifecycleReport(entries);
  expect(report.counts).toEqual({
    admittedSignals: 6,
    admissions: 6,
    sentOrders: 4,
    executed: 3,
    endedWithoutExecution: 2,
    unknown: 1,
  });
  expect(report.latencyMs).toEqual({
    admissionToSend: { n: 4, medianMs: 30, p95Ms: 30 },
    sendToFirstFill: { n: 2, medianMs: 25, p95Ms: 30 },
    admissionToFirstFill: { n: 2, medianMs: 55, p95Ms: 60 },
  });
  const partial = report.rows.find((entry) => entry.signalId === 'partial')!;
  expect(partial.firstFill).toMatchObject({
    executionId: 'first',
    exchangeTime: start + 60,
  });
  expect(partial.attempts[0]).toMatchObject({
    clientOrderId: 'partial-client',
    order: { status: 'filled' },
  });
  expect(partial.attempts[0].fills).toEqual([
    row('partial', 'first', 60, 1),
    laterFill,
  ]);
  expect(
    report.rows.find((entry) => entry.signalId === 'missing-time'),
  ).toMatchObject({
    status: 'executed',
    firstFill: null,
    latencyMs: { sendToFirstFill: null },
  });
  expect(
    report.rows.find((entry) => entry.signalId === 'not-sent'),
  ).toMatchObject({
    status: 'ended_without_execution',
    sentOrders: 0,
  });
  expect(await entryLifecycleStorage.get(partial.id)).toContain(
    'exchange-partial',
  );
});
