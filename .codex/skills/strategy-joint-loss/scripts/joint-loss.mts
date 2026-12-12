import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { calculatePearsonCorrelation } from '@tradejs/core/indicators';

const day = 86_400_000;
const sha = (bytes: Buffer | string) =>
  createHash('sha256').update(bytes).digest('hex');

async function loadVariant(root: string, variant: string) {
  const manifest = JSON.parse(
    await readFile(join(root, 'manifest.json'), 'utf8'),
  );
  assert(
    manifest.schema === 'tradejs-core-research-manifest/v1' &&
      manifest.status === 'completed',
    'Expected a completed research:core bundle',
  );
  const bytes = await readFile(join(root, 'spec.json'));
  assert.equal(
    sha(bytes),
    manifest.artifactHashes['spec.json'],
    'spec.json checksum mismatch',
  );
  const spec = JSON.parse(bytes.toString()) as {
    schema: string;
    researchId: string;
    strategy: string;
    execution: { connector: string; maxLossValue: number };
    window: { start: number; end: number };
    universe: { symbols: string[]; sha256: string };
    variants: { id: string; configSha256: string }[];
  };
  assert(
    spec.schema === 'tradejs-core-research/v1' &&
      spec.researchId === manifest.researchId,
    'Unexpected spec',
  );
  const selected = spec.variants.filter((v) => v.id === variant);
  assert.equal(selected.length, 1, 'Expected one matching variant');
  assert.equal(
    spec.execution.maxLossValue,
    10,
    'Expected historical MAX_LOSS_VALUE=10',
  );
  const symbols = new Set(spec.universe.symbols);
  assert(
    symbols.size > 0 && [...symbols].every((s) => /^\S+USDT$/.test(s)),
    'USDT universe required',
  );
  assert.equal(
    sha(JSON.stringify(spec.universe.symbols)),
    spec.universe.sha256,
    'Universe checksum mismatch',
  );
  const { start, end } = spec.window;
  assert(
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start,
    'Invalid window',
  );
  const pnl = new Map<number, number>();
  const hash = createHash('sha256');
  const input = createReadStream(join(root, 'trades.jsonl'));
  const lines = createInterface({ input, crlfDelay: Infinity });
  input.on('data', (chunk) => hash.update(chunk));
  for await (const line of lines) {
    if (!line.trim()) continue;
    const trade = JSON.parse(line);
    if (trade.variantId !== variant) continue;
    const { exitTimestamp, netProfit } = trade;
    assert(
      trade.strategy === spec.strategy &&
        symbols.has(trade.symbol) &&
        Number.isFinite(netProfit) &&
        Number.isSafeInteger(exitTimestamp) &&
        exitTimestamp >= start &&
        exitTimestamp < end,
      'Invalid completed trade',
    );
    const date = Math.floor(exitTimestamp / day) * day;
    pnl.set(date, (pnl.get(date) ?? 0) + netProfit);
  }
  const tradesSha256 = hash.digest('hex');
  assert.equal(
    tradesSha256,
    manifest.artifactHashes['trades.jsonl'],
    'trades.jsonl checksum mismatch',
  );
  return {
    pnl,
    start,
    end,
    execution: spec.execution,
    universe: spec.universe.sha256,
    source: {
      researchId: spec.researchId,
      strategy: spec.strategy,
      variant,
      configSha256: selected[0].configSha256,
      specSha256: sha(bytes),
      tradesSha256,
    },
  };
}

function cutoff(values: number[], count: number) {
  return [...values].sort((a, b) => a - b)[count - 1];
}

function measuredCorrelation(left: number[], right: number[]) {
  // Repeated decimal PnL can differ from its computed mean by a rounding error.
  if (
    left.every((value) => value === left[0]) ||
    right.every((value) => value === right[0])
  )
    return null;
  return calculatePearsonCorrelation(left, right);
}

function overlap(left: number[], right: number[], a: number, b: number) {
  const indices = [];
  for (let i = 0; i < left.length; i++) {
    if (left[i] <= a && right[i] <= b) indices.push(i);
  }
  return indices;
}

