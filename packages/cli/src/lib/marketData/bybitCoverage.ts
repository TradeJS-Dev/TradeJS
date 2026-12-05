import type {
  BybitMarketInstrument,
  BybitMarketSnapshot,
} from '@tradejs/connectors';
import type { FundingRatePoint } from '@tradejs/types';
import { DAY_MS, readBybitSnapshots } from './bybitSnapshotArchive';

type Range = { start: number; end: number };
type Exclusion = Range & { reason: string; interval?: number };
type Membership = Range & { instrument: BybitMarketInstrument };
type CandleReader = (
  provider: string,
  symbol: string,
  interval: number,
  start: number,
  end: number,
) => Promise<Range[]>;
type FundingReader = (
  symbol: string,
  start: number,
  end: number,
) => Promise<FundingRatePoint[]>;

const MAX_OBSERVATION_AGE = 36 * 3_600_000;
const MINUTE_MS = 60_000;
// Bybit's settlement timestamps can be slightly displaced from the UTC slot.
const FUNDING_TOLERANCE_MS = 5_000;

function appendRange<T extends Range>(
  ranges: T[],
  next: T,
  same: (a: T, b: T) => boolean,
) {
  const previous = ranges.at(-1);
  if (previous?.end === next.start && same(previous, next))
    previous.end = next.end;
  else ranges.push(next);
}

function intersect(ranges: Range[], window: Range): Range[] {
  return ranges.flatMap(({ start, end }) => {
    const overlap = {
      start: Math.max(start, window.start),
      end: Math.min(end, window.end),
    };
    return overlap.start < overlap.end ? [overlap] : [];
  });
}

function uncovered(window: Range, covered: Range[]): Range[] {
  const gaps: Range[] = [];
  let start = window.start;
  for (const range of intersect(covered, window)) {
    if (range.start > start) gaps.push({ start, end: range.start });
    start = Math.max(start, range.end);
  }
  if (start < window.end) gaps.push({ start, end: window.end });
  return gaps;
}

function subtract(windows: Range[], exclusions: Range[]): Range[] {
  const sorted = [...exclusions].sort((a, b) => a.start - b.start);
  return windows.flatMap((window) => uncovered(window, sorted));
}

function isCrypto(instrument: BybitMarketInstrument) {
  return (
    !instrument.marketRegion &&
    ['', 'innovation'].includes(instrument.symbolType.toLowerCase())
  );
}

async function resolveMembership(dir: string, window: Range) {
  const bySymbol = new Map<string, Membership[]>();
  const observations: (Range & {
    observedAt: number;
    startedAt: number;
    sha256: string;
  })[] = [];
  let previous: { snapshot: BybitMarketSnapshot; sha256: string } | undefined;
  const add = (
    { snapshot, sha256 }: NonNullable<typeof previous>,
    next: number,
  ) => {
    const end = Math.min(
      window.end,
      next,
      snapshot.observedAt + MAX_OBSERVATION_AGE,
    );
    const start = Math.max(window.start, snapshot.observedAt);
    if (start >= end) return;
    observations.push({
      start,
      end,
      startedAt: snapshot.startedAt,
      observedAt: snapshot.observedAt,
      sha256,
    });
    for (const instrument of snapshot.instruments) {
      const memberships = bySymbol.get(instrument.symbol) ?? [];
      appendRange(
        memberships,
        { start, end, instrument },
        (a, b) =>
          a.instrument.listedAt === b.instrument.listedAt &&
          a.instrument.deliveryAt === b.instrument.deliveryAt &&
          isCrypto(a.instrument) === isCrypto(b.instrument) &&
          a.instrument.fundingIntervalMinutes ===
            b.instrument.fundingIntervalMinutes,
      );
      bySymbol.set(instrument.symbol, memberships);
    }
  };

  for await (const observation of readBybitSnapshots(
    dir,
    window.start,
    window.end,
  )) {
    if (previous) add(previous, observation.snapshot.observedAt);
    previous = observation;
  }
  if (previous) add(previous, window.end);

  const unknown = uncovered(window, observations).map((range) => ({
    ...range,
    reason:
      range.start === window.start && !observations.length
        ? 'no_market_observation'
        : range.end === observations[0]?.start && range.start === window.start
          ? 'before_first_usable_observation'
          : 'stale_market_observation',
  }));
  return { bySymbol, observations, unknown };
}

