describe('CLI tester worker bootstrap', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.resetModules();
  });

  it('uses verify-only access and reports completed tests for groups and individual runs', async () => {
    const configureTimescaleMarketContextSchemaMode = jest.fn();
    const result = { stat: { orders: 0 } };
    const testing = jest.fn(async () => result);
    const testingGroupInSharedCandleLoop = jest.fn(async (group: unknown[]) =>
      group.map((test) => ({ test, result })),
    );

    jest.doMock('@tradejs/node/backtest', () => ({
      canRunTestsInSharedCandleLoop: (group: unknown[]) => group.length === 2,
      releaseTestingSymbolCache: jest.fn(),
      resetTestingKlineCache: jest.fn(),
      testing,
      testingGroupInSharedCandleLoop,
    }));
    jest.doMock('@tradejs/core/backtest', () => ({
      calculateStatsFull: jest.fn(),
    }));
    jest.doMock('@tradejs/infra/backtestArtifacts', () => ({
      writeCachedBacktestArtifacts: jest.fn(),
    }));
    jest.doMock('@tradejs/infra/ai', () => ({
      closeAllAiDatasetWriters: jest.fn(),
    }));
    jest.doMock('@tradejs/infra/logger', () => ({
      logger: { error: jest.fn() },
    }));
    jest.doMock('@tradejs/infra/ml', () => ({
      closeAllMlDatasetWriters: jest.fn(),
    }));
    jest.doMock('@tradejs/infra/redis', () => ({
      getData: jest.fn(),
      redisKeys: { cacheChunk: jest.fn() },
    }));
    jest.doMock('@tradejs/infra/timescale/client', () => ({
      configureTimescaleMarketContextSchemaMode,
    }));
    const on = jest.spyOn(process, 'on').mockImplementation(() => process);

    await import('../workers/testerWorker');

    expect(configureTimescaleMarketContextSchemaMode).toHaveBeenCalledTimes(1);
    expect(configureTimescaleMarketContextSchemaMode).toHaveBeenCalledWith(
      'verify',
    );
    const handler = on.mock.calls.find(([event]) => event === 'message')?.[1];
    if (!handler) throw new Error('Missing tester message handler');
    const chunk = [{ name: 'a' }, { name: 'b' }, { name: 'c' }];
    const send = jest.fn(() => true);
    const original = process.send;
    process.send = send;
    try {
      await handler({ chunk, userName: 'test' });
      expect(testingGroupInSharedCandleLoop).toHaveBeenCalledWith(
        chunk.slice(0, 2),
        { reportProgress: false },
      );
      expect(testing).toHaveBeenCalledWith(chunk[2], { reportProgress: false });
      expect(send).toHaveBeenCalledTimes(4);
      chunk.forEach((test, i) =>
        expect(send).toHaveBeenNthCalledWith(i + 1, { ...result, test }),
      );
      expect(send).toHaveBeenLastCalledWith(
        { done: true },
        expect.any(Function),
      );
    } finally {
      process.send = original;
    }
  });
});
