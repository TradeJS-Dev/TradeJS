import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sha256Text } from '../../coreResearch/io';
import { analyzeSignals, readSignalBars } from '../index';
import { cachedBars, type SignalEvent } from '../cache';

const step = 900000;
const spec = {
  strategy: 'Fixture',
  family: 'f',
  seed: 'fixed',
  file: 'events',
  sha256: '',
  start: step,
  end: step * 4,
  testSince: step * 4,
  intervalMs: step,
  horizons: [1],
  primary: 1,
  episodeBars: 1,
  costsBps: [15],
  minimumEpisodes: 2,
  cache: {
    activeFrom: { AAAUSDT: step, BBBUSDT: step, CCCUSDT: step * 2 },
    turnoverCuts: [100],
  },
};
const event: SignalEvent = {
  timestamp: step,
  symbol: 'AAAUSDT',
  signal: { direction: 'LONG', strength: 2, status: 'rejected' },
};
function loader() {
  return jest.fn(
    async (
      _provider: string,
      symbol: string,
      _interval: number,
      from: number,
      until: number,
    ) => {
      const rows = [];
      for (let t = from; t <= until; t += step) {
        const close = 100 + (symbol === 'AAAUSDT' ? t / step : 0);
        rows.push({
          timestamp: t,
          open: 90,
          close,
          high: close,
          low: 90,
          turnover: 120,
        });
      }
      return rows;
    },
  );
}
it('maps close-time events to local bar opens and applies listing warmup', async () => {
  const load = loader();
  const out = await analyzeSignals(spec, cachedBars(spec, [event], load));
  expect(load).toHaveBeenCalledWith('bybit', 'AAAUSDT', 15, 0, 2 * step);
  expect(load).toHaveBeenCalledWith('bybit', 'CCCUSDT', 15, step, 2 * step);
  expect(out.coverage).toEqual({ AAAUSDT: 3, BBBUSDT: 3, CCCUSDT: 2 });
  expect(out.horizons[0].all.meanBps).toBeCloseTo(100);
  expect(out.horizons[0].all.matchedBps).toBe(0);
  expect(out.horizons[0].status.rejected.paired).toBe(1);
});
it('fails before any query for invalid events and corrupt files', async () => {
  const load = loader();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'signals-'));
  try {
    const file = path.join(dir, 'events');
    const line = JSON.stringify(event) + '\n';
    await fs.writeFile(file, line);
    const run = (sha: string) =>
      analyzeSignals(
        spec,
        cachedBars(spec, readSignalBars<SignalEvent>(file, sha), load),
      );
    await expect(run('bad')).rejects.toThrow('checksum');
    await expect(
      analyzeSignals(spec, cachedBars(spec, [event, event], load)),
    ).rejects.toThrow('Duplicate');
    await expect(
      analyzeSignals(
        spec,
        cachedBars(spec, [{ ...event, timestamp: spec.end }], load),
      ),
    ).rejects.toThrow('out-of-scope');
    expect(load).not.toHaveBeenCalled();
    expect((await run(sha256Text(line))).signals).toBe(1);
  } finally {
    await fs.rm(dir, { recursive: true });
  }
});
it('does not silently drop signals outside cache coverage', async () => {
  await expect(
    analyzeSignals(
      spec,
      cachedBars(spec, [event], async () => []),
    ),
  ).rejects.toThrow('Missing price');
});
