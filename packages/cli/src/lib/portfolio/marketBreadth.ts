import { runWithConcurrency } from '@tradejs/core/async';
import type { Connector, Candle } from '@tradejs/types';

const step = 900000;

export function marketBreadth(
  symbols: readonly string[],
  bar: (symbol: string, ago: number) => Candle | undefined,
  closedAt: number,
) {
  let total = 0,
    rising = 0;
  for (const symbol of symbols) {
    const current = bar(symbol, 0),
      previous = bar(symbol, 1);
    if (
      !current ||
      !previous ||
      !bar(symbol, 96) ||
      current.timestamp !== closedAt - step ||
      previous.timestamp !== closedAt - 2 * step ||
      !Number.isFinite(current.close) ||
      !Number.isFinite(previous.close) ||
      current.close <= 0 ||
      previous.close <= 0
    )
      continue;
    total++;
    if (current.close > previous.close) rising++;
  }
  if (!total) throw Error('Missing closed market breadth');
  return (100 * rising) / total;
}

/** The breadth universe is independent of the strategy trading list. */
export async function closedMarketSnapshot(
  connector: Pick<Connector, 'listInstruments' | 'kline'>,
  closedAt: number,
  concurrency: number,
  cacheOnly: boolean,
  existing?: ReadonlyMap<string, ReadonlyMap<number, Candle>>,
) {
  if (!connector.listInstruments || closedAt % step !== 0)
    throw Error('An aligned full market is required');
  const instruments = [
    ...(await connector.listInstruments({ universe: 'crypto' })),
    ...(await connector.listInstruments({ universe: 'tradfi' })),
  ];
  const symbols = [
    ...new Set(
      instruments
        .filter(
          (i) =>
            i.kind === 'perpetual' &&
            (!i.venueMetadata?.contractType ||
              i.venueMetadata.contractType === 'LinearPerpetual') &&
            i.status === 'trading' &&
            i.symbol.endsWith('USDT') &&
            i.quoteAsset === 'USDT' &&
            i.settleAsset === 'USDT',
        )
        .map((i) => i.symbol),
    ),
  ];
  const rows = new Map<string, ReadonlyMap<number, Candle>>();
  await runWithConcurrency(symbols, concurrency, async (symbol) => {
    const saved = existing?.get(symbol);
    if (saved?.has(closedAt - step) && saved.has(closedAt - 97 * step)) {
      rows.set(symbol, saved);
      return;
    }
    const candles = await connector.kline({
      symbol,
      interval: '15',
      start: closedAt - 97 * step,
      end: closedAt - 1,
      cacheOnly,
      silent: true,
    });
    rows.set(symbol, new Map(candles.map((x) => [x.timestamp, x])));
  });
  const bar = (s: string, i: number) =>
    rows.get(s)?.get(closedAt - (i + 1) * step);
  const now = bar('BTCUSDT', 0)?.close,
    prior = bar('BTCUSDT', 4)?.close;
  if (!now || !prior || !Number.isFinite(now / prior) || now <= 0 || prior <= 0)
    throw Error('Missing closed BTC reference');
  return {
    breadthPct: marketBreadth(symbols, bar, closedAt),
    btcHour: now / prior - 1,
  };
}
