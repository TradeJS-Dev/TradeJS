import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { calculatePearsonCorrelation } from '@tradejs/core/indicators';

const hour = 3_600_000;
const benchmark = 'BTCUSDT';
type Candle = { symbol: string; timestamp: number; close: number };
type Window = {
  start: number;
  end: number;
  interval: number;
  symbols: string[];
  horizons: number[];
};
type Load = (
  symbols: string[],
  interval: number,
  start: number,
  end: number,
) => Promise<Candle[]>;

// Equal observations share their zero-based midrank, including across cutoffs.
function ranks(values: number[]) {
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const result = new Array<number>(values.length);
  for (let first = 0; first < order.length; ) {
    let end = first + 1;
    while (end < order.length && values[order[end]] === values[order[first]])
      end++;
    for (let i = first; i < end; i++) result[order[i]] = (first + end - 1) / 2;
    first = end;
  }
  return result;
}

const average = (sum: number, count: number) => (count ? sum / count : null);

function accumulator(bars: number) {
  let observations = 0,
    missing = 0,
    small = 0,
    censored = 0;
  let icSum = 0,
    icCount = 0,
    spreadSum = 0,
    spreadCount = 0;
  const groups = Array.from({ length: 5 }, () => ({
    sum: 0,
    wins: 0,
    periods: 0,
    observations: 0,
  }));
  return {
    bars,
    censor() {
      censored++;
    },
    add(scores: number[], outcomes: (number | null)[], buckets: number[]) {
      const knownScores: number[] = [];
      const returns: number[] = [];
      const totals = Array<number>(5).fill(0);
      const counts = Array<number>(5).fill(0);
      const wins = Array<number>(5).fill(0);
      outcomes.forEach((value, i) => {
        if (value === null) {
          missing++;
          return;
        }
        knownScores.push(scores[i]);
        returns.push(value);
        totals[buckets[i]] += value;
        counts[buckets[i]]++;
        if (value > 0) wins[buckets[i]]++;
      });
      if (returns.length < 5) {
        small++;
        return;
      }
      observations += returns.length;
      const ic = calculatePearsonCorrelation(
        ranks(knownScores),
        ranks(returns),
      );
      if (ic !== null) {
        icCount++;
        icSum += ic;
      }
      groups.forEach((group, i) => {
        if (counts[i]) {
          group.sum += totals[i] / counts[i];
          group.wins += wins[i] / counts[i];
          group.periods++;
          group.observations += counts[i];
        }
      });
      if (counts[0] && counts[4]) {
        spreadSum += totals[4] / counts[4] - totals[0] / counts[0];
        spreadCount++;
      }
    },
    report() {
      return {
        bars,
        observations,
        missingOutcomes: missing,
        thinPeriods: small,
        boundaryPeriods: censored,
        meanRankIC: average(icSum, icCount),
        icPeriods: icCount,
        quintilesLowToHigh: groups.map((group) => ({
          periods: group.periods,
          observations: group.observations,
          meanExcessPct: average(group.sum, group.periods),
          meanBeatBtcRate: average(group.wins, group.periods),
        })),
        pairedTopMinusBottomPp: average(spreadSum, spreadCount),
        pairedPeriods: spreadCount,
      };
    },
  };
}

