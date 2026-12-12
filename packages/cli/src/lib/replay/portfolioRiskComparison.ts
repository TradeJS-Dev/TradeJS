import assert from 'node:assert/strict';
import { summarizeCoreResearchTrades } from '../coreResearch/metrics';
import type { replayPortfolioStrategy } from './portfolioStrategyReplay';

type Replay = Awaited<ReturnType<typeof replayPortfolioStrategy>>;
type Trade = Replay['trades'][number];
const day = 86_400_000;
const sum = (trades: readonly Trade[]) =>
  trades.reduce((value, trade) => value + trade.pnl, 0);
const week = (timestamp: number) => {
  const date = new Date(timestamp);
  return Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - ((date.getUTCDay() + 6) % 7),
  );
};
const group = (trades: readonly Trade[], key: (trade: Trade) => string) => {
  const groups = new Map<string, Trade[]>();
  for (const trade of trades) {
    const id = key(trade);
    const bucket = groups.get(id) ?? [];
    bucket.push(trade);
    groups.set(id, bucket);
  }
  return [...groups].map(([id, values]) => ({
    id,
    trades: values.length,
    pnl: sum(values),
  }));
};

/** Closed-trade attribution and native marked risk stay separate. No admission replay. */
export function summarizePortfolioRisk(
  replay: Replay,
  start = replay.start,
  end = replay.end,
) {
  assert.ok(replay.research, 'Native shared-account observations required');
  assert.ok(start >= replay.start && end <= replay.end && start < end);
  const trades = replay.trades.filter(
    (trade) =>
      trade.exit >= start &&
      (trade.exit < end || (trade.forcedClose === true && trade.exit === end)),
  );
  let openingEquity = replay.research.startingCapitalUsdt;
  for (const [timestamp, value] of replay.research.markedEquity) {
    if (timestamp > start) break;
    openingEquity = value;
  }
  let peak = openingEquity;
  let markedMaxDrawdown = 0;
  let closingEquity = openingEquity;
  for (const [timestamp, value] of replay.research.markedEquity) {
    if (timestamp <= start || timestamp > end) continue;
    closingEquity = value;
    peak = Math.max(peak, value);
    markedMaxDrawdown = Math.max(markedMaxDrawdown, peak - value);
  }
  const cohorts = Object.fromEntries(
    (['ALL', 'LONG', 'SHORT'] as const).map((side) => {
      const selected =
        side === 'ALL'
          ? trades
          : trades.filter((trade) => trade.direction === side);
      return [
        side,
        summarizeCoreResearchTrades(
          selected.map((trade) => ({
            signalId: `${String(trade.entry).padStart(16, '0')}:${trade.symbol}:${trade.direction}:${trade.decisionKey ?? ''}`,
            netProfit: trade.pnl,
            entryTimestamp: trade.entry,
            exitTimestamp: trade.exit,
          })),
          (end - start) / day,
        ),
      ];
    }),
  );
  const risk = replay.research.shortRiskByCycle.filter(
    ([timestamp]) => timestamp > start && timestamp <= end,
  );
  const skipped = replay.research.admissionEvents.filter(
    (event) =>
      !event.allowed && event.timestamp >= start && event.timestamp < end,
  );
  const weeks = group(trades, (trade) =>
    new Date(week(trade.exit)).toISOString(),
  );
  return {
    start,
    end,
    cohorts,
    markedMaxDrawdown,
    markedPnl: closingEquity - openingEquity,
    maximumShortReservedRisk: risk.reduce(
      (value, [, total]) => Math.max(value, total),
      0,
    ),
    maximumShortFilledRisk: risk.reduce(
      (value, [, , filled]) => Math.max(value, filled),
      0,
    ),
    skippedEntries: new Set(skipped.map((event) => event.signalId)).size,
    skippedByReason: Object.fromEntries(
      [...new Set(skipped.map((event) => event.reason))].map((reason) => [
        reason ?? 'unknown',
        new Set(
          skipped
            .filter((event) => event.reason === reason)
            .map((event) => event.signalId),
        ).size,
      ]),
    ),
    worstWeek:
      [...weeks].sort((a, b) => a.pnl - b.pnl || a.id.localeCompare(b.id))[0] ??
      null,
    weeks,
    months: group(trades, (trade) =>
      new Date(trade.exit).toISOString().slice(0, 7),
    ),
    symbols: group(trades, (trade) => trade.symbol),
    costs: {
      fee: trades.reduce((value, trade) => value + trade.fee, 0),
      funding: trades.reduce((value, trade) => value + trade.funding, 0),
      slippage: trades.reduce((value, trade) => value + trade.slippage, 0),
    },
  };
}

export function comparePortfolioRisk(
  control: Replay,
  candidate: Replay,
  start = control.start,
  end = control.end,
) {
  assert.equal(candidate.start, control.start);
  assert.equal(candidate.end, control.end);
  assert.deepEqual(candidate.symbols, control.symbols);
  assert.equal(
    candidate.research?.startingCapitalUsdt,
    control.research?.startingCapitalUsdt,
  );
  assert.deepEqual(candidate.research?.execution, control.research?.execution);
  const a = summarizePortfolioRisk(control, start, end);
  const b = summarizePortfolioRisk(candidate, start, end);
  const delta = (before: typeof a.symbols, after: typeof b.symbols) => {
    const previous = new Map(before.map((row) => [row.id, row.pnl]));
    const next = new Map(after.map((row) => [row.id, row.pnl]));
    return [...new Set([...previous.keys(), ...next.keys()])]
      .map((id) => ({ id, pnl: (next.get(id) ?? 0) - (previous.get(id) ?? 0) }))
      .sort((x, y) => y.pnl - x.pnl || x.id.localeCompare(y.id));
  };
  const weeks = delta(a.weeks, b.weeks);
  const symbols = delta(a.symbols, b.symbols);
  const pnl = b.cohorts.ALL.pnl - a.cohorts.ALL.pnl;
  return {
    pnl,
    bestIncrementWeek: weeks[0] ?? null,
    incrementWithoutBestWeek: pnl - (weeks[0]?.pnl ?? 0),
    bestIncrementSymbol: symbols[0] ?? null,
    incrementWithoutBestSymbol: pnl - (symbols[0]?.pnl ?? 0),
    months: delta(a.months, b.months),
    weeks,
    symbols,
  };
}

/** Only identical signals actually traded by the unconstrained native portfolio. */
export function matchPortfolioRejectedEntries(
  unlimited: Replay,
  limited: Replay,
) {
  assert.ok(limited.research);
  const reference = new Map(
    unlimited.trades.map((trade) => {
      assert.ok(trade.decisionKey, 'Missing cross-run decision identity');
      return [trade.decisionKey, trade] as const;
    }),
  );
  assert.equal(
    reference.size,
    unlimited.trades.length,
    'Ambiguous unlimited decision identity',
  );
  const rejected = new Map(
    limited.research.admissionEvents
      .filter(
        (event) =>
          event.direction === 'SHORT' && event.reason === 'short-risk-limit',
      )
      .map((event) => [event.decisionKey, event]),
  );
  const matched: Trade[] = [];
  const unmatched: string[] = [];
  for (const id of rejected.keys()) {
    const trade = reference.get(id);
    if (trade) matched.push(trade);
    else unmatched.push(id);
  }
  return {
    rejected: rejected.size,
    matched: matched.length,
    matchedNetPnl: sum(matched),
    unmatched,
    explanation:
      'Matched outcomes are native unlimited trades. Unmatched signals arose on different portfolio paths; no outcome is imputed.',
  };
}
