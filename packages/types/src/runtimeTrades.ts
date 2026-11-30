import type { SimpleOrderLogData, StrategyConfig, TestStat } from './backtest';
import type { MarketUniverse } from './market';
import type { RuntimeStrategyControlState } from './runtimeControls';
import type { RuntimeStrategySelection } from './runtimeDeclarations';
import type { Interval, RuntimeTradeRecord } from './trade';

export interface RuntimeStrategyTradeSummary {
  totalTrades: number;
  activeTrades: number;
  closedTrades: number;
  wins: number;
  losses: number;
  activePnl: number;
  closedPnl: number;
  totalPnl: number;
  symbolConcentrationTop1: number | null;
  symbolConcentrationTop5: number | null;
}

export interface RuntimeStrategyTradeView {
  orderId: string;
  sourceStrategy?: string;
  symbol: string;
  direction: RuntimeTradeRecord['direction'];
  status: RuntimeTradeRecord['status'];
  qty: number;
  entryTimestamp: number;
  entryPrice: number;
  actualEntryPrice: number | null;
  exitTimestamp: number | null;
  exitPrice: number | null;
  actualExitPrice: number | null;
  currentPrice: number | null;
  pnl: number | null;
  durationHours: number | null;
  entrySlippagePercent: number | null;
  exitSlippagePercent: number | null;
  exitType: RuntimeTradeRecord['exitType'] | null;
  takeProfitPrice: number | null;
  stopLossPrice: number | null;
  takeProfitPercent: number | null;
  stopLossPercent: number | null;
  openFee: number | null;
  closeFee: number | null;
  fundingFee: number | null;
  totalFee: number | null;
  lastSyncedAt: number | null;
}

export interface RuntimeSourceStrategySummary {
  name: string;
  trades: number;
  active: number;
  closedPnl: number;
}

export interface RuntimeStrategyRevisionChange {
  timestamp: number;
  strategyRevision: string;
  kind: 'strategy_package' | 'other';
}

export interface RuntimeStrategyView {
  runtimeKey: string;
  strategyName: string;
  strategyModule: string;
  strategyPackage: string;
  strategyPackageVersion: string;
  configId: string;
  strategyRevision: string;
  generation?: string;
  controlState: RuntimeStrategyControlState;
  interval: Interval;
  universe: MarketUniverse;
  accountId?: string;
  accountLabel?: string;
  deploymentId: string;
  deploymentLabel: string;
  selection?: RuntimeStrategySelection;
  policyProfileId?: string;
  runtimeMode: 'CRON' | null;
  makeOrders: boolean;
  connected: boolean;
  enabled: boolean;
  config: StrategyConfig;
  symbols: string[];
  stat: TestStat;
  summary: RuntimeStrategyTradeSummary;
  orderLog: SimpleOrderLogData;
  revisionChanges: RuntimeStrategyRevisionChange[];
  recentTrades: RuntimeStrategyTradeView[];
  orders: RuntimeStrategyTradeView[];
  sourceStrategies?: RuntimeSourceStrategySummary[];
}

export interface RuntimeStrategiesResponse {
  provider: string;
  hours: number;
  generatedAt: number;
  dataSources?: {
    localTrades: number;
    exchangeFallbackTrades: number;
    exchangeErrors: string[];
  };
  strategies: RuntimeStrategyView[];
}