function candleExclusions(
  window: Range,
  runs: Range[],
  warmupMs: number,
  interval: number,
): Exclusion[] {
  const warmed = runs
    .map(({ start, end }) => ({ start: start + warmupMs, end }))
    .filter(({ start, end }) => start < end);
  return [
    ...uncovered(window, runs).map((range) => ({
      ...range,
      reason: 'missing_candles',
      interval,
    })),
    ...intersect(runs, window).flatMap((run) =>
      uncovered(run, warmed).map((range) => ({
        ...range,
        reason: 'insufficient_warmup',
        interval,
      })),
    ),
  ];
}

function fundingExclusions(
  window: Membership,
  rates: FundingRatePoint[],
): Exclusion[] {
  const minutes = window.instrument.fundingIntervalMinutes;
  if (!minutes || minutes > 24 * 60)
    return [
      {
        start: window.start,
        end: window.end,
        reason: 'funding_schedule_unknown',
      },
    ];
  const step = minutes * MINUTE_MS;
  const actual = new Set<number>();
  const unexpected: Exclusion[] = [];
  for (const { timestamp } of rates) {
    if (timestamp < window.start - FUNDING_TOLERANCE_MS) continue;
    if (timestamp >= window.end + FUNDING_TOLERANCE_MS) break;
    const slot = Math.round(timestamp / step) * step;
    if (Math.abs(timestamp - slot) <= FUNDING_TOLERANCE_MS) actual.add(slot);
    else if (timestamp >= window.start && timestamp < window.end) {
      unexpected.push({
        start: Math.max(window.start, Math.floor(timestamp / step) * step),
        end: Math.min(window.end, Math.ceil(timestamp / step) * step),
        reason: 'funding_schedule_unverified',
      });
    }
  }

  const missing: Exclusion[] = [];
  for (
    let slot = Math.ceil(window.start / step) * step;
    slot < window.end;
    slot += step
  ) {
    if (!actual.has(slot)) {
      appendRange(
        missing,
        {
          start: slot,
          end: Math.min(window.end, slot + step),
          reason: 'missing_funding',
        },
        () => true,
      );
    }
  }
  return [...missing, ...unexpected];
}

const sumDuration = (ranges: Range[]) =>
  ranges.reduce((sum, { start, end }) => sum + end - start, 0);

