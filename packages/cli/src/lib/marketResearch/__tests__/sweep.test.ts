/** @jest-environment node */
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createIndicators } from '@tradejs/core/indicators';
import { queryMarketFiles } from '../chdb';
import {
  contextSql,
  contextCuts,
  recentWindow,
  horizons,
} from '../contextGrid';
import { M15, featureSql } from '../features';
import { chooseDuration, sweepMarket } from '../sweep';
import {
  decodeRule,
  gridSize,
  gridSql,
  rowLayout,
  perRegime,
  foldMs,
} from '../walkGrid';
import { createFold, reduceGrid } from '../walkMeasure';
import { assess, selectRules } from '../walkSelection';
import { main } from '../../../scripts/marketResearch';

it('has 100,000 distinct conditions and seven unique horizons, with original IDs intact', () => {
  const keys = new Set<string>();
  for (const group of ['base', 'context'] as const) {
    for (let id = 0; id < gridSize; id++) {
      const rule = decodeRule(id, group);
      keys.add(
        rule.regime +
          JSON.stringify(
            [...rule.where].sort((a, b) => a.field.localeCompare(b.field)),
          ),
      );
    }
  }
  expect(keys.size).toBe(100000);
  expect(keys.size * new Set(horizons).size).toBe(700000);
  expect(decodeRule(0, 'context')).toMatchObject({
    id: 50000,
    side: 'LONG',
    family: 'candle-fade',
  });
  expect(decodeRule(49999, 'context')).toMatchObject({
    id: 99999,
    side: 'LONG',
    regime: 'neutral',
  });
});

it('matches only valid peers for a family, masks missing labels and aligns by duration', () => {
  const { moveStart, stride } = rowLayout(true);
  function row(t: number, bin: number, bps: number, mask = 127) {
    const b = Buffer.alloc(stride);
    b.writeUInt32LE(t);
    b.set([0, 0, mask, 123], 4);
    b[16] = bin;
    b.writeDoubleLE(bps, moveStart + 8);
    return b;
  }
  const bytes = Buffer.concat(
    [0, 1, 2].flatMap((t) => [
      row(t, 0, 30),
      row(t, 255, 200),
      row(t, 1, 1),
      row(t, 2, 3),
      row(t, 3, 200, 125),
    ]),
  );
  const fold = createFold(0, 4 * M15);
  reduceGrid(fold, bytes, { group: 'context', horizon: 2 });
  expect(fold.counts[0]).toMatchObject({
    signals: 2,
    labeled: 2,
    paired: 2,
    moments: 2,
    aligned: 1,
    sum: 60,
    control: 4,
    placebo: 2,
    hourSum: 30,
  });
  expect(fold.counts[30]).toMatchObject({ signals: 2, labeled: 0 });
  expect(fold.counts[1000].signals).toBe(10);
  expect(fold.rows).toBe(10);
  expect(() =>
    reduceGrid(fold, bytes, { group: 'context', horizon: 3 }),
  ).toThrow('horizon');
  bytes[16] = 10;
  expect(() =>
    reduceGrid(fold, bytes, { group: 'context', horizon: 2 }),
  ).toThrow('bin');
});

it('selects duration on past data and indexes the context rule correctly in subsequent periods', () => {
  const f = createFold(0, foldMs);
  const c = f.counts[perRegime + 1];
  Object.assign(c, {
    signals: 50,
    labeled: 50,
    paired: 50,
    moments: 40,
    aligned: 25,
    sum: 800,
    hourSum: 500,
  });
  const base = selectRules(Array(5).fill(f), 15, 'rolling');
  c.sum = 900;
  const extended = selectRules(Array(5).fill(f), 15, 'rolling', 'context');
  const choices = chooseDuration([
    { group: 'base', horizon: 1, picks: base },
    { group: 'context', horizon: 4, picks: extended },
    { group: 'context', horizon: 8, picks: extended },
  ]);
  expect(choices[1]).toMatchObject({
    group: 'context',
    horizon: 4,
    rule: { id: 60001 },
    minimumBps: 7.5,
  });
  c.sum = -800;
  expect(assess(choices, f, 15)[1].observed?.netBps).toBe(-35);
  expect(choices[1].training?.netBps).toBe(7.5);
  expect(choices[0].enabled).toBe(false);
});

