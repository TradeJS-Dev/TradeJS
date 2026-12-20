import { type Observation } from './features';
import { development, estimate, type Split } from './strategyRuleSearch';
import { M15 } from '../features';
export const holdingBars = [2, 4, 8, 16, 32, 96];
// A fixed-quantity early-close proxy can rank exits, but cannot model subsequent
// admissions or changes to partial fills. Only a fresh native replay evaluates it.
export function strategyExitSearch(
  rows: Observation[],
  split: Split,
  closeAt: (symbol: string, closedAt: number) => number,
  feeRate: number,
  slippageBps: number,
) {
  const train = rows.filter((x) => development(x, split));
  return holdingBars.map((bars) =>
    estimate(train, split, { kind: 'hold', bars }, (row) => {
      const t = row.fill!;
      const cutoff = t.entry + bars * M15;
      if (cutoff >= t.known || cutoff >= split.cutoff) return null;
      const side = row.side === 'LONG' ? 1 : -1;
      const price =
        closeAt(row.symbol, cutoff) * (1 - (side * slippageBps) / 10000);
      if (!Number.isFinite(price) || price <= 0)
        throw Error('Missing exit candle');
      return (
        ((price - t.price) * side - (price + t.price) * feeRate) * t.qty - t.net
      );
    }),
  );
}
