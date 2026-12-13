/** @jest-environment node */
import { createCollectorTransport } from '../providerTransport';
const previous = global.fetch;
const resource = {
  feed: {
    url: 'https://example.invalid/feed',
    auth: {
      header: 'Authorization',
      prefix: 'Bearer ',
      env: 'TRADEJS_DATA_FIXTURE',
    },
  },
};
const read = async (client: ReturnType<typeof createCollectorTransport>) => {
  const pieces = [];
  for await (const part of client.io.read({
    resource: 'feed',
    query: { subject: 'BTC' },
  }))
    pieces.push(Buffer.from(part));
  return Buffer.concat(pieces).toString();
};
afterEach(() => {
  global.fetch = previous;
  delete process.env.TRADEJS_DATA_FIXTURE;
});
it('counts retries against the explicit budget and keeps credentials out of URLs', async () => {
  process.env.TRADEJS_DATA_FIXTURE = 'fixture';
  const fetchMock = jest
    .fn()
    .mockResolvedValueOnce(
      new Response('', { status: 429, headers: { 'Retry-After': '0' } }),
    )
    .mockResolvedValueOnce(new Response('ok'));
  global.fetch = fetchMock;
  const client = createCollectorTransport(
    resource,
    2,
    new AbortController().signal,
  );
  await expect(read(client)).resolves.toBe('ok');
  expect(client.usage()).toEqual({ requests: 2, bytes: 2 });
  expect(String(fetchMock.mock.calls[0][0])).toBe(
    'https://example.invalid/feed?subject=BTC',
  );
  expect(fetchMock.mock.calls[0][1].headers.get('Authorization')).toBe(
    'Bearer fixture',
  );
  await expect(read(client)).rejects.toThrow('budget');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
it('fails before dispatch on missing credentials, cancellation and insecure URLs, never retries a 403', async () => {
  global.fetch = jest
    .fn()
    .mockResolvedValue(new Response('sensitive response', { status: 403 }));
  const controller = new AbortController();
  const client = createCollectorTransport(resource, 5, controller.signal);
  await expect(read(client)).rejects.toThrow('credential');
  await expect(
    read(
      createCollectorTransport(
        { feed: { url: 'http://example.invalid' } },
        1,
        controller.signal,
      ),
    ),
  ).rejects.toThrow('endpoint');
  process.env.TRADEJS_DATA_FIXTURE = 'test';
  await expect(read(client)).rejects.toThrow('HTTP error 403');
  controller.abort();
  await expect(read(client)).rejects.toThrow();
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

it('appends inclusive UTC dates only to declared range resources', async () => {
  const send = jest.fn().mockResolvedValue(new Response('[]'));
  global.fetch = send;
  const { io } = createCollectorTransport(
    {
      dates: { url: 'https://example.invalid/calendar', dateRangePath: true },
      other: { url: 'https://example.invalid/other' },
    },
    1,
    new AbortController().signal,
  );
  const request = (
    resource: string,
    dateRange?: { from: number; to: number },
  ) =>
    io.read({ resource, query: {}, dateRange })[Symbol.asyncIterator]().next();
  const range = { from: Date.UTC(2026, 1, 1, 14), to: Date.UTC(2026, 1, 3) };
  await expect(request('other', range)).rejects.toThrow('date range');
  await expect(request('dates')).rejects.toThrow('date range');
  await expect(request('dates', { ...range, to: NaN })).rejects.toThrow(
    'date range',
  );
  await request('dates', range);
  expect(String(send.mock.calls[0][0])).toBe(
    'https://example.invalid/calendar/2026-02-01/2026-02-02',
  );
  expect(send).toHaveBeenCalledTimes(1);
});
