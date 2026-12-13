import type { Bar, SignalSpec } from './index';

type Price = {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  turnover?: number | null;
};
type Load = (
  provider: string,
  symbol: string,
  interval: number,
  start: number,
  end: number,
) => Promise<Price[]>;
export type SignalEvent = Pick<Bar, 'timestamp' | 'symbol' | 'signal'>;

// The DB indexes bar opens. The event file and the whole signal engine use closes.
export async function* cachedBars(
  spec: SignalSpec,
  events: AsyncIterable<SignalEvent> | Iterable<SignalEvent>,
  load: Load,
) {
  const { start, end, intervalMs: step, cache } = spec;
  const symbols = Object.keys(cache?.activeFrom ?? {}).sort();
  if (
    !cache ||
    !symbols.length ||
    start % step ||
    end % step ||
    step % 60000 ||
    end > spec.testSince ||
    !Array.isArray(cache.turnoverCuts) ||
    !cache.turnoverCuts.every(
      (v, i) => Number.isFinite(v) && v > (cache.turnoverCuts[i - 1] ?? 0),
    )
  )
    throw new Error('Invalid Bybit cache specification');
  for (const name of symbols) {
    const from = cache.activeFrom[name];
    if (
      !/^[A-Z0-9]+USDT$/.test(name) ||
      !Number.isSafeInteger(from) ||
      from % step ||
      from < start ||
      from >= end
    )
      throw new Error('Invalid activeFrom for ' + name);
  }
  const signals = new Map<string, Bar['signal']>();
  for await (const row of events) {
    const from = cache.activeFrom[row.symbol];
    const id = row.symbol + ':' + row.timestamp;
    if (
      !row.signal ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(row.timestamp) ||
      row.timestamp % step ||
      row.timestamp < from ||
      row.timestamp >= end ||
      signals.has(id)
    )
      throw new Error('Duplicate or out-of-scope event ' + id);
    signals.set(id, row.signal);
  }
  // The sparse file has been completely authenticated before any database read.
  const width =
    step * Math.min(672, Math.max(1, Math.floor(150000 / symbols.length)));
  for (let first = start; first < end; first += width) {
    const until = Math.min(first + width, end);
    const read = (symbol: string, from: number) =>
      load('bybit', symbol, step / 60000, from - step, until - 2 * step);
    const benchmark = await read('BTCUSDT', first);
    const regimes = new Map<number, string>();
    for (const row of benchmark) {
      if (!(row.open > 0 && row.close > 0))
        throw new Error('Invalid BTC price');
      regimes.set(
        row.timestamp + step,
        row.close === row.open ? 'flat' : row.close > row.open ? 'up' : 'down',
      );
    }
    const slices = new Map<number, Bar[]>();
    for (const symbol of symbols) {
      const from = Math.max(cache.activeFrom[symbol], first);
      if (from >= until) continue;
      const candles =
        symbol === 'BTCUSDT' ? benchmark : await read(symbol, from);
      for (const row of candles) {
        const timestamp = row.timestamp + step;
        if (timestamp < from || timestamp >= until) continue;
        const regime = regimes.get(timestamp);
        if (!regime) throw new Error('Missing benchmark at ' + timestamp);
        const id = symbol + ':' + timestamp;
        const volume = row.turnover;
        const liquidity =
          volume == null || !Number.isFinite(volume) || volume < 0
            ? null
            : String(cache.turnoverCuts.filter((cut) => volume >= cut).length);
        if (liquidity === null) continue;
        const rows = slices.get(timestamp) ?? [];
        rows.push({
          timestamp,
          symbol,
          high: row.high,
          low: row.low,
          close: row.close,
          regime,
          liquidity,
          signal: signals.get(id) ?? null,
        });
        signals.delete(id);
        slices.set(timestamp, rows);
      }
    }
    for (const t of [...slices.keys()].sort((a, b) => a - b))
      yield* slices.get(t)!;
  }
  if (signals.size)
    throw new Error(
      'Missing price or turnover for ' + signals.size + ' signal events',
    );
}
