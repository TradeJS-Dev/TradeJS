/** @jest-environment node */
import { performance } from 'node:perf_hooks';
import { createBacktestProgress } from '../progress';

const options = {
  testName: 'example',
  symbol: 'BTCUSDT',
  strategyName: 'example',
  timeoutSubject: 'example',
};

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('keeps timeouts and errors without sending progress or scheduling heartbeats', async () => {
  jest.useFakeTimers();
  const send = jest.fn(() => true);
  const original = process.send;
  process.send = send;
  try {
    const progress = createBacktestProgress({
      ...options,
      reportProgress: false,
      timeoutMs: 12000,
    });
    progress.setCandle(1, 1);
    progress.checkpoint('candle loop');
    progress.contextStage('test');
    await expect(
      progress.run('exit checks', async () => {
        throw new Error('exit failed');
      }),
    ).rejects.toThrow('exit failed');
    const hung = progress.runStrategy(
      'strategy signal',
      () => new Promise<never>(() => {}),
    );
    const timeout = expect(hung).rejects.toThrow(
      'timed out after 12000ms during strategy signal',
    );
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(12000);
    await timeout;
    expect(jest.getTimerCount()).toBe(0);
    expect(send).not.toHaveBeenCalled();
  } finally {
    process.send = original;
  }
});

it('does not emit timing data unless profiling is enabled', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    TRADEJS_BACKTEST_PROFILE: '0',
  });
  const output = jest.spyOn(console, 'info').mockImplementation(() => {});
  const progress = createBacktestProgress(options);
  expect(await progress.run('kline preload', async () => 42)).toBe(42);
  progress.reportProfile(1);
  expect(output).not.toHaveBeenCalled();
});

it('sums repeated stages without multiplying the shared preload by the group size', async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    TRADEJS_BACKTEST_PROFILE: '1',
  });
  const output = jest.spyOn(console, 'info').mockImplementation(() => {});
  let time = 10;
  jest.spyOn(performance, 'now').mockImplementation(() => time);
  const progress = createBacktestProgress(options);
  await progress.run('kline preload', async () => {
    time += 5;
  });
  progress.setCandle(1, 1);
  for (const ms of [3, 7]) {
    await progress.runStrategy('strategy signal', async () => {
      time += ms;
    });
  }
  time += 2;
  progress.reportProfile(2);
  expect(output).toHaveBeenCalledTimes(1);
  expect(
    JSON.parse(output.mock.calls[0][0].slice('backtest-profile '.length)),
  ).toEqual({
    symbol: 'BTCUSDT',
    strategyName: 'example',
    testCount: 2,
    totalCandles: 1,
    elapsedMs: 17,
    stageMs: { 'kline preload': 5, 'strategy signal': 10 },
  });
});
