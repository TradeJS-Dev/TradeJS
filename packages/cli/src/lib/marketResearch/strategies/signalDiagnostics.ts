import type { Observation } from './features';
import { M15 } from '../features';
import type { Split } from './strategyRuleSearch';
import { openPortfolioSnapshot } from '../../replay/portfolioSnapshot';
// Diagnostics never participate in selection. Rejected orders have no realized PnL.
export function signalDiagnostics(
  dir: string,
  rows: Observation[],
  split: Split,
) {
  const tape = openPortfolioSnapshot(dir, [
    ...new Set(['BTCUSDT', ...rows.map((r) => r.symbol)]),
  ]);
  const groups = new Map<string, Map<number, { n: number; bps: number }>>();
  try {
    const { first, series } = tape.candles(15);
    for (const r of rows) {
      const label = r.fill ? 'filled' : !r.approved ? 'rejected' : 'not-filled';
      const period = r.time < split.cutoff ? 'development' : 'test';
      const seriesForSymbol = series.get(r.symbol)!;
      const index = (r.time - first) / M15;
      for (const bars of [4, 16, 96]) {
        const closeTime = r.time + bars * M15;
        if (
          closeTime > split.end ||
          (period === 'development' && closeTime >= split.cutoff)
        )
          continue;
        const open = seriesForSymbol.at(index)?.open;
        const close = seriesForSymbol.at(index + bars - 1)?.close;
        if (!open || !close)
          throw Error('Missing hypothetical horizon candle ' + r.symbol);
        const key = [period, label, r.side, bars].join('/');
        const values =
          groups.get(key) ?? new Map<number, { n: number; bps: number }>();
        const value = values.get(r.time) ?? { n: 0, bps: 0 };
        value.n++;
        value.bps += (r.side === 'LONG' ? 1 : -1) * (close / open - 1) * 10000;
        values.set(r.time, value);
        groups.set(key, values);
      }
    }
    return [...groups].map(([key, values]) => ({
      key,
      moments: values.size,
      signals: [...values.values()].reduce((s, v) => s + v.n, 0),
      grossBps:
        [...values.values()].reduce((s, v) => s + v.bps / v.n, 0) / values.size,
    }));
  } finally {
    tape.close();
  }
}
