import type { JevConfig } from './jev';
import { Metrics, MetricThreshold } from './metrics';
import {
  Candle,
  Interval,
  KlineChartItem,
  Direction,
  Connector,
  KlineRequest,
  KlineChartData,
  Order,
  OrderType,
  RuntimeStrategyCloseNotification,
  RuntimeLineage,
  RuntimeSignalEvaluationRecord,
  Signal,
} from './trade';
import type {
  AssetClass,
  FundingRatePoint,
  InstrumentDescriptor,
  MarketUniverse,
} from './market';

export type ExecutionCostSource =
  | 'exchange-account'
  | 'connector-default'
  | 'config'
  | 'historical'
  | 'calibrated'
  | 'fallback'
  | 'disabled'
  | 'unavailable';

export type ExecutionCostQuality = 'full' | 'partial' | 'fallback';

/** Simulation assumptions. Never merge these into a strategy configuration. */
export interface BacktestExecutionCosts {
  fees: { makerRate: number; takerRate: number };
  slippage: {
    baseBps: number;
    spreadMultiplier: number;
    marketImpactBps: number;
    delayRiskMultiplier: number;
  };
  funding: { enabled: boolean };
}

export interface ExecutionCostModel {
  fees: {
    makerRate: number;
    takerRate: number;
    source: ExecutionCostSource;
  };
  funding: {
    enabled: boolean;
    source: ExecutionCostSource;
    points?: number;
    fromTimestamp?: number | null;
    toTimestamp?: number | null;
  };
  slippage: {
    baseBps: number;
    spreadMultiplier: number;
    marketImpactBps: number;
    delayRiskMultiplier: number;
    source: ExecutionCostSource;
  };
  leverage: {
    requested: number;
    effective: number;
    maxAllowed: number | null;
  };
  quality: ExecutionCostQuality;
  capturedAt: number;
}

/** A cycle-local continuation. Only the bound runtime can execute it. */
export interface GroupedEntry {
  symbol: string;
  select(input: {
    count: number;
    breadthPct: number;
    btcHour: number;
  }): number | null;
  submit(fraction: number): Promise<string | Signal>;
}
export type Strategy = (
  candle: KlineChartItem,
  btcCandle: KlineChartItem,
  ethCandle?: KlineChartItem,
  defer?: (offer: GroupedEntry) => void,
) => Promise<string | Signal>;

export interface PreparedPortfolioEntry {
  recoverable?: boolean;
  decision: Extract<
    import('./strategyExecution').StrategyDecision,
    { kind: 'entry' }
  > & { signal: Signal };
  approved: boolean;
  reason: string | null;
  ai?: import('./strategyAdapters').StrategyHookAiContext;
  ml?: import('./strategyAdapters').StrategyHookMlContext;
}

export type PortfolioChildRuntime = Strategy & {
  reconcilePortfolio(): Promise<void>;
  occupiedSymbols?(): Promise<string[]>;
  submitPortfolioEntry(input: {
    offer: PreparedPortfolioEntry;
    fraction?: number;
    /** A failed order may still need to propagate an execution safety error. */
    onOrderError?: (signal: Signal) => void;
    candle: KlineChartItem;
    btcCandle: KlineChartItem;
    confirmation?: {
      price: number;
      qty: number;
      risk: number;
      timestamp: number;
    };
  }): Promise<string | Signal>;
};

export type BacktestDetectorOptimizedStrategy = Strategy & {
  detectorFanoutKey?: string;
  detectorNoSignalSkipReason?: string;
  canFastAdvanceDetectorNoSignal?: boolean;
  advanceDetectorNoSignal?: (
    candle: KlineChartItem,
    btcCandle: KlineChartItem,
    code: string,
  ) => Promise<string | Signal>;
  skipDetectorNoSignal?: (
    candle: KlineChartItem,
    btcCandle: KlineChartItem,
    code: string,
  ) => Promise<string | Signal>;
};

export type BacktestPriceMode = 'mid' | 'close' | 'open';

