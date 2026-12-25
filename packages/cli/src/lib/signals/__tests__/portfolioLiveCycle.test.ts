import type { PortfolioEntryCandidate, Signal } from '@tradejs/types';
import {
  runPortfolioLiveCycle,
  type LivePortfolioMarket,
} from '../portfolioLiveCycle';

const step = 900_000;
const completed: Signal = {
  signalId: 'signal',
  orderId: 'order',
  orderStatus: 'completed',
  strategy: 'Probe',
  symbol: 'BTCUSDT',
  direction: 'LONG',
  interval: '15',
  timestamp: step,
  figures: {},
  indicators: {},
  prices: {
    currentPrice: 100,
    stopLossPrice: 90,
    takeProfitPrice: 120,
    riskRatio: 2,
  },
};

function fixture() {
  let checkpoint: string | null = null;
  const store = {
    read: async () => checkpoint,
    compare: async (previous: string | null, next: string) => {
      if (checkpoint !== previous) return false;
      checkpoint = next;
      return true;
    },
  };
  const candidate: PortfolioEntryCandidate = {
    id: 'signal',
    strategy: 'Probe',
    symbol: 'BTCUSDT',
    direction: 'LONG',
    stop: 90,
    targets: [120],
    gate: {
      approved: true,
      reason: null,
      rawQuality: 5,
      explicitHardBlock: false,
    },
  };
  const submit = jest.fn<Promise<string | Signal>, []>(async () => completed);
  const onOrderSignal = jest.fn();
  const offer = { candidate, prepared: {} as never, minNetRewardToRisk: 1 };
  const load = jest.fn(async () => ({
    offers: [offer],
    market: { candle: () => undefined },
    openingPrice: async () => 100,
    submit,
  }));
  const options = {
    closedAt: step,
    config: { MAX_LOSS_VALUE: 2 },
    store,
    load,
    onOrderSignal,
    entry: {
      selectEntries: () => ({ ranked: [candidate.id], pending: [] }),
      confirmEntry: () => null,
    },
  };
  return { options, offer, submit, load };
}

