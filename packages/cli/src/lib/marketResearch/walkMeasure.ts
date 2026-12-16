import { link, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { queryMarketFiles } from './chdb';
import { fileFor, type MarketDataset } from './dataset';
import { M15 } from './features';
import {
  families,
  type Group,
  layouts,
  gridSize,
  gridSpec,
  gridSql,
  perRegime,
  rowLayout,
} from './walkGrid';

export function empty() {
  return {
    signals: 0,
    labeled: 0,
    paired: 0,
    moments: 0,
    aligned: 0,
    wins: 0,
    sum: 0,
    control: 0,
    placebo: 0,
    hourSum: 0,
    hourControl: 0,
  };
}
export type Totals = ReturnType<typeof empty>;
export type Fold = {
  start: number;
  end: number;
  counts: Totals[];
  rows: number;
  slots: number[];
};
export function createFold(start: number, end: number): Fold {
  return {
    start,
    end,
    counts: Array.from({ length: gridSize }, empty),
    rows: 0,
    slots: gridSpec.regimes.map(() => 0),
  };
}

// Each row contributes to just one cell in each family. Track only touched cells
// and remove all simultaneous hits from their own comparison group.
export type Series = { group: Group; horizon: number; folds: Fold[] };
type Target = Pick<Series, 'group' | 'horizon'> & { fold: Fold };
export function reduceGrid(
  fold: Fold,
  bytes: Buffer,
  target?: Pick<Series, 'group' | 'horizon'>,
) {
  const { stride: rowBytes, moveStart, steps } = rowLayout(Boolean(target));
  const { group, horizon } = target ?? {
    group: 'base',
    horizon: gridSpec.horizon,
  };
  const { fieldOffsets, signs } = layouts[group];
  const index = steps.indexOf(horizon);
  if (index < 0) throw new Error('Unsupported horizon');
  const mask = 1 << index,
    valueOffset = moveStart + 8 * index;
  const pool = new Float64Array(fieldOffsets.length),
    available = new Uint32Array(fieldOffsets.length),
    random = new Float64Array(fieldOffsets.length);

  if (bytes.length % rowBytes !== 0) throw new Error('Truncated grid');
  const tierCount = new Uint32Array(perRegime),
    tierSum = new Float64Array(perRegime);
  const tierIds = new Uint16Array(perRegime),
    tickIds = new Uint16Array(perRegime);
  const tickCount = new Uint32Array(perRegime),
    tickSum = new Float64Array(perRegime);
  const tickPeer = new Float64Array(perRegime),
    tickRandom = new Float64Array(perRegime);
  const first = new Int32Array(families.length),
    alt = new Float64Array(families.length);
  let offset = 0,
    previous = -1;
  const slotAt = (p: number) => bytes.readUInt32LE(p);
  while (offset < bytes.length) {
    const t = slotAt(offset),
      regime = bytes[offset + 5];
    if (
      t <= previous ||
      regime >= fold.slots.length ||
      fold.start + (t + steps[0]) * M15 >= fold.end
    )
      throw new Error('Invalid timestamp or regime');
    // The short horizons can still have labels at the end of the period.
    if (fold.start + (t + horizon) * M15 >= fold.end) break;
    previous = t;
    fold.slots[regime]++;
    const base = regime * perRegime;
    let nTick = 0,
      lastTier = -1;
    while (offset < bytes.length && slotAt(offset) === t) {
      const tier = bytes[offset + 4];
      if (tier <= lastTier || tier > 2) throw new Error('Invalid tier order');
      lastTier = tier;
      let nTier = 0;
      pool.fill(0);
      available.fill(0);
      alt.fill(NaN);
      while (
        offset < bytes.length &&
        slotAt(offset) === t &&
        bytes[offset + 4] === tier
      ) {
        const valid = bytes[offset + 6] & mask,
          move = bytes.readDoubleLE(offset + valueOffset);
        if (
          bytes[offset + 7] !== 123 ||
          bytes[offset + 5] !== regime ||
          bytes[offset + 6] >= 1 << steps.length ||
          !Number.isFinite(move)
        )
          throw new Error('Invalid grid row');
        for (let j = 8; j < moveStart; j++)
          if (bytes[offset + j] > 9 && (j < 16 || bytes[offset + j] !== 255))
            throw new Error('Invalid grid bin');
        for (let f = 0; f < fieldOffsets.length; f++) {
          const cols = fieldOffsets[f];
          const a = bytes[offset + cols[0]],
            b = bytes[offset + cols[1]],
            c = bytes[offset + cols[2]];
          if (a === 255 || b === 255 || c === 255) continue;
          const id = f * 1000 + 100 * a + 10 * b + c;
          const totals = fold.counts[base + id];
          totals.signals++;
          if (!valid) continue;
          totals.labeled++;
          pool[f] += move;
          if (!available[f]++) random[f] = move;
          if (tierCount[id]++ === 0) tierIds[nTier++] = id;
          tierSum[id] += move;
          // The first non-hit in seeded hash order is a random matched peer.
          if (available[f] === 1) first[f] = id;
          else if (first[f] !== id && Number.isNaN(alt[f])) alt[f] = move;
        }
        offset += rowBytes;
      }
      for (let i = 0; i < nTier; i++) {
        const id = tierIds[i],
          hits = tierCount[id],
          family = Math.floor(id / 1000),
          peers = available[family] - hits;
        if (peers >= 2) {
          if (!tickCount[id]) tickIds[nTick++] = id;
          tickCount[id] += hits;
          tickSum[id] += tierSum[id];
          tickPeer[id] += (hits * (pool[family] - tierSum[id])) / peers;
          tickRandom[id] +=
            hits * (id === first[family] ? alt[family] : random[family]);
        }
        tierCount[id] = tierSum[id] = 0;
      }
    }
    const aligned = (t + 1) % horizon === 0;
    for (let i = 0; i < nTick; i++) {
      const id = tickIds[i],
        k = tickCount[id],
        weight = signs[id] / k;
      const signal = tickSum[id] * weight,
        control = tickPeer[id] * weight;
      const totals = fold.counts[base + id];
      totals.paired += k;
      totals.moments++;
      totals.sum += signal;
      totals.control += control;
      totals.placebo += tickRandom[id] * weight;
      if (signal > control) totals.wins++;
      if (aligned) {
        totals.aligned++;
        totals.hourSum += signal;
        totals.hourControl += control;
      }
      tickCount[id] = tickSum[id] = tickPeer[id] = tickRandom[id] = 0;
    }
  }
  fold.rows += offset / rowBytes;
}

export async function measurePeriod(
  root: string,
  dataset: MarketDataset,
  start: number,
  end: number,
  targets: Target[],
  wide: boolean,
) {
  for (const [index, part] of dataset.parts.entries()) {
    const from = Math.max(start, part.start),
      until = Math.min(end, part.end);
    if (until <= from) continue;
    const dir = await mkdtemp(join(root, '.walk-'));
    try {
      await link(fileFor(root, part.sha256), join(dir, 'bars-a.parquet'));
      if (wide && index > 0 && from - part.start < 19 * M15)
        await link(
          fileFor(root, dataset.parts[index - 1].sha256),
          join(dir, 'bars-prev.parquet'),
        );
      if (until < end)
        await link(
          fileFor(root, dataset.parts[index + 1].sha256),
          join(dir, 'bars-b.parquet'),
        );
      queryMarketFiles(dir, [gridSql(start, from, until, end, wide)]);
      const bytes = await readFile(join(dir, 'grid.bin'));
      for (const target of targets)
        reduceGrid(target.fold, bytes, wide ? target : undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  for (const { group, fold } of targets) {
    if (!fold.rows)
      throw new Error(
        'No eligible observations in fold ' + new Date(start).toISOString(),
      );
    // Every eligible row must be represented exactly once per family.
    const signals = fold.counts.reduce((sum, c) => sum + c.signals, 0);
    if (
      signals > fold.rows * families.length ||
      (group === 'base' && signals !== fold.rows * families.length)
    )
      throw new Error('Incomplete grid aggregation');
  }
}

export async function measureFold(
  root: string,
  dataset: MarketDataset,
  start: number,
  end: number,
) {
  const fold = createFold(start, end);
  await measurePeriod(
    root,
    dataset,
    start,
    end,
    [{ group: 'base', horizon: gridSpec.horizon, fold }],
    false,
  );
  return fold;
}
