/** @jest-environment node */
import { gridSize, decodeRule, perRegime, foldMs, rowBytes } from '../walkGrid';
import { createFold, reduceGrid, empty, type Fold } from '../walkMeasure';
import { assess, selectRules, confirm, describeTotals } from '../walkSelection';

it('maps 50,000 distinct conditions to balanced, preassigned directions', () => {
  const keys = new Set<string>();
  let longs = 0;
  for (let id = 0; id < gridSize; id++) {
    const r = decodeRule(id);
    keys.add(
      r.regime +
        JSON.stringify(
          [...r.where].sort((a, b) => a.field.localeCompare(b.field)),
        ),
    );
    if (r.side === 'LONG') longs++;
  }
  expect([keys.size, longs]).toEqual([50000, 25000]);
  expect(() => decodeRule(gridSize)).toThrow('ID');
  expect(decodeRule(49999)).toMatchObject({
    side: 'LONG',
    family: 'range-trend',
    regime: 'neutral',
    where: [
      { field: 'rangePct', lower: 100, upper: null },
      { field: 'ret15mBps', lower: 100, upper: null },
      { field: 'turnoverRatio', lower: 5, upper: null },
    ],
  });
});

function row(slot: number, tier: number, bin: number, bps: number, valid = 1) {
  const bytes = Buffer.alloc(rowBytes);
  bytes.writeUInt32LE(slot);
  bytes.set([tier, 1, valid, 123], 4);
  bytes.fill(bin, 8, 16);
  bytes.writeDoubleLE(bps, 16);
  return bytes;
}
it('excludes the entire hit group, needs two controls and weights simultaneous events once', () => {
  const fold = createFold(0, foldMs);
  reduceGrid(
    fold,
    Buffer.concat([
      row(3, 0, 1, 40),
      row(3, 0, 1, 20),
      row(3, 0, 2, 2),
      row(3, 0, 3, -4),
      row(3, 1, 1, 90),
      row(3, 1, 2, -200),
      row(3, 2, 1, -150, 0),
      row(3, 2, 1, 10),
      row(3, 2, 2, 6),
      row(3, 2, 2, 8),
      row(4, 0, 2, 1),
      row(4, 0, 1, -4),
      row(4, 0, 2, 3),
    ]),
  );
  const t = fold.counts[perRegime + 111];
  expect(t).toMatchObject({
    signals: 6,
    labeled: 5,
    paired: 4,
    moments: 2,
    aligned: 1,
    wins: 1,
  });
  expect(t.sum).toBeCloseTo(70 / 3 - 4);
  expect(t.control).toBeCloseTo(5 / 3 + 2);
  expect(t.placebo).toBeCloseTo(10 / 3 + 1);
  expect(describeTotals(t, 15).alignedNetBps).toBeCloseTo(70 / 3 - 15);
  expect(fold.counts[perRegime + 1111].sum).toBeCloseTo(-t.sum);
  expect(fold.slots).toEqual([0, 2, 0, 0, 0]);
  expect(() => reduceGrid(fold, row(0, 0, 10, 5))).toThrow('bin');
  expect(() => reduceGrid(fold, Buffer.alloc(10))).toThrow('Truncated');
});

function totals(net: number) {
  return {
    ...empty(),
    signals: 45,
    labeled: 40,
    paired: 35,
    moments: 20,
    aligned: 12,
    sum: (15 + net) * 20,
    hourSum: (15 + net) * 12,
  };
}
function sample(i: number): Fold {
  const counts = Array.from({ length: gridSize }, () => zero);
  counts[12] = totals(3);
  counts[13] = totals(i === 0 ? -1 : 6);
  return {
    start: i * foldMs,
    end: (i + 1) * foldMs,
    counts,
    rows: 100,
    slots: [],
  };
}
const zero = empty();
it('chooses from the previous five blocks only and moves forward one block at a time', () => {
  const folds = Array.from({ length: 6 }, (_, i) => sample(i));
  const picks = selectRules(folds.slice(0, 5), 15, 'rolling');
  expect(picks[0]).toMatchObject({
    supported: 2,
    qualified: 1,
    rule: { id: 12 },
    enabled: true,
  });
  expect(picks[1]).toMatchObject({ rule: null, enabled: false });
  folds[5].counts[12] = totals(-80);
  expect(assess(picks, folds[5], 15)[0].observed?.netBps).toBe(-80);
  expect(picks[0].training?.netBps).toBe(3);
  const second = selectRules(folds.slice(1), 15, 'rolling');
  expect(second[0].rule?.id).toBe(13);
  expect(() => selectRules(folds, 15, 'static')).toThrow('Incomplete');
});
it('does not confirm a profitable average when one test half or aligned hours fail', () => {
  const rows = Array.from({ length: 6 }, () => totals(5));
  expect(confirm(rows, 15).passed).toBe(true);
  rows[0].hourSum = -5000;
  expect(confirm(rows, 15).passed).toBe(false);
  rows[0] = totals(-15);
  expect(confirm(rows, 15).overall.netBps).toBeGreaterThan(0);
  expect(confirm(rows, 15).passed).toBe(false);
  expect(describeTotals(zero, 15).meanBps).toBeNull();
});