// Simulate the same joint count with the observed marginal tail sizes.
// Recompute the cutoffs in each draw to account for the finite sample.
function gaussianReference(n: number, rho: number, a: number, b: number) {
  const draws = 1000;
  const seed = 72491;
  let state = seed;
  function uniform() {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return (state + 0.5) / 4294967296;
  }
  const scale = Math.sqrt(Math.max(0, 1 - rho * rho));
  const counts: number[] = [];
  for (let draw = 0; draw < draws; draw++) {
    const x = [],
      y = [];
    for (let i = 0; i < n; i++) {
      const radius = Math.sqrt(-2 * Math.log(uniform()));
      const angle = 2 * Math.PI * uniform();
      const first = radius * Math.cos(angle);
      x.push(first);
      y.push(rho * first + scale * radius * Math.sin(angle));
    }
    counts.push(overlap(x, y, cutoff(x, a), cutoff(y, b)).length);
  }
  counts.sort((x, y) => x - y);
  return {
    draws,
    seed,
    meanJointDays: counts.reduce((x, y) => x + y, 0) / draws,
    central95JointDays: [counts[24], counts[974]],
  };
}

export async function jointLoss(
  leftDir: string,
  leftId: string,
  rightDir: string,
  rightId: string,
  fraction = 0.1,
) {
  assert(
    fraction > 0 && fraction < 0.5,
    'Expected --fraction between 0 and 0.5',
  );
  const left = await loadVariant(leftDir, leftId);
  const right = await loadVariant(rightDir, rightId);
  assert.notDeepEqual(
    left.source,
    right.source,
    'Choose two different variants',
  );
  assert.deepEqual(
    left.execution,
    right.execution,
    'Different execution assumptions',
  );
  assert.equal(left.universe, right.universe, 'Different ordered universes');
  const start = Math.ceil(Math.max(left.start, right.start) / day) * day;
  const end = Math.floor(Math.min(left.end, right.end) / day) * day;
  assert(start < end, 'No common complete UTC day');
  const days = (end - start) / day;
  // Only fully covered days in two completed, hash-checked runs can have zero exits.
  const series = (pnl: Map<number, number>) =>
    Array.from({ length: days }, (_, i) => pnl.get(start + day * i) ?? 0);
  const x = series(left.pnl),
    y = series(right.pnl);
  const correlation = measuredCorrelation(x, y);
  const count = Math.ceil(days * fraction);
  const a = cutoff(x, count),
    b = cutoff(y, count);
  const common = {
    diagnostic: 'joint-realized-loss',
    sources: [left.source, right.source],
    execution: left.execution,
    universeSha256: left.universe,
    start,
    end,
    days,
    fraction,
    correlation,
    thresholdsUSDT: [a, b],
    negativeDays: [x, y].map((values) => values.filter((v) => v < 0).length),
  };
  if (correlation === null || a >= 0 || b >= 0) {
    return {
      ...common,
      status: 'insufficient',
      reason: 'flat series or nonnegative cutoff',
      jointDays: null,
    };
  }
  const tailA = x.filter((v) => v <= a).length;
  const tailB = y.filter((v) => v <= b).length;
  const indices = overlap(x, y, a, b);
  const jointDays = indices.length;
  const observed = {
    ...common,
    tailDays: [tailA, tailB],
    jointDays,
    jointLosses: indices.map((i) => ({
      dateUTC: new Date(start + day * i).toISOString().slice(0, 10),
      leftUSDT: x[i],
      rightUSDT: y[i],
    })),
    probabilityRightGivenLeft: jointDays / tailA,
    probabilityLeftGivenRight: jointDays / tailB,
  };
  if (days < 20 || jointDays < 5 || tailA === days || tailB === days)
    return {
      ...observed,
      status: 'insufficient',
      reason: 'too few distinct joint loss observations',
    };
  const tailCorrelation = measuredCorrelation(
    indices.map((i) => x[i]),
    indices.map((i) => y[i]),
  );
  if (tailCorrelation === null)
    return { ...observed, status: 'insufficient', reason: 'flat joint tail' };
  const reference = gaussianReference(days, correlation, tailA, tailB);
  return {
    ...observed,
    status: 'diagnostic',
    tailCorrelation,
    reference,
    excessJointDays: jointDays - reference.meanJointDays,
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      left: { type: 'string' },
      right: { type: 'string' },
      leftVariant: { type: 'string' },
      rightVariant: { type: 'string' },
      fraction: { type: 'string', default: '0.1' },
    },
  });
  assert(
    values.left && values.right && values.leftVariant && values.rightVariant,
    'Pass --left <bundle> --leftVariant <id> --right <bundle> --rightVariant <id>',
  );
  console.log(
    JSON.stringify(
      await jointLoss(
        values.left,
        values.leftVariant,
        values.right,
        values.rightVariant,
        Number(values.fraction),
      ),
      null,
      2,
    ),
  );
}
