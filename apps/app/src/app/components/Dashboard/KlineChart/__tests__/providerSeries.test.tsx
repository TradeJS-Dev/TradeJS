import { act, renderHook } from '@testing-library/react';
import type { UIFilters } from '#app/types/ui';
import {
  providerPlot,
  providerTooltip,
  useProviderSeries,
} from '../hooks/useProviderSeries';

const chart = {
  getVisibleRange: () => ({ from: 0, to: 2, realFrom: 0, realTo: 2 }),
  subscribeAction: jest.fn(),
  unsubscribeAction: jest.fn(),
};
const data = [60000, 120000].map((timestamp) => ({
  timestamp,
  dt: new Date(timestamp).toISOString(),
  open: 1,
  high: 2,
  low: 1,
  close: 2,
  turnover: 2,
  volume: 1,
}));
const filters: UIFilters = {
  symbol: 'BTCUSDT',
  interval: '1',
  start: 0,
  end: 180000,
  backtestId: null,
  backtestStrategy: null,
};
const ids = ['macro'];
const original = global.fetch;
const request = jest.fn();
const reply = (title: string) => ({
  ok: true,
  json: async () => ({ title, points: {} }),
});
const advance = async (ms = 100) => {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
};
const body = (i: number) => JSON.parse(request.mock.calls[i][1].body);
beforeEach(() => {
  jest.useFakeTimers({ now: 179000 });
  jest.resetAllMocks();
  global.fetch = request;
});
afterEach(() => {
  jest.useRealTimers();
  global.fetch = original;
});

it('only reads enabled sources and refreshes the same viewport at candle close', async () => {
  request.mockResolvedValue(reply('Quote'));
  const { rerender, unmount } = renderHook(
    (active: boolean) =>
      useProviderSeries(chart, data, filters, active ? ids : []),
    { initialProps: false },
  );
  await advance();
  expect(chart.subscribeAction).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  rerender(true);
  await advance();
  expect(body(0).timestamps).toEqual([60000]);
  await advance(1100);
  await advance(); // Debounced request after the close has rendered.
  expect(body(1).timestamps).toEqual([60000, 120000]);
  rerender(true);
  await advance();
  expect(request).toHaveBeenCalledTimes(2);
  unmount();
  expect(chart.unsubscribeAction).toHaveBeenCalled();
});

it('discards late responses when changing symbol, interval or backtest', async () => {
  jest.setSystemTime(600000);
  let release!: () => void;
  request
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(reply('old'));
        }),
    )
    .mockResolvedValueOnce(reply('new'))
    .mockResolvedValueOnce({ ok: false, status: 404 });
  const { result, rerender } = renderHook(
    (params: UIFilters) => useProviderSeries(chart, data, params, ids),
    { initialProps: filters },
  );
  await advance();
  rerender({ ...filters, symbol: 'ETHUSDT', interval: '5' });
  expect(request.mock.calls[0][1].signal.aborted).toBe(true);
  await advance();
  expect(body(1)).toMatchObject({ symbol: 'ETHUSDT', interval: '5' });
  await act(async () => {
    release();
  });
  expect(result.current?.macro).toMatchObject({ title: 'new' });
  rerender({ ...filters, backtestId: 'test' });
  await advance();
  expect(request).toHaveBeenCalledTimes(2);
  rerender({ ...filters, backtestId: 'test', backtestStrategy: 'Probe' });
  await advance();
  expect(body(2).backtest).toEqual({ name: 'test', strategy: 'Probe' });
  expect(result.current?.macro).toBe('unconfigured');
});

it('plots real zeroes and leaves gaps for null and expired values', () => {
  expect(
    providerPlot({
      title: 'Event',
      points: {
        60000: { status: 'partial', values: { mid: 0, delta: null } },
        120000: { status: 'stale', values: { mid: 0 } },
        180000: { status: 'unavailable', values: { mid: null } },
      },
    }),
  ).toEqual({ 60000: { mid: 0 }, 120000: {}, 180000: {} });
  expect(providerPlot('unavailable')).toEqual({});
});

it('keeps zeroes, missing anchors and stale observations distinct under the cursor', () => {
  const tooltip = providerTooltip(
    'Macro',
    {
      dataset: 'demo.flow',
      titleParams: [],
      metrics: [
        { key: 'mid', label: 'Mid', unit: '%' },
        { key: 'delta', label: '24h', unit: ' pp' },
      ],
    },
    {
      title: 'Event · Yes',
      points: {
        60000: {
          status: 'partial',
          values: { mid: 0, delta: null },
          sourceAt: 90000,
        },
        120000: { status: 'stale', values: { mid: null } },
      },
    },
  );
  const read = (timestamp: number) =>
    tooltip({ crosshair: { timestamp }, bounding: { width: 800 } });
  expect(read(60000).legends.map((x) => x.value)).toEqual([
    '0%',
    '—',
    '01-01 00:01:30',
  ]);
  expect(read(120000).legends[0].value).toBe('stale');
});
