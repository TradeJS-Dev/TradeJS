/** @jest-environment node */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { POST, GET } from '../../../mcp/route';
import { McpCursorError } from '@tradejs/node/mcp';
import type { McpPrincipal } from '@tradejs/types';
const mockReadCoverageSlots = jest.fn();
const mockEnqueueCoverage = jest.fn();
const mockCoverageJobs = jest.fn();
const mockAfter = jest.fn();
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (callback: unknown) => mockAfter(callback),
}));
jest.mock('@tradejs/infra/timescale/dataCoverage', () => ({
  ...jest.requireActual('@tradejs/infra/timescale/dataCoverage'),
  readDataBackfillSlots: (...args: unknown[]) => mockReadCoverageSlots(...args),
}));
jest.mock('../../dataBackfillQueue', () => ({
  drainDataBackfillQueue: jest.fn(),
  enqueueDataBackfill: (...args: unknown[]) => mockEnqueueCoverage(...args),
  listDataBackfillJobs: (...args: unknown[]) => mockCoverageJobs(...args),
}));

const mockVerification = jest
  .fn()
  .mockResolvedValue({ fresh: true, report: { ok: true } });
jest.mock('../verification', () => ({
  readDeploymentVerification: (...args: unknown[]) => mockVerification(...args),
}));
const mockComponents = jest
  .fn()
  .mockResolvedValue({ fresh: true, report: { ok: true } });