export async function evaluateFactor(input: Window, load: Load) {
  const { start, end, interval, horizons, symbols } = input;
  const step = interval * 60_000;
  assert([15, 60].includes(interval), 'Expected 15 or 60 minutes');
  assert(
    Number.isSafeInteger(start) &&
      start > hour &&
      start % step === 0 &&
      Number.isSafeInteger(end) &&
      end % step === 0 &&
      end > start &&
      end <= Date.now(),
    'Expected aligned past UTC bounds in milliseconds',
  );
  assert(
    Array.isArray(symbols) &&
      new Set(symbols).size === symbols.length &&
      symbols.every((s) => typeof s === 'string' && /^\S+USDT$/.test(s)),
    'Expected unique USDT symbols',
  );
  const targets = symbols.filter((s) => s !== benchmark);
  assert(
    targets.length >= 5,
    'Need at least five targets in addition to BTCUSDT',
  );
  assert(
    horizons.length &&
      new Set(horizons).size === horizons.length &&
      horizons.every(
        (n) => Number.isSafeInteger(n) && n > 0 && n * step < end - start,
      ),
    'Expected distinct positive horizons shorter than the window',
  );
  const universe = [benchmark, ...targets];
  const reports = horizons.map(accumulator);
  const maxBars = Math.max(...horizons);
  const coverage = new Map(
    universe.map((symbol) => [symbol, { missingBars: 0, missingHistory: 0 }]),
  );
  const hash = createHash('sha256');
  let thinPeriods = 0,
    missingBenchmarkPeriods = 0;
  // Bound memory independently of study length. Database timestamps are bar opens.
  for (let from = start; from < end; from += 168 * hour) {
    const until = Math.min(end, from + 168 * hour);
    const first = Math.floor((from - step) / hour) * hour - step;
    const stop = Math.min(end - step, until - step + maxBars * step);
    const prices = new Map(
      universe.map((symbol) => [
        symbol,
        new Float64Array((stop - first) / step),
      ]),
    );
    for (const { symbol, timestamp, close } of await load(
      universe,
      interval,
      first,
      stop,
    )) {
      const series = prices.get(symbol);
      assert(
        series &&
          Number.isSafeInteger(timestamp) &&
          timestamp % step === 0 &&
          timestamp >= first &&
          timestamp < stop &&
          Number.isFinite(close) &&
          close > 0,
        'Invalid candle or timestamp',
      );
      const index = (timestamp - first) / step;
      assert(!series[index], 'Duplicate candle');
      series[index] = close;
    }
    for (const series of prices.values()) hash.update(series);
    const btc = prices.get(benchmark)!;
    for (let t = from; t < until; t += step) {
      const i = (t - step - first) / step;
      // RelativeRotation uses the last available close of the current UTC hour
      // against the final close of the preceding hour.
      const prev = (Math.floor((t - step) / hour) * hour - step - first) / step;
      const hasBenchmark = btc.subarray(prev, i + 1).every(Boolean);
      const scores: number[] = [];
      const active: Float64Array[] = [];
      for (const [symbol, series] of prices) {
        const stats = coverage.get(symbol)!;
        if (!series[i]) stats.missingBars++;
        if (!series.subarray(prev, i + 1).every(Boolean)) {
          stats.missingHistory++;
          continue;
        }
        if (symbol === benchmark || !hasBenchmark) continue;
        active.push(series);
        // BTC's growth factor is positive and identical across this slice.
        // Dividing each price by BTC first can split ties through rounding.
        scores.push(series[i] / series[prev]);
      }
      if (!hasBenchmark) {
        missingBenchmarkPeriods++;
        continue;
      }
      if (scores.length < 5) {
        thinPeriods++;
        continue;
      }
      // Freeze membership before reading any future prices.
      const buckets = ranks(scores).map((rank) =>
        Math.floor(((rank + 0.5) * 5) / scores.length),
      );
      for (const report of reports) {
        const j = i + report.bars;
        if (t + report.bars * step >= end) {
          report.censor();
          continue;
        }
        const complete = btc.subarray(i + 1, j + 1).every(Boolean);
        report.add(
          scores,
          active.map((series) =>
            complete && series.subarray(i + 1, j + 1).every(Boolean)
              ? 100 * (series[j] / series[i] - btc[j] / btc[i])
              : null,
          ),
          buckets,
        );
      }
    }
  }
  return {
    diagnostic: 'relative-strength-vs-btc',
    provider: 'bybit',
    ...input,
    periods: (end - start) / step,
    thinPeriods,
    missingBenchmarkPeriods,
    coverage: Object.fromEntries(coverage),
    closeDataSha256: hash.digest('hex'),
    results: reports.map((report) => report.report()),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      symbols: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      interval: { type: 'string', default: '15' },
      horizons: { type: 'string', default: '1,4,12' },
    },
  });
  assert(
    values.symbols,
    'Pass --symbols <symbols.json> --start <ms> --end <ms>',
  );
  const symbols = JSON.parse(await readFile(values.symbols, 'utf8'));
  process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
  const { getReferenceCandlePrices } = await import(
    '@tradejs/infra/timescale/candles'
  );
  const { closeTimescalePool } = await import(
    '@tradejs/infra/timescale/client'
  );
  try {
    const report = await evaluateFactor(
      {
        symbols,
        interval: Number(values.interval),
        start: Number(values.start),
        end: Number(values.end),
        horizons: values.horizons.split(',').map(Number),
      },
      (tickers, minutes, from, until) =>
        getReferenceCandlePrices('bybit', tickers, [minutes], from, until),
    );
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await closeTimescalePool();
  }
}