it('claims a boundary before a child can evaluate or submit', async () => {
  const { options, load, submit } = fixture();
  await Promise.all([
    runPortfolioLiveCycle(options),
    runPortfolioLiveCycle(options),
  ]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(options.onOrderSignal).toHaveBeenCalledTimes(1);
  expect(options.onOrderSignal).toHaveBeenCalledWith(completed);
});

it('publishes the exchange rejection once with its original reason', async () => {
  const { options, submit } = fixture();
  const failed: Signal = {
    ...completed,
    orderStatus: 'failed',
    orderFailureReason: 'ab not enough for new order',
    orderFailureCode: 110007,
  };
  submit.mockResolvedValue(failed);
  await runPortfolioLiveCycle(options);
  await runPortfolioLiveCycle(options);
  expect(options.onOrderSignal).toHaveBeenCalledTimes(1);
  expect(options.onOrderSignal).toHaveBeenCalledWith(failed);
});

it.each(['skipped', 'canceled', undefined] as const)(
  'does not publish an entry with status %s',
  async (orderStatus) => {
    const { options, submit } = fixture();
    submit.mockResolvedValue({ ...completed, orderStatus });
    await runPortfolioLiveCycle(options);
    expect(options.onOrderSignal).not.toHaveBeenCalled();
  },
);

it('does not publish a portfolio admission failure', async () => {
  const { options, submit } = fixture();
  submit.mockResolvedValue('PORTFOLIO_POSITION_LIMIT');
  await runPortfolioLiveCycle(options);
  expect(options.onOrderSignal).not.toHaveBeenCalled();
});

it('does not report a position limit as an exchange failure', async () => {
  const { options, submit } = fixture();
  submit.mockResolvedValue({
    ...completed,
    orderStatus: 'failed',
    orderFailureReason: 'PORTFOLIO_POSITION_LIMIT',
    allocatorDecision: {
      stage: 'runtime_admission',
      status: 'rejected',
      reason: 'PORTFOLIO_POSITION_LIMIT',
    },
  });
  await runPortfolioLiveCycle(options);
  expect(options.onOrderSignal).not.toHaveBeenCalled();
});

it('restores a deferred offer on the next closed candle and uses the current quote and configured risk', async () => {
  const { options, offer, submit } = fixture();
  const confirmed = { ...completed, timestamp: 2 * step };
  submit.mockResolvedValue(confirmed);
  offer.candidate.gate = {
    approved: false,
    reason: 'AI_QUALITY_BELOW_MIN (3 < 4)',
    rawQuality: 3,
    explicitHardBlock: false,
  };
  const confirmEntry = jest.fn(() => ({ risk: 1, qty: 0.1 }));
  const candle = {
    timestamp: step,
    open: 100,
    close: 102,
    low: 99,
    high: 103,
    volume: 1,
    turnover: 1,
  };
  const entry = {
    selectEntries: ({
      candidates,
    }: {
      candidates: readonly PortfolioEntryCandidate[];
    }) => ({
      ranked: [],
      pending: candidates.map(({ id }) => ({
        candidateId: id,
        confirmAt: 2 * step,
      })),
    }),
    confirmEntry,
  };
  await runPortfolioLiveCycle({ ...options, entry });
  expect(submit).not.toHaveBeenCalled();
  expect(options.onOrderSignal).not.toHaveBeenCalled();
  const load = jest.fn(
    async (): Promise<LivePortfolioMarket> => ({
      offers: [],
      market: { candle: () => candle },
      openingPrice: async () => 102.2,
      submit,
    }),
  );
  await runPortfolioLiveCycle({ ...options, closedAt: 2 * step, entry, load });
  expect(confirmEntry).toHaveBeenCalledWith(
    expect.objectContaining({
      candle,
      openingPrice: 102.2,
      config: { MAX_LOSS_VALUE: 2 },
    }),
  );
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining(offer),
    {
      risk: 1,
      qty: 0.1,
      price: 102.2,
      timestamp: 2 * step,
    },
    options.onOrderSignal,
  );
  await runPortfolioLiveCycle({ ...options, closedAt: 2 * step, entry, load });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(options.onOrderSignal).toHaveBeenCalledTimes(1);
  expect(options.onOrderSignal).toHaveBeenCalledWith(confirmed);
});
it('forwards a reduced soft entry once with confirmed capacity and market context', async () => {
  const { options, offer, submit, load } = fixture();
  offer.candidate.gate.approved = false;
  offer.candidate.gate.reason = 'AI_QUALITY_BELOW_MIN (3 < 5)';
  offer.candidate.recoverable = true;
  const capacity = { occupied: ['A'], available: 4 };
  const input = {
    ...options,
    load: async () => ({
      ...(await load()),
      breadthPct: 35,
      capacity: async () => capacity,
    }),
    entry: {
      ...options.entry,
      selectEntries: (batch: import('@tradejs/types').PortfolioEntryBatch) => {
        expect(batch.capacity).toEqual(capacity);
        expect(batch.breadthPct).toBe(35);
        return {
          ranked: ['signal'],
          pending: [],
          reductions: [{ candidateId: 'signal', fraction: 0.3 }],
        };
      },
    },
  };
  await runPortfolioLiveCycle(input);
  await runPortfolioLiveCycle(input);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({ fraction: 0.3 }),
    undefined,
    options.onOrderSignal,
  );
});
it.each([1, 0, NaN, Infinity, -1, 0.3])(
  'never promotes a hard rejection even when a reduction (%s) is supplied',
  async (fraction) => {
    const { options, offer, submit } = fixture();
    offer.candidate.gate = {
      ...offer.candidate.gate,
      approved: false,
      reason: 'AI_QUALITY_BELOW_MIN (3 < 5)',
      explicitHardBlock: true,
    };
    offer.candidate.recoverable = true;
    await expect(
      runPortfolioLiveCycle({
        ...options,
        entry: {
          ...options.entry,
          selectEntries: () => ({
            ranked: ['signal'],
            pending: [],
            reductions: [{ candidateId: 'signal', fraction }],
          }),
        },
      }),
    ).rejects.toThrow();
    expect(submit).not.toHaveBeenCalled();
  },
);
