import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { calendarMeanInterval } from '../strategyResearch/events';
import { sha256Text } from '../coreResearch/io';

export type CacheSpec = {
  activeFrom: Record<string, number>;
  turnoverCuts: number[];
};
export interface SignalSpec {
  cache?: CacheSpec;
  strategy: string;
  family: string;
  start: number;
  end: number;
  testSince: number;
  intervalMs: number;
  horizons: number[];
  primary: number;
  episodeBars: number;
  costsBps: number[];
  seed: string;
  minimumEpisodes: number;
  file: string;
  sha256: string;
}

export type Bar = {
  timestamp: number;
  symbol: string;
  close: number;
  high: number;
  low: number;
  regime: string;
  liquidity: string;
  signal: null | {
    direction: 'LONG' | 'SHORT';
    strength: number;
    status: 'approved' | 'rejected' | 'unfiltered';
  };
};
type Outcome = {
  timestamp: number;
  symbol: string;
  direction: string;
  strength: number;
  status: string;
  regime: string;
  move: number;
  mae: number;
  mfe: number;
  matched: number | null;
  placebo: number | null;
};

const mean = (values: number[]) =>
  values.length ? values.reduce((sum, n) => sum + n, 0) / values.length : null;
function ranks(numbers: number[]) {
  const indices = numbers
    .map((_, i) => i)
    .sort((a, b) => numbers[a] - numbers[b]);
  const result: number[] = [];
  for (let i = 0; i < indices.length; ) {
    let j = i + 1;
    while (j < indices.length && numbers[indices[i]] === numbers[indices[j]])
      j++;
    for (let k = i; k < j; k++)
      result[indices[k]] = (i + j - indices.length) / 2;
    i = j;
  }
  return result;
}
function rankIC(rows: Outcome[]) {
  const x = ranks(rows.map((r) => r.strength)),
    y = ranks(rows.map((r) => r.move));
  const dot = (a: number[], b: number[]) =>
    a.reduce((s, n, i) => s + n * b[i], 0);
  const denominator = Math.sqrt(dot(x, x) * dot(y, y));
  return rows.length >= 3 && denominator ? dot(x, y) / denominator : null;
}
function summary(rows: Outcome[], spec: SignalSpec) {
  const pairs = rows.filter((r) => r.matched !== null);
  const grouped = new Map<number, Outcome[]>();
  for (const row of rows) {
    const group = grouped.get(row.timestamp) ?? [];
    group.push(row);
    grouped.set(row.timestamp, group);
  }
  const ic = [...grouped.values()]
    .map(rankIC)
    .filter((n): n is number => n !== null);
  const delta = pairs.map((r) => ({
    timestamp: r.timestamp,
    value: r.move - r.matched!,
  }));
  const ci = calendarMeanInterval(delta, spec.start, spec.end, spec.seed);
  const excess = mean(delta.map((d) => d.value));
  const placebo = pairs.flatMap((r) =>
    r.placebo === null ? [] : [{ timestamp: r.timestamp, value: r.placebo }],
  );
  const placeboInterval = calendarMeanInterval(
    placebo,
    spec.start,
    spec.end,
    spec.seed,
  );
  const confounded =
    placeboInterval !== null &&
    (placeboInterval[0] > 0 || placeboInterval[1] < 0);
  return {
    episodes: rows.length,
    timestamps: grouped.size,
    symbols: new Set(rows.map((r) => r.symbol)).size,
    meanBps: mean(rows.map((r) => r.move)),
    meanMfeBps: mean(rows.map((r) => r.mfe)),
    meanMaeBps: mean(rows.map((r) => r.mae)),
    paired: pairs.length,
    matchedBps: mean(pairs.map((r) => r.matched!)),
    excessBps: excess,
    excessInterval95: ci,
    placeboPairs: placebo.length,
    placeboInterval95: placeboInterval,
    placeboBps: mean(
      pairs.flatMap((r) => (r.placebo === null ? [] : [r.placebo])),
    ),
    meanRankIC: mean(ic),
    rankSlices: ic.length,
    costStress: spec.costsBps.map((cost) => ({
      cost,
      netBps: mean(rows.map((r) => r.move - cost)),
    })),
    status:
      !ci || new Set(delta.map((d) => d.timestamp)).size < spec.minimumEpisodes
        ? 'insufficient-data'
        : confounded
          ? 'placebo-failed'
          : !placeboInterval
            ? 'insufficient-controls'
            : ci[0] > 0 && mean(pairs.map((r) => r.move))! > spec.costsBps[0]
              ? 'research-only'
              : 'unsupported',
  };
}
function validate(spec: SignalSpec) {
  if (
    !spec.strategy?.trim() ||
    !spec.family?.trim() ||
    !spec.seed?.trim() ||
    ![spec.start, spec.end, spec.testSince].every(Number.isSafeInteger) ||
    spec.start >= spec.end ||
    spec.end > spec.testSince ||
    !Array.isArray(spec.horizons) ||
    !spec.horizons.includes(spec.primary) ||
    ![
      spec.intervalMs,
      spec.episodeBars,
      spec.minimumEpisodes,
      ...spec.horizons,
    ].every((n) => Number.isSafeInteger(n) && n > 0) ||
    new Set(spec.horizons).size !== spec.horizons.length ||
    !Array.isArray(spec.costsBps) ||
    !spec.costsBps.length ||
    !spec.costsBps.every((n) => Number.isFinite(n) && n >= 0)
  )
    throw new Error('Invalid signal specification or sealed test overlap');
}
function validateBar(b: Bar, s: SignalSpec) {
  if (
    !Number.isSafeInteger(b.timestamp) ||
    b.timestamp < s.start ||
    b.timestamp >= s.end ||
    (b.timestamp - s.start) % s.intervalMs !== 0 ||
    !/^[A-Z0-9]+USDT$/.test(b.symbol) ||
    ![b.close, b.low, b.high].every((n) => Number.isFinite(n) && n > 0) ||
    b.low > b.close ||
    b.high < b.close ||
    !b.regime?.trim() ||
    !b.liquidity?.trim() ||
    (b.signal !== null &&
      (!b.signal ||
        !['LONG', 'SHORT'].includes(b.signal.direction) ||
        !Number.isFinite(b.signal.strength) ||
        !['approved', 'rejected', 'unfiltered'].includes(b.signal.status)))
  )
    throw new Error('Invalid signal bar or outside development window');
}