it('rejects invalid sweep options before opening history', async () => {
  await expect(sweepMarket('', '', undefined, -1)).rejects.toThrow('cost');
  await expect(main(['sweep', '--rules', 'file'])).rejects.toThrow('sweep');
  await expect(main(['sweep', '--start', '2025-01-01'])).rejects.toThrow(
    'sweep',
  );
});

const native = process.env.TRADEJS_CHDB_TEST === '1' ? it : it.skip;
native(
  'matches real BaseContext, even with a later spike, and checks all seven exit timestamps',
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sweep-'));
    const start = Date.UTC(2024, 0, 1),
      time = (i: number) => start + i * M15;
    try {
      const bars = Array.from({ length: 250 }, (_, i) => {
        const close = 100 + i + (i === 121 ? 500 : 0);
        return {
          timestamp: time(i),
          open: close - 2,
          high: close + 3,
          low: close - 4,
          close,
          volume: 10 + i,
          turnover: (10 + i) * close,
        };
      });
      bars[119] = { ...bars[119], open: 218, high: 218, low: 218, close: 218 };
      const data = bars.slice(0, 121);
      const ref = createIndicators(data, data, {
        includeMlPayload: false,
      }).latestSnapshot()?.baseContext;
      expect(ref).toBeDefined();
      const csv = ['AAAUSDT', 'BTCUSDT'].flatMap((symbol) =>
        bars.flatMap((b, i) =>
          symbol === 'AAAUSDT' && i === 220
            ? []
            : [[symbol, ...Object.values(b)].join(',')],
        ),
      );
      await writeFile(join(dir, 'input.csv'), csv.join('\n') + '\n');
      queryMarketFiles(dir, [featureSql(start)]);
      await rename(join(dir, 'features.parquet'), join(dir, 'bars-a.parquet'));
      const [early, flat, actual] = queryMarketFiles(dir, [
        `SELECT ${Object.keys(contextCuts).join(',')} FROM (
      SELECT *,${contextSql} FROM file('bars-a.parquet',Parquet)
      WHERE symbol='AAAUSDT' WINDOW w AS (PARTITION BY symbol ORDER BY openTime), ${recentWindow})
      WHERE openTime IN (${time(18)},${time(119)},${time(120)}) ORDER BY openTime`,
        gridSql(start, time(120), time(126), time(250), true),
      ]);
      expect(early).toMatchObject({
        volumeRel20: null,
        turnoverRel20: null,
        rangePosition20: null,
      });
      expect(flat).toMatchObject({
        bodyStrength: null,
        upperWickPct: null,
        lowerWickPct: null,
        closeLocationInRange: null,
        effortVsResult: null,
      });
      const expected = {
        bodyStrength: ref?.regime.momentum.bodyStrength,
        closeLocationInRange: ref?.regime.momentum.closeLocationInRange,
        upperWickPct: ref?.structure.candleQuality.upperWickPct,
        lowerWickPct: ref?.structure.candleQuality.lowerWickPct,
        rangePosition20: ref?.structure.localRange.rangePosition20,
        volumeRel20: ref?.participation.volume.volumeRel20,
        turnoverRel20: ref?.participation.volume.turnoverRel20,
        effortVsResult: ref?.participation.volume.effortVsResult,
      };
      for (const [key, value] of Object.entries(expected))
        expect((actual as Record<string, number>)[key]).toBeCloseTo(value!, 10);
      const { stride, moveStart } = rowLayout(true);
      const bytes = await readFile(join(dir, 'grid.bin'));
      expect(bytes.length).toBe(6 * stride);
      expect(bytes[6]).toBe(127);
      for (const [index, h] of horizons.entries())
        expect(bytes.readDoubleLE(moveStart + index * 8)).toBeCloseTo(
          (bars[120 + h].close / bars[120].close - 1) * 10000,
        );
      // Missing bar 220 invalidates only the 96-bar label for the row at 124.
      expect(bytes[stride * 4 + 6]).toBe(63);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  30000,
);