export interface StrategyConfig {
  /** Reject external AI and ignore archived approvals during independent gate verification. */
  REPLAY_RECOMPUTE_GATE?: boolean;
  PORTFOLIO_POLICY?: import('./portfolio').PortfolioPolicyConfig;
  RESEARCH_ENTRY_POLICY?: import('./research').ResearchEntryPolicy;
  JEV?: JevConfig;
  ENABLE?: boolean;
  INTERVAL?: Interval | string;
  UNIVERSE?: MarketUniverse;
  ACCOUNT_ID?: string;
  BACKTEST_PRICE_MODE?: BacktestPriceMode;
  BACKTEST_ENTRY_DELAY_BARS?: number;
  BACKTEST_EXECUTION_INTERVAL?: Interval;
  BACKTEST_EXECUTION_DELAY_MS?: number;
  ML_ENABLED?: boolean;
  POLICY_PROFILE_ID?: string;
  LEVERAGE?: number;
  /** Decimal one-way fee estimate used by strategy admission/sizing. */
  RISK_FEE_RATE?: number;
  /** One-way adverse slippage estimate used by strategy admission/sizing. */
  RISK_SLIPPAGE_BPS?: number;
  /** Additional one-way impact estimate used by strategy admission/sizing. */
  RISK_MARKET_IMPACT_BPS?: number;
  [key: string]: any;
}
export type StrategyResultConfig = StrategyConfig;
export type StrategyConfigGrid = Record<string, unknown[]>;

export interface RuntimeStrategyConfigSnapshot {
  userConfig: StrategyConfig;
}

/** Append-only replay histories. Read with array methods or indices and clear with length = 0. */
export interface BacktestHistoryStorage {
  numbers(): number[];
  candles<T extends Candle>(seed?: readonly T[]): T[];
}

export interface StrategyCreatorParams {
  closedMarket?: import('./strategyAdapters').ClosedMarketDecision;
  dataRun?: import('./dataProviders').DataRun;
  userName: string;
  connectorName: string;
  symbol: string;
  universe?: MarketUniverse;
  assetClass?: AssetClass;
  instrument?: InstrumentDescriptor;
  accountId?: string;
  deploymentId?: string;
  policyProfileId?: string;
  runtimeConfigId?: string;
  strategyRevision?: string;
  entriesPaused?: boolean;
  runtimeLineage?: RuntimeLineage;
  runtimeConfigSnapshot?: RuntimeStrategyConfigSnapshot;
  config: StrategyConfig;
  connector: Connector;
  data: KlineChartData;
  btcData: KlineChartData;
  ethData?: KlineChartData;
  btcBinanceData?: KlineChartData;
  btcCoinbaseData?: KlineChartData;
  backtestExecutionMarketData?: {
    interval: Interval;
    data: KlineChartData;
    btcData?: KlineChartData;
    dataByTimestamp?: Map<number, KlineChartItem>;
    btcDataByTimestamp?: Map<number, KlineChartItem>;
  };
  backtestHistory?: BacktestHistoryStorage;
  sharedIndicatorsReplayKey?: string;
  sharedStrategyStateKey?: string;
  portfolioShadow?: true;
  portfolioLive?: {
    policy: import('./portfolio').PortfolioPolicyConfig;
    offer(entry: PreparedPortfolioEntry): void;
  };
  /** Historical composition may defer eligible submissions until the batch is complete. */
  selectReplayEntry?: (input: {
    decision: Extract<
      import('./strategyExecution').StrategyDecision,
      { kind: 'entry' }
    >;
    signal: Signal;
    approved: boolean;
    reason: string | null;
    /** Filled only by a validated portfolio replay selection. */
    fraction?: number;
    recoverable?: boolean;
  }) => Promise<boolean>;
  onRuntimeClose?: (event: RuntimeStrategyCloseNotification) => void;
}

export interface StrategyCreator {
  (params: StrategyCreatorParams): Promise<Strategy>;
  detectorKey?: (config: StrategyConfig) => string | undefined;
  detectorNoSignalSkipReason?: string;
}

export type TestingOptions = Pick<KlineRequest, 'start' | 'end'> & {
  preloadStart?: number;
};

export interface BacktestRunConfig {
  strategyName: string;
  strategyConfig: StrategyConfig;
  connectorName: string;
}