jest.mock('../components', () => ({
  readRuntimeComponents: (...args: unknown[]) => mockComponents(...args),
}));
const mockPrincipal: McpPrincipal = {
  userName: 'alice',
  clientId: 'client',
  grantId: 'grant',
  scopes: ['market:read'],
};
let mockAuthenticated = true;
const mockReadLogs = jest.fn();
const mockReadRuntime = jest.fn();
const mockReadEntryLatency = jest.fn();
const mockReadArtifact = jest.fn();
const mockRateLimit = jest.fn();
jest.mock('../oauth', () => ({
  authenticateMcp: async () => (mockAuthenticated ? mockPrincipal : null),
  fingerprint: (value: string) => value,
  mcpEnabled: () => true,
  mcpOrigin: () => 'https://tradejs.test',
  mcpResource: () => 'https://tradejs.test/mcp',
  oauthResponse: (body: unknown, status = 200, headers = {}) =>
    Response.json(body, { status, headers }),
}));
jest.mock('@tradejs/infra/redis', () => ({
  mcpStorage: {
    rateLimit: (...args: unknown[]) => mockRateLimit(...args),
    get: async () => null,
    put: async () => true,
  },
}));
jest.mock('../artifacts', () => ({
  readMcpArtifactChunk: (...args: unknown[]) => mockReadArtifact(...args),
}));
jest.mock('@tradejs/node/mcp', () => ({
  requireMcpDeployment: async () => ({
    id: 'production',
    accountId: 'alice-account',
    deploymentCompositionId: 'dc1:abc',
  }),
  mcpId: (value: string) => value,
  McpCursorError: class extends Error {
    constructor(readonly code: string) {
      super('Invalid storage cursor');
    }
  },
  readMcpRuntimePage: (...args: unknown[]) => mockReadRuntime(...args),
  readMcpEntryLatency: (...args: unknown[]) => mockReadEntryLatency(...args),
  redactMcpData: (value: unknown) => value,
  readMcpMarket: async () => ({ items: [{ symbol: 'BTCUSDT' }] }),
  readMcpJobLogs: (...args: unknown[]) => mockReadLogs(...args),
}));
beforeEach(() => {
  mockAuthenticated = true;
  mockPrincipal.userName = 'alice';
  mockPrincipal.scopes = ['market:read'];
  mockReadLogs.mockReset();
  mockReadRuntime.mockReset();
  mockReadEntryLatency.mockReset();
  mockReadArtifact.mockReset();
  mockRateLimit.mockReset().mockResolvedValue(true);
});
test('job_get_logs is a read-only scoped tool with validated pagination over HTTP', async () => {
  mockPrincipal.scopes = ['diagnostics:read'];
  const jobId = 'a'.repeat(64);
  const page = {
    jobId,
    status: 'failed',
    offset: 0,
    nextOffset: null,
    retainedLines: 1,
    retention: 'worker_tail',
    lines: ['Error: replay failed'],
  };
  mockReadLogs.mockResolvedValue(page);
  const client = new Client({ name: 'job-log-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  try {
    const tools = await client.listTools();
    expect(
      tools.tools.find((tool) => tool.name === 'job_get_logs')?.annotations
        ?.readOnlyHint,
    ).toBe(true);
    const result = await client.callTool({
      name: 'job_get_logs',
      arguments: { jobId },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({ data: page });
    expect(mockReadLogs).toHaveBeenCalledWith(mockPrincipal, jobId, 0, 50);
    for (const args of [
      { jobId, offset: -1 },
      { jobId, limit: 101 },
      { jobId, userName: 'bob' },
      { jobId: '/etc/passwd' },
    ]) {
      const invalid = await client.callTool({
        name: 'job_get_logs',
        arguments: args,
      });
      expect(invalid.isError).toBe(true);
    }
    expect(mockReadLogs).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});
test('SDK client initializes, lists scope-filtered tools and calls through stateless HTTP', async () => {
  const client = new Client({ name: 'compatibility-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL('https://tradejs.test/mcp'),
    {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    },
  );
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'tradejs_info',
      'market_list_symbols',
      'market_get_snapshot',
      'chart_get_context',
    ]);
    const result = await client.callTool({
      name: 'market_get_snapshot',
      arguments: { symbol: 'BTCUSDT' },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      data: { items: [{ symbol: 'BTCUSDT' }] },
    });
    const invalid = await client.callTool({
      name: 'market_get_snapshot',
      arguments: { symbol: 'BTCUSDT', userName: 'bob' },
    });
    expect(invalid.isError).toBe(true);
  } finally {
    await client.close();
  }
});
test('entry latency is read-only and forwards strict filters under runtime:read', async () => {
  mockPrincipal.scopes = ['runtime:read'];
  mockReadEntryLatency.mockResolvedValue({ counts: { admittedSignals: 1 } });
  const client = new Client({ name: 'entry-latency-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  try {
    const name = 'runtime_get_entry_latency';
    const tools = await client.listTools();
    expect(
      tools.tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint,
    ).toBe(true);
    const filters = {
      deploymentId: 'production',
      accountId: 'alice-account',
      strategy: 'DoubleTap',
      startTime: 1796486400000,
      endTime: 1796486500000,
    };
    const result = await client.callTool({ name, arguments: filters });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toEqual({
      data: { counts: { admittedSignals: 1 } },
    });
    expect(mockReadEntryLatency).toHaveBeenCalledWith('alice', filters);
    for (const invalid of [
      { ...filters, accountId: '' },
      { ...filters, userName: 'bob' },
      { ...filters, startTime: -1 },
    ]) {
      const result = await client.callTool({ name, arguments: invalid });
      expect(result.isError).toBe(true);
    }
    expect(mockReadEntryLatency).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});

test('unauthenticated requests discover OAuth and foreign browser origins are rejected', async () => {
  mockAuthenticated = false;
  const response = await POST(
    new Request('https://tradejs.test/mcp', { method: 'POST', body: '{}' }),
  );
  expect(response.status).toBe(401);
  expect(response.headers.get('WWW-Authenticate')).toContain(
    '/.well-known/oauth-protected-resource/mcp',
  );
  expect(
    (
      await POST(
        new Request('https://tradejs.test/mcp', {
          method: 'POST',
          headers: { origin: 'https://other.test' },
          body: '{}',
        }),
      )
    ).status,
  ).toBe(403);
});

// Keep one fixed window, including stateless initialization traffic on every chunk.
test('a complete large artifact download leaves the ordinary tool budget available', async () => {
  mockPrincipal.scopes = ['diagnostics:read', 'market:read'];
  const counts = new Map<string, number>();
  mockRateLimit.mockImplementation(async (key: string, maximum: number) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count <= maximum;
  });
  mockReadArtifact.mockResolvedValue({ encoding: 'base64', data: 'eA==' });
  const fetch = async (url: string | URL | Request, init?: RequestInit) =>
    init?.method === 'POST' ? POST(new Request(String(url), init)) : GET();
  for (let chunk = 0; chunk < Math.ceil(8806711 / 48000); chunk++) {
    const client = new Client({ name: 'artifact-download', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
        fetch,
      }),
    );
    try {
      await client.listTools();
      const result = await client.callTool({
        name: 'artifact_get',
        arguments: { artifactId: 'a'.repeat(64), offset: chunk * 48000 },
      });
      expect(result.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  }
  const client = new Client({ name: 'ordinary-read', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch,
    }),
  );
  try {
    expect(
      (
        await client.callTool({
          name: 'market_get_snapshot',
          arguments: { symbol: 'BTCUSDT' },
        })
      ).isError,
    ).not.toBe(true);
  } finally {
    await client.close();
  }
  expect(mockReadArtifact).toHaveBeenCalledTimes(184);
});

const postRpc = (method: string, params?: unknown) =>
  POST(
    new Request('https://tradejs.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
  );

test('exhausted artifact quota returns Retry-After without blocking ordinary tools', async () => {
  mockPrincipal.scopes = ['diagnostics:read', 'market:read'];
  mockRateLimit.mockImplementation(
    async (key: string) => !key.startsWith('artifact-requests:'),
  );
  const limited = await postRpc('tools/call', {
    name: 'artifact_get',
    arguments: { artifactId: 'a'.repeat(64) },
  });
  expect(limited.status).toBe(429);
  expect(limited.headers.get('Retry-After')).toBe('60');
  expect(mockReadArtifact).not.toHaveBeenCalled();
  expect(
    (
      await postRpc('tools/call', {
        name: 'market_get_snapshot',
        arguments: { symbol: 'BTCUSDT' },
      })
    ).status,
  ).toBe(200);
});

test('ordinary and protocol requests remain rate limited', async () => {
  mockRateLimit.mockResolvedValue(false);
  for (const method of ['ping', 'initialize', 'tools/list', 'tools/call']) {
    const limited = await postRpc(method, {
      name: 'market_get_snapshot',
      arguments: { symbol: 'BTCUSDT' },
    });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('Retry-After')).toBe('60');
  }
});

test('artifact names without diagnostics scope cannot obtain a download budget', async () => {
  await postRpc('tools/call', {
    name: 'artifact_get',
    arguments: { artifactId: 'a'.repeat(64) },
  });
  expect(mockRateLimit).toHaveBeenCalledWith('requests:alice:client', 120, 60);
  expect(mockReadArtifact).not.toHaveBeenCalled();
});

test('invalid JSON consumes the ordinary budget and oversized bodies stay bounded', async () => {
  const request = (body: string) =>
    new Request('https://tradejs.test/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body,
    });
  await POST(request('{'));
  expect(mockRateLimit).toHaveBeenCalledWith('requests:alice:client', 120, 60);
  mockRateLimit.mockClear();
  expect((await POST(request('x'.repeat(65537)))).status).toBe(413);
  expect(mockRateLimit).not.toHaveBeenCalled();
});

test('runtime cursor errors and continuation guidance survive the HTTP tool boundary', async () => {
  mockPrincipal.scopes = ['runtime:read'];
  mockReadRuntime.mockRejectedValue(new McpCursorError('CURSOR_EXPIRED'));
  const client = new Client({ name: 'runtime-cursor-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  try {
    const args = {
      deploymentId: 'production',
      cursor: 'a'.repeat(64),
      startTime: 1000,
      endTime: 2000,
      limit: 2,
    };
    const result = await client.callTool({
      name: 'runtime_list_evaluations',
      arguments: args,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      data: {
        code: 'CURSOR_EXPIRED',
        recovery: expect.stringContaining('same window'),
      },
    });
    expect(mockReadRuntime).toHaveBeenCalledWith('alice', 'evaluations', args);
    expect(
      (
        await client.callTool({
          name: 'runtime_list_evaluations',
          arguments: { ...args, limit: 51 },
        })
      ).isError,
    ).toBe(true);
    expect(mockReadRuntime).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});

test('deployment verification is scoped, read-only and bound to the authenticated account', async () => {
  mockPrincipal.scopes = ['runtime:read'];
  const client = new Client({ name: 'verification-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  try {
    const tools = await client.listTools();
    expect(
      tools.tools.find((t) => t.name === 'runtime_get_verification')
        ?.annotations?.readOnlyHint,
    ).toBe(true);
    await client.callTool({
      name: 'runtime_get_verification',
      arguments: { deploymentId: 'production' },
    });
    expect(mockVerification).toHaveBeenCalledWith(expect.any(String), {
      userName: 'alice',
      deploymentId: 'production',
      accountId: 'alice-account',
      deploymentCompositionId: 'dc1:abc',
    });
  } finally {
    await client.close();
  }
});

test('feedback capabilities match the tool schemas visible through HTTP', async () => {
  mockPrincipal.scopes = ['diagnostics:read'];
  const client = new Client({ name: 'feedback-contract', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  try {
    const listed = await client.listTools();
    const info = await client.callTool({ name: 'tradejs_info', arguments: {} });
    const { assertMcpFeedbackContract } = await import(
      '@tradejs/node/diagnostics'
    );
    const text = info.content;
    if (!Array.isArray(text) || text[0]?.type !== 'text')
      throw new Error('Missing info');
    const data = JSON.parse(String(text[0].text));
    assertMcpFeedbackContract(data.feedbackContract.version, listed.tools);
    expect(() =>
      assertMcpFeedbackContract(
        data.feedbackContract.version,
        listed.tools.filter((t) => t.name !== 'job_get_logs'),
      ),
    ).toThrow('job_get_logs');
    expect(() =>
      assertMcpFeedbackContract(
        data.feedbackContract.version,
        listed.tools.map((t) =>
          t.name === 'artifact_get'
            ? { ...t, inputSchema: { type: 'object', properties: {} } }
            : t,
        ),
      ),
    ).toThrow('artifact_get.file');
  } finally {
    await client.close();
  }
});

test('research tools require both project ownership and the research scope', async () => {
  const { createTradejsMcpServer } = await import('../server');
  const { InMemoryTransport } = await import(
    '@modelcontextprotocol/sdk/inMemory.js'
  );
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = await fs.mkdtemp(
    path.join(os.tmpdir(), 'tradejs-mcp-research-'),
  );
  const projectCwd = process.env.PROJECT_CWD;
  process.env.PROJECT_CWD = root;
  try {
    const strategy = 'DoubleTap';
    const studyId = '2026-11-12-control';
    const findings = 'Данные '.repeat(1300);
    await fs.mkdir(path.join(root, 'notes', strategy), { recursive: true });
    await fs.writeFile(
      path.join(root, 'notes', strategy, `${studyId}.md`),
      [
        '---',
        'schema: tradejs-research/v2',
        'status: complete',
        '---',
        '# Control',
        '## Decision',
        'Keep the control.',
        '## Findings',
        findings.trim(),
        '## Resolved configuration',
        'PRIVATE',
      ].join('\n'),
    );
    const principals: Pick<McpPrincipal, 'userName' | 'scopes'>[] = [
      { userName: 'alice', scopes: ['research:read'] },
      { userName: 'root', scopes: ['runtime:read'] },
      { userName: 'root', scopes: ['research:read'] },
    ];
    for (const principal of principals) {
      const server = createTradejsMcpServer({ ...mockPrincipal, ...principal });
      const client = new Client({ name: 'research-test', version: '1.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      try {
        const tools = (await client.listTools()).tools.filter(({ name }) =>
          name.startsWith('research_'),
        );
        if (
          principal.userName !== 'root' ||
          !principal.scopes.includes('research:read')
        ) {
          expect(tools).toHaveLength(0);
          continue;
        }
        expect(tools.map(({ name }) => name)).toEqual([
          'research_list_studies',
          'research_get_study',
        ]);
        const list = await client.callTool({
          name: 'research_list_studies',
          arguments: { strategy },
        });
        expect(list.structuredContent).toMatchObject({
          data: {
            items: [{ id: studyId, title: 'Control' }],
            nextOffset: null,
          },
        });
        const detail = await client.callTool({
          name: 'research_get_study',
          arguments: { strategy, studyId },
        });
        expect(detail.structuredContent).toMatchObject({
          data: {
            sections: [
              {
                title: 'Decision',
                text: 'Keep the control.',
                nextOffset: null,
              },
              {
                title: 'Findings',
                text: findings.slice(0, 2000),
                nextOffset: 2000,
              },
            ],
          },
        });
        expect(JSON.stringify(detail)).not.toContain('PRIVATE');
        const continued = await client.callTool({
          name: 'research_get_study',
          arguments: { strategy, studyId, section: 'Findings', offset: 2000 },
        });
        expect(continued.structuredContent).toMatchObject({
          data: {
            sections: [{ text: findings.trim().slice(2000), nextOffset: null }],
          },
        });
      } finally {
        await client.close();
        await server.close();
      }
    }
  } finally {
    if (projectCwd === undefined) delete process.env.PROJECT_CWD;
    else process.env.PROJECT_CWD = projectCwd;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('reports missing coverage and queues a backfill only for the owner with an explicit scope', async () => {
  const day = Date.UTC(2026, 0, 1);
  const step = 3600000;
  const dataset = 'binance-candles-1h';
  const args = { dataset, series: 'BTCUSDT', date: '2026-01-01' };
  const job = {
    id: 'b'.repeat(64),
    dataset,
    series: args.series,
    day,
    status: 'queued',
  };
  mockReadCoverageSlots.mockResolvedValue({
    loaded: new Set(Array.from({ length: 23 }, (_, i) => day + i * step)),
    expected: 24,
  });
  mockEnqueueCoverage.mockResolvedValue(job);
  mockCoverageJobs.mockResolvedValue([]);
  const client = new Client({ name: 'coverage-test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
      fetch: async (url, init) =>
        init?.method === 'POST' ? POST(new Request(String(url), init)) : GET(),
    }),
  );
  const names = async () =>
    (await client.listTools()).tools.map(({ name }) => name);
  try {
    expect(await names()).not.toContain('coverage_inspect');
    mockPrincipal.userName = 'root';
    expect(await names()).toContain('coverage_inspect');
    expect(await names()).not.toContain('coverage_backfill_start');
    const result = await client.callTool({
      name: 'coverage_inspect',
      arguments: args,
    });
    expect(result.structuredContent).toMatchObject({
      data: {
        days: [
          {
            missingTimes: [day + 23 * step],
            loaded: 23,
            observation: 'missing_local_intervals',
          },
        ],
      },
    });
    expect(mockAfter).not.toHaveBeenCalled();

    mockPrincipal.scopes = ['market:read', 'market:backfill'];
    expect(await names()).toContain('coverage_backfill_start');
    const rejected = await client.callTool({
      name: 'coverage_backfill_start',
      arguments: { ...args, date: '2026-02-30' },
    });
    expect(rejected.isError).toBe(true);
    expect(mockEnqueueCoverage).not.toHaveBeenCalled();
    const accepted = await client.callTool({
      name: 'coverage_backfill_start',
      arguments: args,
    });
    expect(accepted.structuredContent).toEqual({ data: job });
    expect(mockEnqueueCoverage).toHaveBeenCalledWith(
      'root',
      { dataset, series: 'BTCUSDT', day },
      { retry: false },
    );
    expect(mockAfter).toHaveBeenCalledTimes(1);
  } finally {
    await client.close();
  }
});

test('component snapshots are read-only, require runtime scope and are visible only to the owner', async () => {
  for (const [userName, scopes, expected] of [
    ['root', ['runtime:read'], true],
    ['alice', ['runtime:read'], false],
    ['root', ['market:read'], false],
  ] as const) {
    mockPrincipal.userName = userName;
    mockPrincipal.scopes = [...scopes];
    const client = new Client({ name: 'component-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('https://tradejs.test/mcp'), {
        fetch: async (url, init) =>
          init?.method === 'POST'
            ? POST(new Request(String(url), init))
            : GET(),
      }),
    );
    try {
      const listed = await client.listTools();
      const tool = listed.tools.find(
        (t) => t.name === 'runtime_get_components',
      );
      expect(Boolean(tool)).toBe(expected);
      if (expected) {
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        await client.callTool({
          name: 'runtime_get_components',
          arguments: { deploymentId: 'production' },
        });
        expect(mockComponents).toHaveBeenCalledWith(expect.any(String), 'root');
      }
    } finally {
      await client.close();
    }
  }
});
