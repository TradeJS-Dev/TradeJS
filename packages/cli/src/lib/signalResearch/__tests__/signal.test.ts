import { analyzeSignals, type Bar } from '../index';
const day = 86400000;
const spec = {
  strategy: 'Fixture',
  family: 'f',
  seed: 'fixed',
  file: 'bars',
  sha256: '',
  start: 0,
  end: 5 * day,
  testSince: 5 * day,
  intervalMs: day,
  horizons: [1, 2],
  primary: 1,
  episodeBars: 2,
  costsBps: [10, 20],
  minimumEpisodes: 2,
};
const bar = (
  timestamp: number,
  symbol: string,
  close: number,
  strength?: number,
): Bar => ({
  timestamp,
  symbol,
  high: close + 1,
  low: close - 1,
  close,
  regime: 'range',
  liquidity: 'deep',
  signal: strength
    ? {
        direction: symbol === 'CUSDT' ? 'SHORT' : 'LONG',
        status: 'rejected',
        strength,
      }
    : null,
});
it('measures all pretrade events including rejects and matches only same-time non-signals', async () => {
  const bars = [0, 1, 2, 3, 4].flatMap((i) => [
    bar(i * day, 'AUSDT', 100 + i, 1),
    bar(i * day, 'BUSDT', 100 + 2 * i, 2),
    bar(i * day, 'CUSDT', 100 - 3 * i, 3),
    bar(i * day, 'DUSDT', 100),
    bar(i * day, 'EUSDT', 100),
  ]);
  const report = await analyzeSignals(spec, bars);
  expect(report).toMatchObject({ signals: 15, suppressed: 6 });
  const first = report.horizons[0];
  expect(first).toMatchObject({
    missing: 3,
    all: { episodes: 6, meanRankIC: 1, matchedBps: 0, placeboBps: 0 },
    status: { rejected: { paired: 6 } },
  });
  expect(first.direction.SHORT.meanMfeBps).toBeGreaterThan(300);
  expect(first.direction.SHORT.meanMaeBps).toBe(0);
  expect(first.all.costStress[0].netBps).toBeCloseTo(first.all.meanBps! - 10);
  expect(await analyzeSignals(spec, bars)).toEqual(report);
});
it('rejects leakage and duplicates and does not fill gaps or invent controls', async () => {
  const row = bar(0, 'AUSDT', 100, 1);
  await expect(
    analyzeSignals({ ...spec, testSince: 1 }, [row]),
  ).rejects.toThrow('sealed');
  await expect(analyzeSignals(spec, [row, row])).rejects.toThrow('Duplicate');
  await expect(
    analyzeSignals(spec, [{ ...row, symbol: 'BTCUSDC' }]),
  ).rejects.toThrow('Invalid');
  const report = await analyzeSignals(spec, [
    row,
    bar(2 * day, 'AUSDT', 109, 1),
    bar(3 * day, 'AUSDT', 100),
  ]);
  expect(report.horizons[0]).toMatchObject({
    missing: 1,
    unmatched: 1,
    all: { paired: 0, placeboBps: null, status: 'insufficient-data' },
  });
});
