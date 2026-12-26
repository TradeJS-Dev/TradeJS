import type { StrategyRuntimeConfig } from './runtimeStrategies';

type Member = Pick<
  StrategyRuntimeConfig,
  'enabled' | 'strategyName' | 'strategyConfig' | 'portfolioEntry'
>;

// One live checkpoint and one reservation store per bound portfolio. Never
// change an account-wide policy into a group implicitly during a rollout.
export function validatePortfolioDeployment(strategies: readonly Member[]) {
  const enabled = strategies.filter((s) => s.enabled);
  const portfolios = enabled.filter((s) => s.portfolioEntry);
  if (!portfolios.length) return;
  if (portfolios.length !== 1)
    throw Error('Only one live portfolio is supported per deployment');
  const portfolio = portfolios[0];
  const entry = portfolio.portfolioEntry!;
  if (entry.liveScope !== 'children') {
    if (enabled.length !== 1)
      throw Error(
        'Live portfolio execution requires one enabled strategy in the deployment',
      );
    return;
  }
  const owners = new Set(strategies.map((s) => s.strategyName));
  const children = entry.resolveChildren(portfolio.strategyConfig);
  if (!children.length) throw Error('Missing live portfolio children');
  for (const { entry: child } of children) {
    const name = child.manifest.name;
    if (!name?.trim() || owners.has(name))
      throw Error('Ambiguous live portfolio child identity');
    owners.add(name);
  }
}