export interface Test extends BacktestRunConfig {
  dataRun?: import('./dataProviders').DataRun;
  executionCosts?: BacktestExecutionCosts;
  executionCostsCacheOnly?: boolean;
  userName: string;
  name: string;
  testId: string;
  testSuiteId: string;
  configId?: string;
  symbol: string;
  universe?: MarketUniverse;
  assetClass?: AssetClass;
  instrument?: InstrumentDescriptor;
  accountId?: string;
  deploymentId?: string;
  policyProfileId?: string;
  executionCostModel?: ExecutionCostModel;
  interval?: Interval;
  options: TestingOptions;
  ml?: boolean;
  ai?: boolean;
  fast?: boolean;
  collectReplaySignalEvaluations?: boolean;
  researchTrace?: boolean;
  chunkId?: string;
  backtestRunId?: string;
  backtestTestKey?: string;
  timeoutMs?: number;
}

export type TestSuite = Test[];

export interface CliBacktestRun {
  id: string;
  researchStudy?: string;
  userName: string;
  strategyName: string;
  configId: string;
  connector: string;
  interval: string;
  startTime: number;
  endTime: number;
  symbols: string[];
  settings: Record<string, boolean | number | string>;
  parameters: { name: string; values: string[]; truncated: boolean }[];
  status: 'running' | 'completed' | 'cancelled' | 'failed';
  completed: number;
  total: number;
  startedAt: string;
  updatedAt: string;
}

export interface TestStat extends Metrics {
  score?: number;
}

export interface StrategyResultEntry {
  config: StrategyResultConfig;
  stats: TestStat;
}

export type StrategyResults = Record<string, StrategyResultEntry>;

export interface MinimalStat {
  amount: number;
  profit: number;
  orders: number;
}

export const BACKTEST_WARNING_CODES = {
  TAKE_PROFIT_CROSSED_BEFORE_ENTRY: 'TAKE_PROFIT_CROSSED_BEFORE_ENTRY',
} as const;

export type BacktestWarningCode =
  (typeof BACKTEST_WARNING_CODES)[keyof typeof BACKTEST_WARNING_CODES];

export type BacktestWarningCounts = Partial<
  Record<BacktestWarningCode, number>
>;

export type CoreResearchTraceEvent =
  | {
      schema: 'tradejs-core-research-trace/v1';
      event: 'signal_emitted' | 'entry_rejected' | 'entry_executed';
      reason?: string;
      researchEntryDecision?: import('./research').ResearchEntryDecision;
      timestamp: number;
      strategy: string;
      symbol: string;
      direction: Direction;
      setupIdentity: string;
      setupIdentitySource: 'strategy-context' | 'signal-time-fallback';
      signalId: string;
      configId?: string;
      backtestRunId?: string;
      backtestTestKey?: string;
    }
  | {
      schema: 'tradejs-core-research-trace/v1';
      event: 'position_exited';
      timestamp: number;
      strategy: string;
      symbol: string;
      direction: Direction;
      setupIdentity: string;
      setupIdentitySource: 'strategy-context' | 'signal-time-fallback';
      signalId: string;
      configId?: string;
      backtestRunId?: string;
      backtestTestKey?: string;
      netProfit: number;
      exitReason: TestTradeExitReason;
      exitCode?: string;
    }
  | {
      schema: 'tradejs-core-research-trace/v1';
      event: 'skip_summary';
      timestamp: number;
      strategy: string;
      symbol: string;
      configId?: string;
      backtestRunId?: string;
      backtestTestKey?: string;
      skipCounts: Record<string, number>;
    };

export interface TestingBoxResult {
  orderLogId: string;
  stat: MinimalStat;
  inlineOrderLog?: OrderLogData;
  inlinePositionLog?: PositionLogData;
  inlineReplaySignalEvaluations?: RuntimeSignalEvaluationRecord[];
  dataSummary?: {
    decisions: number;
    /** Decision timestamps in milliseconds. One field can be available while another is still warming up. */
    firstAsOf?: number;
    coverage?: Record<
      string,
      Record<
        string,
        {
          available: number;
          missing: Record<string, number>;
        }
      >
    >;
    hash: string;
    statuses: Record<
      string,
      Partial<Record<import('./dataProviders').DataStatus, number>>
    >;
    last: import('./dataProviders').DataDecision;
  };
  researchTraceSummary?: {
    events: Record<string, number>;
    skipCounts: Record<string, number>;
  };
  executionCostModel?: ExecutionCostModel;
  warningCounts?: BacktestWarningCounts;
}

