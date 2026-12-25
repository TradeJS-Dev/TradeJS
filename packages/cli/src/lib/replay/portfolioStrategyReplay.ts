import assert from 'node:assert/strict';
import {
  createPortfolioReplayAccount,
  type ReplayAccountConfig,
} from './portfolioReplayAccount';
import {
  createDiskBacktestHistory,
  createTestConnector,
} from '@tradejs/node/backtest';
import {
  createStrategyRuntime,
  releaseStrategyIndicatorsReplayCache,
  releaseStrategyReplayCache,
  withReplayStrategyManifests,
} from '@tradejs/node/strategies';
import type {
  Connector,
  Direction,
  InstrumentDescriptor,
  PortfolioEntryBatch,
  PortfolioEntryCandidate,
  PortfolioEntrySelection,
  PortfolioStrategyEntry,
  Signal,
  Strategy,
  StrategyConfig,
  TestTradeResult,
} from '@tradejs/types';
import { marketBreadth } from '../portfolio/marketBreadth';
import { validatePortfolioSelection } from '../portfolio/selection';
import { choosePortfolioEntries } from './portfolioSelection';
import {
  openPortfolioSnapshot,
  visiblePortfolioHistory,
} from './portfolioSnapshot';

import {
  toPortfolioCandidate,
  portfolioReplayDecisionKey,
  type PortfolioCapture,
} from '../portfolio/candidate';

type TestConnector = ReturnType<typeof createTestConnector>;
type Offer = {
  runtime: ChildRuntime;
  captured: PortfolioCapture;
  candidate: PortfolioEntryCandidate;
};
type ChildRuntime = {
  name: string;
  symbol: string;
  ratio: number;
  availableAt: number;
  executionTime: number;
  test: TestConnector;
  run: Strategy;
  minimumRR: Readonly<Record<Direction, number>>;
  requestedRisk: number;
  capture?: (entry: Offer) => Promise<boolean>;
  position?: {
    signalId: string;
    delayed: boolean;
    risk: number;
    enteredAt: number;
    originalStop?: number;
    planned?: number;
  };
  executionOffer?: Offer;
  uncertainSubmission?: { error: unknown };
};

export interface PortfolioReplayResearchOptions extends ReplayAccountConfig {
  instruments?: Readonly<Record<string, InstrumentDescriptor>>;
  historyFactory?: (
    folder: string,
  ) => ReturnType<typeof createDiskBacktestHistory>;
  selectEntries?: (
    batch: PortfolioEntryBatch,
    captures: readonly PortfolioCapture[],
    capacity: {
      readonly occupied: readonly string[];
      readonly available: number;
    },
  ) => PortfolioEntrySelection | Promise<PortfolioEntrySelection>;
  onCapture?: (
    capture: PortfolioCapture,
    context: { knownAt: number },
  ) => void | Promise<void>;
}

/** Market screen using native simulation even when a historical runtime lacks account telemetry. */
export interface MarketReplayOptions
  extends Pick<
    PortfolioReplayResearchOptions,
    'instruments' | 'selectEntries' | 'onCapture' | 'historyFactory'
  > {
  funding: 'disabled' | 'historical';
  /** Independent strategies can reuse a native signal ID on different symbols. */
  scopeIdsBySymbol?: boolean;
  recordOrders?: (
    symbol: string,
    test: TestConnector,
    create: () => TestConnector,
  ) => void;
  maxHoldBars?: number;
}
export interface PortfolioReplayWindow {
  symbols: readonly string[];
  activeFrom: Readonly<Record<string, number>>;
  start: number;
  end: number;
  warmupBars: number;
}

const step = 15 * 60_000;

const unavailable = async () => {
  throw new Error('Operation outside portfolio simulation');
};
const offlineConnector: Connector = {
  universe: 'crypto',
  capabilities: { supportedUniverses: ['crypto'], defaultUniverse: 'crypto' },
  listInstruments: async () => [],
  getTickers: async () => [],
  kline: unavailable,
  getState: unavailable,
  setState: unavailable,
  getPosition: unavailable,
  getPositions: unavailable,
  placeOrder: unavailable,
  setTakeProfits: unavailable,
  setStopLoss: unavailable,
  closePosition: unavailable,
};

