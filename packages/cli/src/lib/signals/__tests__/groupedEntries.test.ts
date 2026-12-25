import { collectGroupedEntries } from '../groupedEntries';
import { marketBreadth } from '../../portfolio/marketBreadth';
const load = async () => ({ breadthPct: 40, btcHour: 0.01 });
const step = 900000;
it('uses only aligned mature bars and counts flat contracts in the denominator', () => {
  const bar = (s: string, k: number) => ({
    timestamp: step * (100 - k + (s === 'future' ? 1 : 0)),
    close: k === 0 && s === 'up' ? 2 : 1,
    open: 1,
    high: 2,
    low: 1,
    volume: 0,
    turnover: 0,
  });
  expect(
    marketBreadth(
      ['up', 'flat', 'future', 'new'],
      (s, k) => (s === 'new' && k > 5 ? undefined : bar(s, k)),
      101 * step,
    ),
  ).toBe(50);
  expect(() => marketBreadth(['future'], bar, 101 * step)).toThrow('Missing');
});
it('collects only distinct simultaneous decisions and respects the deadline', async () => {
  const group = collectGroupedEntries();
  const submit = jest.fn(async () => 'sent'),
    finish = jest.fn(async () => {});
  const offer = { symbol: 'FIRST', select: () => 0.3, submit };
  for (const [key, symbol] of [
    ['one', 'A'],
    ['one', 'B'],
    ['two', 'A'],
    ['three', 'B'],
    ['three', 'B'],
  ]) {
    group.add(key, { offer: { ...offer, symbol }, finish });
  }
  await group.flush(load, () => true);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledWith(0.3);
  expect(finish).toHaveBeenCalledTimes(5);
  await expect(group.flush(load, () => true)).rejects.toThrow('Closed');
});
it.each([false, true])(
  'does not execute incomplete or expired groups (expired=%s)',
  async (expired) => {
    const group = collectGroupedEntries(),
      submit = jest.fn(async () => 'sent'),
      finish = jest.fn(async () => {});
    for (const symbol of ['A', 'B'])
      group.add('one', {
        offer: { symbol, select: () => 0.3, submit },
        finish,
      });
    await group
      .flush(
        async () => {
          throw Error('Missing market');
        },
        () => !expired,
      )
      .catch((error) => expect(error.message).toBe('Missing market'));
    expect(submit).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledTimes(2);
  },
);
it('computes breadth over both Bybit universes independently of the trading list', async () => {
  const { closedMarketSnapshot } = await import(
    '../../portfolio/marketBreadth'
  );
  const seen: string[] = [];
  const snapshot = await closedMarketSnapshot(
    {
      async listInstruments(q) {
        const equities = q?.universe === 'tradfi';
        return (
          equities ? ['STOCKUSDT'] : ['BTCUSDT', 'BTCUSDC', 'FUTUREUSDT']
        ).map((symbol) => ({
          universe: equities ? 'tradfi' : 'crypto',
          assetClass: equities ? 'equity' : 'crypto',
          provider: 'bybit',
          status: 'trading',
          kind: 'perpetual',
          symbol,
          quoteAsset: symbol.slice(-4),
          settleAsset: symbol.slice(-4),
          venueMetadata: {
            contractType:
              symbol === 'FUTUREUSDT' ? 'LinearFutures' : 'LinearPerpetual',
          },
        }));
      },
      async kline({ symbol }) {
        seen.push(symbol);
        return Array.from({ length: 98 }, (_, i) => ({
          timestamp: step * i,
          dt: 'test',
          high: 2,
          low: 1,
          open: 1,
          close: i === 96 && symbol === 'BTCUSDT' ? 2 : 1,
          turnover: 1,
          volume: 1,
        }));
      },
    },
    97 * step,
    1,
    true,
  );
  expect(seen).toEqual(['BTCUSDT', 'STOCKUSDT']);
  expect(snapshot).toEqual({ breadthPct: 50, btcHour: 1 });
});