// Keep only a rolling max-horizon window of complete time slices. Select
// controls at decision time, before inspecting any subsequent prices.
export async function analyzeSignals(
  spec: SignalSpec,
  bars: AsyncIterable<Bar> | Iterable<Bar>,
) {
  validate(spec);
  const inputHash = createHash('sha256');
  const coverage = new Map<string, number>(
    Object.keys(spec.cache?.activeFrom ?? {}).map((name) => [name, 0]),
  );
  const tape = new Map<number, Map<string, Bar>>();
  const last = new Map<string, number>();
  const horizon = Math.max(...spec.horizons);
  const results = spec.horizons.map((bars) => ({
    bars,
    rows: [] as Outcome[],
    missing: 0,
    unmatched: 0,
  }));
  let signals = 0,
    suppressed = 0,
    observations = 0,
    previous = -Infinity;
  function consume(timestamp: number) {
    const slice = tape.get(timestamp)!;
    const pools = new Map<string, string[]>();
    const bucket = (b: Bar) => JSON.stringify([b.regime, b.liquidity]);
    for (const b of slice.values())
      if (!b.signal) {
        const ids = pools.get(bucket(b)) ?? [];
        ids.push(b.symbol);
        pools.set(bucket(b), ids);
      }
    for (const ids of pools.values()) ids.sort();
    for (const b of slice.values()) {
      if (!b.signal) continue;
      signals++;
      const { direction, strength, status } = b.signal;
      const key = b.symbol + ':' + direction;
      if (
        timestamp - (last.get(key) ?? -Infinity) <
        spec.episodeBars * spec.intervalMs
      ) {
        suppressed++;
        continue;
      }
      last.set(key, timestamp);
      const sign = direction === 'LONG' ? 1 : -1;
      const candidates = pools.get(bucket(b)) ?? [];
      const seed = sha256Text(JSON.stringify([spec.seed, timestamp, key]));
      const control = slice.get(
        candidates[parseInt(seed.slice(0, 8), 16) % candidates.length],
      );
      const offset =
        1 +
        (parseInt(seed.slice(8, 16), 16) % Math.max(1, candidates.length - 1));
      const alternate = slice.get(
        candidates[
          (parseInt(seed.slice(0, 8), 16) + offset) % candidates.length
        ],
      );
      const measure = (item: Bar | undefined, count: number) => {
        if (!item) return null;
        let mfe = 0,
          mae = 0,
          move = 0;
        const change = (price: number) =>
          sign * (price / item.close - 1) * 10000;
        for (let i = 1; i <= count; i++) {
          const next = tape
            .get(timestamp + spec.intervalMs * i)
            ?.get(item.symbol);
          if (!next) return null;
          move = change(next.close);
          mfe = Math.max(mfe, change(next.high), change(next.low));
          mae = Math.max(mae, -change(next.low), -change(next.high));
        }
        return { move, mfe, mae };
      };
      for (const report of results) {
        const outcome = measure(b, report.bars);
        if (!outcome) {
          report.missing++;
          continue;
        }
        const matched = measure(control, report.bars)?.move ?? null;
        const other =
          alternate !== control ? measure(alternate, report.bars)?.move : null;
        if (matched === null) report.unmatched++;
        report.rows.push({
          timestamp,
          symbol: b.symbol,
          direction,
          strength,
          status,
          regime: b.regime,
          ...outcome,
          matched,
          placebo: other != null && matched != null ? other - matched : null,
        });
      }
    }
    tape.delete(timestamp);
  }
  for await (const bar of bars) {
    validateBar(bar, spec);
    inputHash.update(JSON.stringify(bar) + '\n');
    coverage.set(bar.symbol, (coverage.get(bar.symbol) ?? 0) + 1);
    if (bar.timestamp < previous)
      throw new Error('Expected chronological bars');
    if (bar.timestamp !== previous)
      for (const t of tape.keys()) {
        if (t + horizon * spec.intervalMs >= bar.timestamp) break;
        consume(t);
      }
    previous = bar.timestamp;
    const slice = tape.get(previous) ?? new Map<string, Bar>();
    if (slice.has(bar.symbol)) throw new Error('Duplicate symbol at timestamp');
    slice.set(bar.symbol, bar);
    tape.set(previous, slice);
    observations++;
  }
  for (const t of tape.keys()) consume(t);
  return {
    schema: 'tradejs-signal-report/v1',
    spec,
    observations,
    barsSha256: inputHash.digest('hex'),
    coverage: Object.fromEntries(coverage),
    signals,
    suppressed,
    horizons: results.map(({ bars, rows, missing, unmatched }) => {
      const by = (field: 'regime' | 'status' | 'direction') =>
        Object.fromEntries(
          [...new Set(rows.map((r) => r[field]))].sort().map((k) => [
            k,
            summary(
              rows.filter((r) => r[field] === k),
              spec,
            ),
          ]),
        );
      return {
        bars,
        primary: bars === spec.primary,
        missing,
        unmatched,
        all: summary(rows, spec),
        direction: by('direction'),
        status: by('status'),
        regime: by('regime'),
      };
    }),
  };
}

export async function* readSignalBars<T = Bar>(file: string, sha256: string) {
  const hash = createHash('sha256');
  const stream = createReadStream(file);
  stream.on('data', (chunk) => hash.update(chunk));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines)
      if (line.trim()) yield JSON.parse(line) as T;
    if (hash.digest('hex') !== sha256)
      throw new Error('Signal input checksum mismatch');
  } finally {
    lines.close();
    stream.destroy();
  }
}