export async function replayPortfolioStrategy({
  entry,
  config,
  userName,
  connectorName,
  snapshotDirectory,
  window,
  progress,
  research,
  marketStudy,
}: {
  entry: PortfolioStrategyEntry;
  config: StrategyConfig;
  userName: string;
  connectorName: string;
  snapshotDirectory: string;
  window: PortfolioReplayWindow;
  progress?: (event: { time: number; offered: number; filled: number }) => void;
  research?: PortfolioReplayResearchOptions;
  marketStudy?: MarketReplayOptions;
}) {
  assert.ok(!(marketStudy && research), 'Choose exactly one replay mode');
  if (marketStudy?.maxHoldBars !== undefined)
    assert.ok(
      Number.isSafeInteger(marketStudy.maxHoldBars) &&
        marketStudy.maxHoldBars > 0,
    );
  const study = marketStudy ?? research;
  // Scope only the research join keys. The connector keeps its native IDs.
  const studyId = (symbol: string, id: string) =>
    marketStudy?.scopeIdsBySymbol ? JSON.stringify([symbol, id]) : id;
  if (research) {
    assert.ok(
      Number.isFinite(research.startingCapitalUsdt) &&
        research.startingCapitalUsdt > 0,
    );
    assert.ok(
      research.shortInitialRiskLimitUsdt === undefined ||
        (Number.isFinite(research.shortInitialRiskLimitUsdt) &&
          research.shortInitialRiskLimitUsdt >= 0),
    );
  }
  const children = entry.resolveChildren(config);
  return withReplayStrategyManifests(
    children.map(({ entry }) => entry),
    async () => {
      const names = children.map(({ entry: child }) => child.manifest.name);
      assert.ok(
        names.length > 0 && new Set(names).size === names.length,
        'Expected unique child strategies',
      );
      const { start, end, symbols, activeFrom, warmupBars } = window;
      assert.ok(start < end && start % step === 0 && end % step === 0);
      assert.ok(
        new Set(symbols).size === symbols.length &&
          symbols.includes('BTCUSDT') &&
          symbols.includes('ETHUSDT'),
      );
      const tape = openPortfolioSnapshot(snapshotDirectory, symbols);
      const history = (study?.historyFactory ?? createDiskBacktestHistory)(
        snapshotDirectory,
      );
      const replayKey = `portfolio-replay:${entry.manifest.name}:${start}:${end}`;
      const { feeRate, slippageBps, maxPositions } = entry.execution;
      const account = research
        ? createPortfolioReplayAccount(research, feeRate)
        : undefined;
      const syncCash = (runtime: ChildRuntime) => {
        if (!account) return;
        assert.ok(
          runtime.test.getSimulationCashDelta,
          'Native cash observation is unavailable',
        );
        account.syncCash(
          `${runtime.name}:${runtime.symbol}`,
          runtime.test.getSimulationCashDelta(),
        );
      };
      const reserve = (
        offer: Offer,
        qty: number,
        price: number,
        timestamp: number,
        phase: 'pending' | 'submit',
      ) => {
        if (!account) return true;
        const { candidate, runtime } = offer;
        syncCash(runtime);
        return account.reserve({
          signalId: candidate.id,
          decisionKey: portfolioReplayDecisionKey(offer.captured),
          symbol: runtime.symbol,
          direction: candidate.direction,
          timestamp,
          phase,
          qty,
          price,
          originalStop: candidate.stop,
          requestedRisk: runtime.requestedRisk,
        });
      };
      try {
        const primary = tape.candles(15);
        const tables = new Map([[15, primary]]);
        const first = (start - primary.first) / step;
        const last = (end - primary.first) / step;
        assert.ok(
          first >= warmupBars && last <= primary.series.get('BTCUSDT')!.length,
          'Replay exceeds snapshot coverage',
        );
        const marketBar = (symbol: string, index: number, interval = 15) =>
          tables.get(interval)?.series.get(symbol)?.at(index);
        const funding = new Map(
          symbols.map((symbol) => [
            symbol,
            marketStudy?.funding === 'disabled'
              ? []
              : tape.funding(symbol, Math.max(start, activeFrom[symbol]), end),
          ]),
        );
        const starting = new Map<number, ChildRuntime[]>();
        const all: ChildRuntime[] = [];

        for (const { entry: child, config: childConfig } of children) {
          const name = child.manifest.name;
          const interval = Number(childConfig.INTERVAL);
          const ratio = interval / 15;
          assert.ok(
            Number.isSafeInteger(ratio) &&
              ratio > 0 &&
              warmupBars % ratio === 0,
            name,
          );
          if (!tables.has(interval))
            tables.set(interval, tape.candles(interval));
          const table = tables.get(interval)!;
          assert.equal(table.first, primary.first, name);
          const executionConfig = child.parseConfig({
            ...childConfig,
            ENV: 'PARITY',
            MAKE_ORDERS: true,
          });
          const create = createStrategyRuntime({
            strategyName: name,
            defaults: child.defaults,
            createCore: child.createCore,
            manifest: child.manifest,
            detectorKey: child.detectorKey,
            detectorNoSignalSkipReason: child.detectorNoSignalSkipReason,
          });

          for (const symbol of symbols) {
            const availableAt = Math.max(start, activeFrom[symbol]);
            assert.ok(
              Number.isSafeInteger(availableAt) &&
                availableAt % (interval * 60_000) === 0,
              symbol,
            );
            if (availableAt >= end) continue;
            const ready = (availableAt - primary.first) / step;
            const warm = (key: string) =>
              visiblePortfolioHistory(
                table.series.get(key)!,
                (ready - warmupBars) / ratio,
                ready / ratio,
              );
            const rates = funding.get(symbol)!;
            const makeConnector = () =>
              createTestConnector(offlineConnector, {
                instrument: study?.instruments?.[symbol],
                aiEnabled: true,
                fastMode: true,
                fundingRates: rates,
                executionCostModel: {
                  fees: {
                    makerRate: feeRate,
                    takerRate: feeRate,
                    source: 'config',
                  },
                  slippage: {
                    baseBps: slippageBps,
                    spreadMultiplier: 0,
                    marketImpactBps: 0,
                    delayRiskMultiplier: 0,
                    source: 'config',
                  },
                  funding: {
                    enabled: marketStudy?.funding !== 'disabled',
                    source:
                      marketStudy?.funding === 'disabled'
                        ? 'disabled'
                        : 'historical',
                    points: rates.length,
                  },
                  leverage: {
                    requested: executionConfig.LEVERAGE,
                    effective: executionConfig.LEVERAGE,
                    maxAllowed: null,
                  },
                  quality: 'full',
                  capturedAt: 0,
                },
              });
            const test = makeConnector();
            marketStudy?.recordOrders?.(symbol, test, makeConnector);
            const runtime: ChildRuntime = {
              name,
              symbol,
              ratio,
              availableAt,
              test,
              executionTime: availableAt,
              requestedRisk: Number(executionConfig.MAX_LOSS_VALUE),
              minimumRR: {
                LONG: Number(executionConfig.LONG?.minRiskRatio),
                SHORT: Number(executionConfig.SHORT?.minRiskRatio),
              },
              run: await create({
                userName,
                connectorName,
                symbol,
                universe: 'crypto',
                assetClass: 'crypto',
                config: executionConfig,
                policyProfileId: executionConfig.POLICY_PROFILE_ID,
                runtimeConfigSnapshot: { userConfig: {} },
                sharedIndicatorsReplayKey: `${replayKey}:${symbol}:${interval}`,
                backtestHistory: history,
                data: warm(symbol),
                btcData: warm('BTCUSDT'),
                ethData: warm('ETHUSDT'),
                connector: test,
                async selectReplayEntry(captured) {
                  await study?.onCapture?.(captured, {
                    knownAt: runtime.executionTime + step,
                  });
                  const candidate = toPortfolioCandidate(
                    captured,
                    name,
                    symbol,
                  );
                  return runtime.capture!({
                    candidate: marketStudy?.scopeIdsBySymbol
                      ? { ...candidate, id: studyId(symbol, candidate.id) }
                      : candidate,
                    captured,
                    runtime,
                  });
                },
              }),
            };
            if (ratio > 1 || study) {
              const { placeOrder, closePosition } = test;
              test.placeOrder = (order) =>
                placeOrder({
                  ...order,
                  timestamp: Math.max(
                    order.timestamp,
                    runtime.executionTime + (study ? step : 0),
                  ),
                });
              test.closePosition = (order) =>
                closePosition({
                  ...order,
                  timestamp: Math.max(
                    order.timestamp,
                    runtime.executionTime + (study ? step : 0),
                  ),
                });
            }
            if (research) {
              const nativePlaceOrder = test.placeOrder;
              const rejected = new Error(
                'RESEARCH_PORTFOLIO_ADMISSION_REJECTED',
              );
              test.placeOrder = async (order) => {
                const offer = runtime.executionOffer;
                assert.ok(offer, 'Research order without captured decision');
                let beforeSubmitCompleted = false;
                try {
                  const accepted = await nativePlaceOrder({
                    ...order,
                    beforeSubmit: async (facts) => {
                      assert.ok(
                        typeof facts.executionPrice === 'number',
                        'Missing normalized execution price',
                      );
                      if (
                        !reserve(
                          offer,
                          facts.qty,
                          facts.executionPrice,
                          Math.max(
                            order.timestamp,
                            runtime.executionTime + step,
                          ),
                          'submit',
                        )
                      )
                        throw rejected;
                      await order.beforeSubmit?.(facts);
                      beforeSubmitCompleted = true;
                    },
                  });
                  if (!accepted) account?.release(offer.candidate.id);
                  else account?.confirmFill(offer.candidate.id);
                  syncCash(runtime);
                  return accepted;
                } catch (error) {
                  if (error === rejected) return false;
                  if (!beforeSubmitCompleted)
                    account?.release(offer.candidate.id);
                  else runtime.uncertainSubmission = { error };
                  throw error;
                }
              };
            }
            const existing = starting.get(ready);
            if (existing) existing.push(runtime);
            else starting.set(ready, [runtime]);
            all.push(runtime);
          }
        }

        const trades: {
          strategy: string;
          symbol: string;
          direction: Direction;
          entry: number;
          exit: number;
          pnl: number;
          funding: number;
          slippage: number;
          fee: number;
          qty: number;
          entryPrice: number;
          requestedRisk: number;
          signalId?: string;
          decisionKey?: string;
          originalStop?: number;
          initialStopRisk?: number;
          plannedRisk?: number;
          nativeTradeResult?: TestTradeResult;
          forcedClose?: boolean;
          outcomeKnownAt?: number;
          exception: boolean;
          delayed: boolean;
          earlyExit: boolean;
        }[] = [];
        const pending = new Map<number, Offer[]>();
        const live: ChildRuntime[] = [];
        const occupied = new Set<string>();
        let offered = 0;
        let filled = 0;
        let delayedFilled = 0;
        let maxOpenPositions = 0;

        const collect = async (runtime: ChildRuntime, forcedClose = false) => {
          for (const record of await runtime.test.drainMlResultsBatch()) {
            const result = record.tradeResult;
            const position = runtime.position;
            assert.ok(
              result && position && record.signalId === position.signalId,
              'Exit without matching candidate',
            );
            runtime.position = undefined;
            occupied.delete(runtime.symbol);
            const allocation = account?.allocation(position.signalId);
            const researchFacts = research
              ? (() => {
                  assert.ok(
                    allocation,
                    'Closed position without risk reservation',
                  );
                  return {
                    signalId: position.signalId,
                    decisionKey: allocation.decisionKey,
                    originalStop: allocation.originalStop,
                    initialStopRisk: allocation.initialRisk,
                    nativeTradeResult: result,
                    forcedClose,
                    outcomeKnownAt:
                      result.exitTimestamp +
                      (result.exitReason === 'exit' ? 0 : step),
                  };
                })()
              : {};
            account?.release(position.signalId);
            syncCash(runtime);
            trades.push({
              ...(marketStudy
                ? {
                    signalId: studyId(runtime.symbol, position.signalId),
                    originalStop: position.originalStop,
                    plannedRisk: position.planned,
                    forcedClose,
                    outcomeKnownAt: Math.min(
                      end,
                      result.exitTimestamp +
                        (result.exitReason === 'exit' ? 0 : step),
                    ),
                  }
                : {}),
              strategy: runtime.name,
              symbol: runtime.symbol,
              direction: result.direction,
              entry: result.entryTimestamp,
              exit: result.exitTimestamp,
              pnl: result.netProfit,
              funding: result.fundingFee ?? 0,
              slippage: result.totalSlippageCost ?? 0,
              fee: result.openFee + result.closeFee,
              qty: result.qty,
              entryPrice: result.entryPrice,
              requestedRisk: position.risk,
              ...researchFacts,
              exception: position.delayed,
              delayed: position.delayed,
              earlyExit: false,
            });
          }
        };
        const claim = (
          runtime: ChildRuntime,
          signal: Signal,
          risk: number,
          delayed: boolean,
        ) => {
          assert.ok(
            !occupied.has(runtime.symbol) && occupied.size < maxPositions,
          );
          occupied.add(runtime.symbol);
          runtime.position = {
            signalId: signal.signalId,
            risk:
              marketStudy && !delayed
                ? signal.riskDecision?.maxLossValue ?? risk
                : risk,
            delayed,
            enteredAt: runtime.executionTime + step,
            originalStop: signal.prices?.stopLossPrice ?? undefined,
            planned: delayed
              ? undefined
              : signal.riskDecision?.plannedLossValue ?? undefined,
          };
          filled++;
          if (delayed) delayedFilled++;
        };
        const checkCapacity = (symbol: string) =>
          occupied.size < maxPositions && !occupied.has(symbol);

        for (let index = first; index < last; index++) {
          const newlyListed = starting.get(index);
          if (newlyListed) live.push(...newlyListed);
          const time = primary.first + index * step;
          const due = pending.get(time);
          pending.delete(time);
          for (const { captured, candidate, runtime } of due ?? []) {
            const candle = marketBar(runtime.symbol, index - 1)!;
            const openingPrice = marketBar(runtime.symbol, index)!.open;
            const sized = entry.confirmEntry({
              candidate,
              candle,
              openingPrice,
              minNetRewardToRisk: runtime.minimumRR[candidate.direction],
              config,
            });
            if (!sized || !checkCapacity(runtime.symbol)) {
              account?.release(candidate.id);
              continue;
            }
            assert.ok(
              Number.isFinite(sized.qty) &&
                sized.qty > 0 &&
                Number.isFinite(sized.risk) &&
                sized.risk > 0,
            );
            const { signal, decision } = captured;
            runtime.executionOffer = { captured, candidate, runtime };
            let placed: boolean;
            try {
              placed = await runtime.test.placeOrder({
                symbol: runtime.symbol,
                price: openingPrice,
                qty: sized.qty,
                direction: candidate.direction,
                timestamp: time,
                signal,
              });
            } finally {
              runtime.executionOffer = undefined;
            }
            if (!placed) {
              account?.release(candidate.id);
              continue;
            }
            assert.ok(
              await runtime.test.setTakeProfits({
                symbol: runtime.symbol,
                direction: candidate.direction,
                takeProfits: decision.orderPlan.takeProfits,
              }),
            );
            assert.ok(
              await runtime.test.setStopLoss({
                symbol: runtime.symbol,
                direction: candidate.direction,
                stopLossPrice: candidate.stop,
              }),
            );
            if (marketStudy) runtime.executionTime = time - step;
            claim(runtime, signal, sized.risk, true);
          }
          for (const runtime of live) {
            if (!runtime.position) continue;
            await runtime.test.checkExits(marketBar(runtime.symbol, index)!);
            await collect(runtime);
            if (
              marketStudy?.maxHoldBars &&
              runtime.position &&
              time + step >=
                runtime.position.enteredAt + marketStudy.maxHoldBars * step
            ) {
              const position = await runtime.test.getPosition(runtime.symbol);
              assert.ok(position);
              await runtime.test.closePosition({
                ...position,
                timestamp: time + step,
                price: marketBar(runtime.symbol, index)!.close,
              });
              await collect(runtime);
              assert.ok(!runtime.position, 'Timed exit was not filled');
            }
            if (research && runtime.position) {
              const candle = marketBar(runtime.symbol, index)!;
              assert.ok(
                runtime.test.settleSimulationFunding,
                'Native funding settlement is unavailable',
              );
              runtime.test.settleSimulationFunding({
                ...candle,
                timestamp: time + step,
                open: candle.close,
              });
              syncCash(runtime);
            }
          }

          if (index < last - 1) {
            await choosePortfolioEntries<string | Signal, Offer>(
              live
                .filter((runtime) => (index + 1) % runtime.ratio === 0)
                .map((runtime) => async (capture) => {
                  const barIndex = (index + 1) / runtime.ratio - 1;
                  const at = (symbol: string) =>
                    marketBar(symbol, barIndex, runtime.ratio * 15)!;
                  runtime.capture = capture;
                  runtime.executionTime = time;
                  try {
                    return await runtime.run(
                      at(runtime.symbol),
                      at('BTCUSDT'),
                      at('ETHUSDT'),
                    );
                  } finally {
                    runtime.capture = undefined;
                  }
                }),
              async (offers) => {
                for (const runtime of live) {
                  if (
                    runtime.position &&
                    !(await runtime.test.getPosition(runtime.symbol))
                  ) {
                    await collect(runtime);
                  }
                }
                if (!offers.length) return;
                const batch: PortfolioEntryBatch = {
                  closedAt: time + step,
                  candidates: offers.map(({ entry: offer }) => offer.candidate),
                  market: {
                    candle: (symbol, barsAgo) =>
                      Number.isSafeInteger(barsAgo) && barsAgo >= 0
                        ? marketBar(symbol, index - barsAgo)
                        : undefined,
                  },
                };
                batch.config = config;
                batch.capacity = {
                  occupied: [...occupied],
                  available: maxPositions - occupied.size,
                };
                if (entry.requiresMarketBreadth?.(config))
                  batch.breadthPct = marketBreadth(
                    symbols,
                    batch.market.candle,
                    batch.closedAt,
                  );
                const selection = study?.selectEntries
                  ? await study.selectEntries(
                      batch,
                      offers.map(({ entry: offer }) => offer.captured),
                      {
                        occupied: [...occupied],
                        available: maxPositions - occupied.size,
                      },
                    )
                  : entry.selectEntries(batch);
                const reductions = validatePortfolioSelection(
                  batch,
                  selection,
                  step,
                );
                offered += selection.ranked.length + selection.pending.length;
                const byId = new Map(
                  offers.map((offer) => [offer.entry.candidate.id, offer]),
                );
                assert.equal(
                  byId.size,
                  offers.length,
                  'Duplicate signal identity',
                );
                for (const { candidateId, confirmAt } of selection.pending) {
                  if (confirmAt >= end) continue;
                  const pendingOffer = byId.get(candidateId)!.entry;
                  const plannedPrice =
                    pendingOffer.captured.decision.entryContext.prices
                      .currentPrice;
                  const adversePrice =
                    plannedPrice *
                    (1 +
                      ((pendingOffer.candidate.direction === 'LONG' ? 1 : -1) *
                        slippageBps) /
                        10000);
                  if (
                    !reserve(
                      pendingOffer,
                      pendingOffer.captured.decision.orderPlan.qty,
                      adversePrice,
                      batch.closedAt,
                      'pending',
                    )
                  )
                    continue;
                  if (!pending.has(confirmAt)) pending.set(confirmAt, []);
                  pending.get(confirmAt)!.push(byId.get(candidateId)!.entry);
                }
                for (const id of selection.ranked) {
                  const offer = byId.get(id)!;
                  const {
                    runtime,
                    captured: { signal },
                  } = offer.entry;
                  if (!checkCapacity(runtime.symbol)) continue;
                  assert.equal(
                    await runtime.test.getPosition(runtime.symbol),
                    null,
                  );
                  const fraction = reductions.get(id);
                  if (fraction !== undefined) {
                    if (offer.entry.captured.approved)
                      offer.entry.captured.decision.orderPlan.qty *= fraction;
                    else offer.entry.captured.fraction = fraction;
                  }
                  runtime.executionOffer = offer.entry;
                  let outcome: string | Signal;
                  try {
                    outcome = await offer.submit();
                  } finally {
                    runtime.executionOffer = undefined;
                  }
                  if (runtime.uncertainSubmission)
                    throw runtime.uncertainSubmission.error;
                  if (await runtime.test.getPosition(runtime.symbol)) {
                    claim(
                      runtime,
                      signal,
                      Number(config.MAX_LOSS_VALUE) * (fraction ?? 1),
                      false,
                    );
                  } else if (
                    typeof outcome !== 'string' &&
                    outcome.orderStatus === 'completed'
                  ) {
                    throw new Error(`Completed without a position: ${id}`);
                  }
                }
              },
            );
          }
          maxOpenPositions = Math.max(maxOpenPositions, occupied.size);
          if (research) {
            let unrealized = 0;
            for (const runtime of live) {
              if (!runtime.position) continue;
              syncCash(runtime);
              const position = await runtime.test.getPosition(runtime.symbol);
              const candle = marketBar(runtime.symbol, index);
              assert.ok(
                position && candle,
                'Missing mark for an open position',
              );
              unrealized +=
                position.qty *
                (candle.close - position.price) *
                (position.direction === 'LONG' ? 1 : -1);
            }
            account?.mark(time + step, unrealized);
          }
          if ((index - first + 1) % (7 * 96) === 0)
            progress?.({ time, offered, filled });
        }

        for (const runtime of all) {
          const position = await runtime.test.getPosition(runtime.symbol);
          if (!position) continue;
          const candle = marketBar(runtime.symbol, last - 1)!;
          await runtime.test.closePosition({
            ...position,
            timestamp: study ? end : candle.timestamp,
            price: candle.close,
          });
          await collect(runtime, true);
        }
        assert.equal(trades.length, filled);
        const accountResult = account?.finish(
          end,
          trades.reduce((sum, trade) => sum + trade.pnl, 0),
        );
        trades.sort(
          (a, b) =>
            a.exit - b.exit ||
            a.entry - b.entry ||
            a.symbol.localeCompare(b.symbol),
        );
        return {
          start,
          end,
          symbols,
          strategy: entry.manifest.name,
          trades,
          stats: { filled, delayedFilled, maxOpenPositions },
          ...(accountResult
            ? {
                research: {
                  ...accountResult,
                  execution: {
                    feeRate,
                    slippageBps,
                    funding: 'historical' as const,
                  },
                },
              }
            : {}),
        };
      } finally {
        releaseStrategyIndicatorsReplayCache(replayKey);
        releaseStrategyReplayCache(replayKey);
        history.close();
        tape.close();
      }
    },
  );
}
