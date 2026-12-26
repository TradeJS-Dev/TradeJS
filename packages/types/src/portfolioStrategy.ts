import type { StrategyConfig } from './backtest';
import type {
  StrategyManifest,
  StrategyRegistryEntry,
} from './strategyAdapters';
import type { Candle, Direction } from './trade';

export interface PortfolioEntryCandidate {
  id: string;
  strategy: string;
  symbol: string;
  direction: Direction;
  stop: number;
  targets: readonly number[];
  pattern?: string;
  /** True only for an otherwise admissible local quality rejection. */
  recoverable?: boolean;
  gate: {
    approved: boolean;
    reason: string | null;
    rawQuality: number | null;
    explicitHardBlock: boolean;
  };
}

export interface PortfolioEntryBatch {
  closedAt: number;
  candidates: readonly PortfolioEntryCandidate[];
  config?: StrategyConfig;
  capacity?: { occupied: readonly string[]; available: number };
  /** Percentage of rising USDT perpetuals on the last closed M15 bar. */
  breadthPct?: number;
  market: {
    candle(symbol: string, barsAgo: number): Candle | undefined;
  };
}

export interface PortfolioEntrySelection {
  ranked: readonly string[];
  /** A reduction is mandatory for any direct soft rejection admitted by the policy. */
  reductions?: readonly { candidateId: string; fraction: number }[];
  pending: readonly { candidateId: string; confirmAt: number }[];
}

export interface PortfolioReplayExecution {
  maxPositions: number;
  feeRate: number;
  slippageBps: number;
}

export interface PortfolioConfirmation {
  candidate: PortfolioEntryCandidate;
  candle: Candle;
  openingPrice: number;
  minNetRewardToRisk: number;
  /** Effective config of the portfolio entry. Older hosts may omit it. */
  config?: StrategyConfig;
}

export interface PortfolioChildStrategy {
  entry: StrategyRegistryEntry;
  config: StrategyConfig;
}

export interface PortfolioStrategyEntry<TConfig extends StrategyConfig = any> {
  kind: 'portfolio';
  /** Opt into a child-only capacity limit with distinct child ownership in a shared deployment. */
  liveScope?: 'children';
  manifest: StrategyManifest;
  defaults: TConfig;
  parseConfig(input: unknown): TConfig;
  resolveChildren(config: TConfig): readonly PortfolioChildStrategy[];
  requiresMarketBreadth?(config: TConfig): boolean;
  selectEntries(batch: PortfolioEntryBatch): PortfolioEntrySelection;
  confirmEntry(
    input: PortfolioConfirmation,
  ): { qty: number; risk: number } | null;
  execution: PortfolioReplayExecution;
}
