/** @jest-environment node */
import { loadBybitMarketSnapshot } from '../marketSnapshot';

const instrument = (symbol: string, extra = {}) => ({
  symbol,
  contractType: 'LinearPerpetual',
  status: 'Trading',
  quoteCoin: 'USDT',
  settleCoin: 'USDT',
  launchTime: '1700000000000',
  priceFilter: { tickSize: '0.001', minPrice: '0.01' },
  lotSizeFilter: { qtyStep: '0.1', minOrderQty: '0.5', minNotionalValue: '5' },
  fundingInterval: 240,
  ...extra,
});

const page = (list: unknown[], nextPageCursor = '') => ({
  retCode: 0,
  result: { category: 'linear', nextPageCursor, list },
});

test('publishes the observation time after the last page and preserves trading rules', async () => {
  const read = jest
    .fn()
    .mockResolvedValueOnce(page([instrument('BTCUSDT')], 'next'))
    .mockResolvedValueOnce(
      page([
        instrument('NEWUSDT'),
        instrument('STOCKUSDT', { symbolType: 'stock', marketRegion: 'US' }),
        instrument('BTCPERP', { quoteCoin: 'USDC', settleCoin: 'USDC' }),
        instrument('PENDINGUSDT', { status: 'PendingOpen' }),
      ]),
    );
  const now = jest.fn().mockReturnValueOnce(100).mockReturnValueOnce(200);
  const snapshot = await loadBybitMarketSnapshot(read, now);
  expect(read.mock.calls).toEqual([[undefined], ['next']]);
  expect(snapshot).toMatchObject({
    startedAt: 100,
    observedAt: 200,
    category: 'linear',
  });
  expect(snapshot.instruments.map(({ symbol }) => symbol)).toEqual([
    'BTCUSDT',
    'NEWUSDT',
    'STOCKUSDT',
  ]);
  expect(snapshot.instruments[0]).toMatchObject({
    listedAt: 1700000000000,
    priceFilter: { tickSize: '0.001' },
    lotSizeFilter: {
      qtyStep: '0.1',
      minOrderQty: '0.5',
      minNotionalValue: '5',
    },
    fundingIntervalMinutes: 240,
  });
});

test.each([
  { retCode: 10006 },
  { retCode: 0, result: { category: 'linear', list: [instrument('NEWUSDT')] } },
  page([], ''),
  page([instrument('NEWUSDT')], 'next'),
])('rejects a failed or incomplete second page', async (second) => {
  const read = jest
    .fn()
    .mockResolvedValueOnce(page([instrument('BTCUSDT')], 'next'))
    .mockResolvedValueOnce(second);
  await expect(loadBybitMarketSnapshot(read)).rejects.toThrow();
});
