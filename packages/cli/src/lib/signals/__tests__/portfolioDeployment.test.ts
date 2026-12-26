import type { PortfolioStrategyEntry } from '@tradejs/types';
import { validatePortfolioDeployment } from '../portfolioDeployment';

const regular = {
  enabled: true,
  strategyName: 'Cup',
  strategyConfig: {},
};
function portfolio(names: string[], isolated = true) {
  return {
    ...regular,
    strategyName: 'Pool',
    portfolioEntry: {
      kind: 'portfolio',
      ...(isolated ? { liveScope: 'children' } : {}),
      manifest: { name: 'Pool' },
      defaults: {},
      parseConfig: () => ({}),
      execution: { maxPositions: 2, feeRate: 0.00055, slippageBps: 2 },
      confirmEntry: () => null,
      selectEntries: () => ({ ranked: [], pending: [] }),
      resolveChildren: () =>
        names.map((name) => ({
          config: {},
          entry: {
            manifest: { name },
            defaults: {},
            parseConfig: () => ({}),
            createCore: () => () => ({ kind: 'skip', code: 'TEST' }),
          },
        })),
    } satisfies PortfolioStrategyEntry,
  };
}
it('admits one portfolio with dedicated children alongside ordinary strategies', () => {
  expect(() =>
    validatePortfolioDeployment([regular, portfolio(['PoolA', 'PoolB'])]),
  ).not.toThrow();
  expect(() => validatePortfolioDeployment([regular])).not.toThrow();
  expect(() =>
    validatePortfolioDeployment([portfolio(['Cup'], false)]),
  ).not.toThrow();
  expect(() =>
    validatePortfolioDeployment([
      regular,
      { ...portfolio([], false), enabled: false },
    ]),
  ).not.toThrow();
});
it('keeps the existing account-wide isolation and a single checkpoint', () => {
  expect(() =>
    validatePortfolioDeployment([regular, portfolio(['PoolA'], false)]),
  ).toThrow(/one enabled/);
  expect(() =>
    validatePortfolioDeployment([portfolio(['A']), portfolio(['B'])]),
  ).toThrow(/one live/);
});
it.each([['Cup'], ['Pool'], ['Same', 'Same'], [' '], []])(
  'rejects missing and ambiguous child ownership %p',
  (...names) => {
    expect(() =>
      validatePortfolioDeployment([regular, portfolio(names)]),
    ).toThrow(/child/);
  },
);