export async function buildBybitCoverage({
  dir,
  window,
  strategy,
  intervals,
  warmupDays,
  selection,
  readCandles,
  readFunding,
  checkReferences = false,
}: {
  dir: string;
  window: Range;
  strategy: string;
  intervals: readonly number[];
  warmupDays: number;
  selection?: readonly string[];
  readCandles: CandleReader;
  readFunding: FundingReader;
  checkReferences?: boolean;
}) {
  const { bySymbol, observations, unknown } = await resolveMembership(
    dir,
    window,
  );
  const scope = selection && new Set(selection);
  const warmupMs = warmupDays * DAY_MS;
  const symbols = [...new Set([...bySymbol.keys(), ...(scope ?? [])])].sort();
  const referenceExclusions: (Exclusion & {
    provider: string;
    symbol: string;
  })[] = [];
  if (checkReferences && observations.length) {
    for (const interval of intervals) {
      for (const [provider, symbol] of [
        ['bybit', 'BTCUSDT'],
        ['bybit', 'ETHUSDT'],
        ['binance', 'BTCUSDT'],
        ['coinbase', 'BTCUSDT'],
      ]) {
        const runs = await readCandles(
          provider,
          symbol,
          interval,
          Math.max(0, window.start - warmupMs),
          window.end,
        );
        referenceExclusions.push(
          ...candleExclusions(window, runs, warmupMs, interval).map((gap) => ({
            ...gap,
            provider,
            symbol,
          })),
        );
      }
    }
  }
  const results = [];
  let eligibleContractMs = 0;
  let observedCryptoContractMs = 0;
  for (const symbol of symbols) {
    const memberships = bySymbol.get(symbol) ?? [];
    const exclusions: Exclusion[] = subtract(observations, memberships).map(
      (range) => ({ ...range, reason: 'absent_from_complete_snapshot' }),
    );
    const windows: Membership[] = [];
    for (const membership of memberships) {
      const { instrument } = membership;
      const start = Math.max(membership.start, instrument.listedAt);
      const end = Math.min(membership.end, instrument.deliveryAt ?? Infinity);
      const valid = start < end ? [{ start, end }] : [];
      exclusions.push(
        ...uncovered(membership, valid).map((range) => ({
          ...range,
          reason:
            range.end <= instrument.listedAt
              ? 'before_listing'
              : 'announced_end_of_trading',
        })),
      );
      if (start >= end) continue;
      if (!isCrypto(instrument) || (scope && !scope.has(symbol))) {
        exclusions.push({
          start,
          end,
          reason: isCrypto(instrument)
            ? 'outside_comparison_selection'
            : 'not_crypto',
        });
        continue;
      }
      windows.push({ start, end, instrument });
    }

    observedCryptoContractMs += sumDuration(windows);
    const start = windows[0]?.start;
    const end = windows.at(-1)?.end;
    if (start != null && end != null) {
      for (const interval of intervals) {
        const preloadStart = Math.max(0, start - warmupMs);
        const runs = await readCandles(
          'bybit',
          symbol,
          interval,
          preloadStart,
          end,
        );
        for (const span of windows) {
          const listed =
            Math.ceil(span.instrument.listedAt / (interval * MINUTE_MS)) *
            interval *
            MINUTE_MS;
          const listedRuns = runs.flatMap((run) =>
            intersect([run], { start: listed, end: Infinity }),
          );
          exclusions.push(
            ...candleExclusions(span, listedRuns, warmupMs, interval),
          );
        }
      }

      const candleReady = subtract(windows, [
        ...exclusions,
        ...referenceExclusions,
      ]);
      if (candleReady.length) {
        let rates: FundingRatePoint[] | undefined;
        try {
          rates = await readFunding(
            symbol,
            Math.max(0, start - FUNDING_TOLERANCE_MS),
            end + FUNDING_TOLERANCE_MS,
          );
        } catch {
          exclusions.push(
            ...candleReady.map((range) => ({
              ...range,
              reason: 'funding_history_unavailable',
            })),
          );
        }
        if (rates) {
          for (const span of windows)
            exclusions.push(...fundingExclusions(span, rates));
        }
      }
    }

    const eligible: Range[] = [];
    for (const range of subtract(windows, exclusions))
      appendRange(eligible, range, () => true);
    const covered = sumDuration(eligible);
    eligibleContractMs += covered;
    results.push({
      symbol,
      eligible,
      coveredMs: covered,
      exclusions: exclusions.sort((a, b) => a.start - b.start),
    });
  }

  return {
    version: 1 as const,
    provider: 'bybit' as const,
    strategy,
    window,
    intervals,
    warmupDays,
    market: {
      historicalReconstruction: 'not_reconstructed',
      timezone: 'UTC',
      maximumObservationAgeMs: MAX_OBSERVATION_AGE,
      precision: 'last_complete_observation_carried_forward',
      observations,
      unknown,
    },
    coverage: {
      knownMarketMs: sumDuration(observations),
      observedCryptoContractMs,
      eligibleContractMs,
    },
    fundingSource: 'bybit:/v5/market/funding/history',
    referenceExclusions,
    commonTickers: results
      .filter(({ eligible }) => eligible.length > 0)
      .map(({ symbol }) => symbol),
    fullWindowTickers: results
      .filter(({ coveredMs }) => coveredMs === window.end - window.start)
      .map(({ symbol }) => symbol),
    symbols: results,
  };
}
