/** Offline shared-portfolio research uses the same native replay as deployments. */
export {
  replayPortfolioStrategy,
  type PortfolioReplayResearchOptions,
  type PortfolioReplayWindow,
} from './replay/portfolioStrategyReplay';
export { runPortfolioDeployment } from './replay/runPortfolioDeployment';
export type { PortfolioCapture } from './portfolio/candidate';
export {
  createPortfolioResearchSelection,
  type PortfolioResearchSelectionConfig,
} from './replay/portfolioResearchSelection';
export {
  summarizePortfolioRisk,
  comparePortfolioRisk,
  matchPortfolioRejectedEntries,
} from './replay/portfolioRiskComparison';
