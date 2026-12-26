import { act, fireEvent, render, screen } from '@testing-library/react';
import { ChakraProvider } from '@chakra-ui/react';
import { appTheme } from '#app/theme';
import { DataCoverageView } from '../DataCoverageView';

const day = Date.UTC(2026, 0, 1);
const dataset = {
  id: 'bybit-candles-1h',
  label: 'Candles',
  provider: 'Bybit',
  interval: '1h',
  stepMs: 3_600_000,
} as const;
const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('keeps the open day in sync without manual backfill controls or requests from hidden tabs', async () => {
  jest.useFakeTimers({ now: Date.UTC(2026, 0, 2) });
  const hidden = jest.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  let missing = 1;
  const fetch = jest.fn(async (path: string, options: RequestInit) => {
    if (options.method === 'POST') return { ok: true, status: 202 };
    const loaded = 24 - missing;
    const rows = [{ key: 'BTCUSDT', loaded, missing }];
    const overview = {
      dataset: dataset.id,
      calculatedAt: Date.now(),
      coverage: {
        first: day,
        last: day,
        series: 1,
        days: [{ day, loaded, missing, series: 1 }],
      },
    };
    return {
      ok: true,
      status: 200,
      json: async () => (path.includes('day=') ? rows : overview),
    };
  });
  Object.assign(global, { fetch });
  const view = render(
    <ChakraProvider value={appTheme}>
      <DataCoverageView
        datasets={[dataset]}
        latest={Date.UTC(2026, 0, 3)}
        initialCoverage={[]}
      />
    </ChakraProvider>,
  );
  fireEvent.click(
    await screen.findByRole('button', { name: /January 2026 UTC/ }),
  );
  fireEvent.click(screen.getByRole('button', { name: /1 Jan 2026 UTC/ }));
  await screen.findByText('23 loaded · 1 missing');
  expect(screen.queryByRole('tablist')).toBeNull();
  expect(screen.queryByText(/queue|backfill|^refresh$/i)).toBeNull();
  expect(fetch).toHaveBeenCalledWith(
    '/api/data-coverage',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ year: 2026 }),
    }),
  );
  missing = 0;
  hidden.mockReturnValue(true);
  const previous = fetch.mock.calls.length;
  await act(() => jest.advanceTimersByTimeAsync(60_000));
  expect(fetch).toHaveBeenCalledTimes(previous);
  hidden.mockReturnValue(false);
  await act(() => jest.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText('24 loaded · 0 missing')).toBeTruthy();
  expect(
    screen.getByRole('button', {
      name: /1 Jan 2026 UTC · 24 loaded · 0 missing/,
    }),
  ).toBeTruthy();
  expect(
    fetch.mock.calls.filter(([, options]) => options.method === 'POST'),
  ).toHaveLength(1);
  view.unmount();
  const finished = fetch.mock.calls.length;
  await act(() => jest.advanceTimersByTimeAsync(60_000));
  expect(fetch).toHaveBeenCalledTimes(finished);
});
