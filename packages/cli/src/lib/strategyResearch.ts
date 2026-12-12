export {
  createStrategyResearchSpec,
  validateStrategyResearchSpec,
} from './strategyResearch/specification';
export { runStrategyResearch } from './strategyResearch/orchestrator';
export {
  createNativeStrategyResearchBackend,
  evaluateResearchSignal,
} from './strategyResearch/native';
export { discoverResearchGate } from './strategyResearch/gates';
export type {
  StrategyResearchSpec,
  ResearchConclusion,
  ResearchState,
  StrategyResearchBackend,
  ResearchDataset,
} from './strategyResearch/types';