export type TestingBox = (test: Test) => Promise<TestingBoxResult | null>;

export interface TestWorkerResult extends TestingBoxResult {
  test: Test;
}

export interface CompletedTest extends Omit<TestWorkerResult, 'stat'> {
  stat: TestStat;
}

export type OrderLog = Order & {
  type: OrderType;
  profit: number;
  amount: number;
  fee?: number;
  index: number;
  executionSlippageStage?: 'entry' | 'exit';
  executionSlippageBps?: number | null;
  executionBaseSlippageBps?: number | null;
  executionSpreadBps?: number | null;
  executionSpreadSlippageBps?: number | null;
  executionMarketImpactBps?: number | null;
  executionDelayRiskBps?: number | null;
};

export type OrderLogData = OrderLog[];

export type SimpleOrderLogData = [number, number][];

export interface TestResult extends Omit<CompletedTest, 'orderLogId'> {
  orderLog: SimpleOrderLogData;
}

export interface PositionLog {
  direction: Direction;
  open: { amount: number; timestamp: number };
  close: { amount: number; timestamp: number };
  /** Canonical rounded realized PnL for this completed position cycle. */
  netProfit?: number;
}

export type PositionLogData = PositionLog[];

export type TestThresholds = Record<keyof TestStat, MetricThreshold>;

export type TestThresholdsKey = keyof TestThresholds;

export interface TestConnector extends Connector {
  /** Synchronous check of the simulator's current position, including same-bar fills. */
  hasOpenPosition?: () => boolean;
  /** Exact simulated cash change, including fees, funding and realized exits. */
  getSimulationCashDelta?: () => number;
  /** Native simulated funding settlement at an observed replay clock/price. */
  settleSimulationFunding?: (candle: Candle) => void;
  getResult: () => Promise<TestingBoxResult>;
  checkTp: (candle: Candle) => Promise<void>;
  checkSl: (candle: Candle) => Promise<void>;
  checkExits: (candle: Candle) => Promise<void>;
  drainMlResultsBatch: () => Promise<TestClosedSignalResult[]>;
}

export type TestTradeExitReason = 'take_profit' | 'stop_loss' | 'exit';

export interface TestTradeResult {
  signalId: string;
  /** Stable id shared by every entry leg belonging to one position lifecycle. */
  positionCycleId?: string;
  direction: Direction;
  qty: number;
  closedQty: number;
  entryTimestamp: number;
  exitTimestamp: number;
  exitReason: TestTradeExitReason;
  /** Strategy decision code for explicit exits; absent for simulator TP/SL exits. */
  exitCode?: string;
  requestedEntryPrice: number;
  entryPrice: number;
  requestedExitPrice: number | null;
  exitPrice: number | null;
  grossProfit: number;
  netProfit: number;
  openFee: number;
  closeFee: number;
  fundingFee: number | null;
  totalFee: number;
  entrySlippagePrice: number;
  entrySlippageBps: number;
  entryBaseSlippageBps: number;
  entrySpreadBps: number;
  entrySpreadSlippageBps: number;
  entryMarketImpactBps: number;
  entryDelayRiskBps: number | null;
  entrySlippageCost: number;
  exitSlippagePrice: number | null;
  exitSlippageBps: number | null;
  exitBaseSlippageBps: number | null;
  exitSpreadBps: number | null;
  exitSpreadSlippageBps: number | null;
  exitMarketImpactBps: number | null;
  exitDelayRiskBps: number | null;
  exitSlippageCost: number;
  totalSlippageCost: number;
}

export interface TestClosedSignalResult {
  signalId: string;
  profit: number;
  tradeResult?: TestTradeResult;
}

export interface TestConnectorContext {
  userName?: string;
  mlEnabled?: boolean;
  aiEnabled?: boolean;
  fastMode?: boolean;
  instrument?: InstrumentDescriptor;
  executionCostModel?: ExecutionCostModel;
  fundingRates?: FundingRatePoint[];
}

export type TestConnectorCreator = (
  connector: Connector,
  context?: TestConnectorContext,
) => TestConnector;

export type ChartColor = string;
export interface TestCompare {
  testResult: TestResult;
  color: ChartColor;
}

export type TestCompareList = TestCompare[];

export type OnChangeCompare = (testId: string) => void;
