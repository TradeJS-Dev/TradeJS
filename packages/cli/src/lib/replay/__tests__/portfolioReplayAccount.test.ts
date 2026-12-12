import { createPortfolioReplayAccount } from '../portfolioReplayAccount';

const pending = (signalId: string) => ({
  signalId,
  decisionKey: signalId,
  symbol: signalId + 'USDT',
  direction: 'SHORT' as const,
  phase: 'pending' as const,
  timestamp: 100,
  qty: 1,
  price: 100,
  originalStop: 110,
  requestedRisk: 10,
});

it('counts two pending reservations and replaces each only with its own normalized submission', () => {
  const account = createPortfolioReplayAccount(
    { startingCapitalUsdt: 10000, shortInitialRiskLimitUsdt: 20 },
    0.001,
  );
  expect(account.reserve(pending('A'))).toBe(true);
  expect(account.reserve(pending('B'))).toBe(true);
  expect(account.reserve(pending('C'))).toBe(false);
  expect(account.reserve({ ...pending('A'), phase: 'submit' })).toBe(true);
  account.confirmFill('A');
  expect(() => account.reserve({ ...pending('A'), phase: 'submit' })).toThrow(
    'Duplicate portfolio reservation',
  );
  account.release('A');
  account.release('B');
  const result = account.finish(200, 0);
  expect(result.maxShortInitialRisk).toBe(20);
  expect(result.maxFilledShortInitialRisk).toBe(10);
});

it('rechecks a changed fill size against the cap, and releases a rejected pending entry', () => {
  const account = createPortfolioReplayAccount(
    { startingCapitalUsdt: 10000, shortInitialRiskLimitUsdt: 10 },
    0,
  );
  expect(account.reserve(pending('A'))).toBe(true);
  expect(account.reserve({ ...pending('A'), phase: 'submit', qty: 1.1 })).toBe(
    false,
  );
  expect(account.allocation('A')).toBeUndefined();
  expect(account.reserve(pending('B'))).toBe(true);
});

it('reserves pending opening fees before admitting another entry', () => {
  const account = createPortfolioReplayAccount(
    { startingCapitalUsdt: 200.15 },
    0.001,
  );
  expect(account.reserve(pending('A'))).toBe(true);
  expect(account.reserve(pending('B'))).toBe(false);
  expect(account.allocation('B')).toBeUndefined();
});

it('preserves entry fees and accrued native funding in marks and terminal reconciliation', () => {
  const account = createPortfolioReplayAccount(
    { startingCapitalUsdt: 1000 },
    0.001,
  );
  account.syncCash('A', -0.1);
  account.mark(100, -10);
  account.syncCash('A', -1.1);
  account.mark(200, -5);
  account.syncCash('A', 1.8);
  const result = account.finish(300, 1.8);
  expect(result.markedEquity[0][1]).toBeCloseTo(989.9, 8);
  expect(result.markedEquity[1][1]).toBeCloseTo(993.9, 8);
  expect(result.finalCashUsdt).toBeCloseTo(1001.8, 8);
});
