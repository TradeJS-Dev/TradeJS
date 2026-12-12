import { assessPortfolioAdmission } from '../portfolio';

const short = {
  direction: 'SHORT' as const,
  qty: 1,
  executionPrice: 100,
  originalStop: 110,
};
const input = {
  cash: 10000,
  feeRate: 0.00055,
  shortInitialRiskLimit: 20,
  held: [],
  entry: short,
};

it('counts active and pending initial risk without treating LONG as SHORT capacity', () => {
  const held = [
    { direction: 'SHORT' as const, initialRisk: 6, notional: 100 },
    { direction: 'SHORT' as const, initialRisk: 5, notional: 100 },
    { direction: 'LONG' as const, initialRisk: 100, notional: 1000 },
  ];
  expect(assessPortfolioAdmission({ ...input, held })).toMatchObject({
    allowed: false,
    reason: 'short-risk-limit',
  });
  expect(
    assessPortfolioAdmission({ ...input, held: held.slice(0, 1) }),
  ).toMatchObject({ allowed: true, initialRisk: 10 });
  expect(
    assessPortfolioAdmission({
      ...input,
      held,
      entry: { ...short, direction: 'LONG', originalStop: 90 },
    }),
  ).toMatchObject({ allowed: true });
});

it('admits exact risk boundary and respects reduced native size instead of counting positions', () => {
  const held = [
    { direction: 'SHORT' as const, initialRisk: 10, notional: 100 },
  ];
  expect(assessPortfolioAdmission({ ...input, held }).allowed).toBe(true);
  expect(
    assessPortfolioAdmission({
      ...input,
      held,
      entry: { ...short, qty: 1.001 },
    }).allowed,
  ).toBe(false);
  expect(
    assessPortfolioAdmission({
      ...input,
      shortInitialRiskLimit: 10,
      held: [{ ...held[0], initialRisk: 5 }],
      entry: { ...short, qty: 0.5 },
    }).allowed,
  ).toBe(true);
});

it('reserves shared notional and the entry fee, without resizing a rejected order', () => {
  expect(assessPortfolioAdmission({ ...input, cash: 100 })).toMatchObject({
    allowed: false,
    reason: 'capital-limit',
    notional: 100,
  });
  expect(assessPortfolioAdmission({ ...input, cash: 100.055 }).allowed).toBe(
    true,
  );
  expect(
    assessPortfolioAdmission({
      ...input,
      cash: 150,
      held: [{ direction: 'LONG', initialRisk: 5, notional: 75 }],
    }),
  ).toMatchObject({ allowed: false, reason: 'capital-limit' });
});

it.each([NaN, Infinity, 0, -1])(
  'fails closed on unavailable or invalid stop %s',
  (originalStop) => {
    expect(
      assessPortfolioAdmission({ ...input, entry: { ...short, originalStop } }),
    ).toMatchObject({ allowed: false, reason: 'unknown-risk' });
  },
);
