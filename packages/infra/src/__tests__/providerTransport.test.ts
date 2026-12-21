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

it('substitutes just the declared path segment and keeps query parameters separate', async () => {
  const send = jest.fn().mockImplementation(async () => new Response('[]'));
  global.fetch = send;
  const { io } = createCollectorTransport(
    {
      item: { url: 'https://example.invalid/items/{id}' },
      book: { url: 'https://example.invalid/items/{id}/book' },
      plain: { url: 'https://example.invalid/items' },
      repeated: { url: 'https://example.invalid/{id}/{id}' },
      partial: { url: 'https://example.invalid/items/{id}.csv' },
      mixed: { url: 'https://example.invalid/{id}/%7Bid%7D' },
      disguised: { url: 'https://example.invalid/prefix-{id}/%7Bid%7D' },
      removed: { url: 'https://example.invalid/{id}/../%7Bid}' },
    },
    2,
    new AbortController().signal,
  );
  expect(io.supportsPathId).toBe(true);
  const request = (resource: string, pathId?: string) =>
    io
      .read({ resource, pathId, query: { q: 'a/b' } })
      [Symbol.asyncIterator]()
      .next();
  for (const id of [
    undefined,
    '',
    '.',
    '..',
    'a/b',
    '\\x',
    '%2f',
    'a?b',
    'x#y',
    'x'.repeat(201),
  ]) {
    await expect(request('book', id)).rejects.toThrow('path identifier');
  }
  for (const key of [
    'plain',
    'repeated',
    'partial',
    'mixed',
    'disguised',
    'removed',
  ])
    await expect(request(key, 'x')).rejects.toThrow('path identifier');
  await request('item', 'btc_42');
  await request('book', 'abc-2');
  expect(send.mock.calls.map(([url]) => String(url))).toEqual([
    'https://example.invalid/items/btc_42?q=a%2Fb',
    'https://example.invalid/items/abc-2/book?q=a%2Fb',
  ]);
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
it('streams dated gzip files through a budgeted storage redirect without sharing the API key', async () => {
  process.env.TRADEJS_DATA_FIXTURE = 'fixture';
  const client = () =>
    createCollectorTransport(
      {
        feed: {
          ...resource.feed,
          dailyFile: true,
          storageHosts: ['storage.invalid'],
        },
      },
      2,
      new AbortController().signal,
      8,
    );
  const redirect = (host: string) =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://' + host + '/signed' },
    });
  const send = jest
    .fn()
    .mockResolvedValueOnce(redirect('storage.invalid'))
    .mockResolvedValueOnce(new Response('gzip'))
    .mockResolvedValueOnce(redirect('other.invalid'))
    .mockResolvedValueOnce(new Response('oversized'))
    .mockResolvedValueOnce(new Response('part', { status: 206 }));
  global.fetch = send;
  const consume = async (c: ReturnType<typeof client>, symbol = 'ETHUSDT') => {
    for await (const _chunk of c.io.read({
      resource: 'feed',
      query: {},
      file: { day: Date.UTC(2024, 0, 1), symbol },
    })) {
    }
  };
  await expect(consume(client(), '../broken')).rejects.toThrow('daily');
  const first = client();
  await consume(first);
  expect(first.usage()).toEqual({ requests: 2, bytes: 4 });
  expect(String(send.mock.calls[0][0])).toBe(
    'https://example.invalid/feed/2024/01/01/ETHUSDT.csv.gz',
  );
  expect(send.mock.calls[1][1].headers).toBeUndefined();
  await expect(consume(client())).rejects.toThrow('redirect');
  await expect(consume(client())).rejects.toThrow('oversized');
  await expect(consume(client())).rejects.toThrow('Partial');
});

it('stops at exhausted credits, never echoes the provider body or retries outside a window', async () => {
  process.env.TRADEJS_DATA_FIXTURE = 'fixture';
  const send = jest
    .fn()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 'credits_exhausted',
            message: 'fixture',
            resets_at: '2027-01-01T00:00:00Z',
          },
        }),
        {
          status: 429,
          headers: { 'X-Quota-Remaining': '0', 'X-RateLimit-Remaining': '88' },
        },
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'no_data' } }), {
        status: 422,
      }),
    )
    .mockResolvedValueOnce(
      new Response('', { status: 503, headers: { 'Retry-After': '15' } }),
    );
  global.fetch = send;
  const client = createCollectorTransport(
    resource,
    8,
    new AbortController().signal,
  );
  await expect(read(client)).rejects.toThrow(
    /429 credits_exhausted until 2027-01-01T00:00:00.000Z$/,
  );
  expect(client.usage()).toMatchObject({
    limits: { 'X-Quota-Remaining': '0', 'X-RateLimit-Remaining': '88' },
  });
  await expect(read(client)).rejects.toThrow(/422 no_data$/);
  await expect(
    client.io
      .read({ resource: 'feed', query: {}, deadlineAt: Date.now() + 1000 })
      [Symbol.asyncIterator]()
      .next(),
  ).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(3);
});
