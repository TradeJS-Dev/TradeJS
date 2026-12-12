import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

type Sample = {
  orderId: string;
  signalId: string | null;
  symbol: string;
  strategy: string;
  direction: 'LONG' | 'SHORT';
  qty: number | null;
  signalCloseTimestamp: number | null;
  signalClosePrice: number | null;
  arrivalSnapshotTime: number | null;
  arrivalSource: string | null;
  arrivalMid: number | null;
  bid: number | null;
  ask: number | null;
  orderSubmitTime: number | null;
  orderAckTime: number | null;
  fillSource: string | null;
  fillAvgPrice: number | null;
  fillTime: number | null;
  fee: number | null;
  replayEntryResidualBps: number | null;
  runtimeLineage: {
    schemaVersion: number;
    strategyRevision: string;
    deploymentCompositionId: string;
  };
};
type Fill = {
  orderId: string;
  orderLinkId?: string;
  symbol: string;
  side: string;
  execId: string;
  execPrice: string | number;
  execQty: string | number;
  execTime: string | number;
  execFee?: string | number | null;
  feeCurrency?: string;
};
type Calibration = { reportType: string; samples: Sample[] };
type ReplayMatch = {
  orderId: string | null;
  orderLinkId: string | null;
  runtimeSignalId: string | null;
  symbol: string;
  strategy: string;
  direction: string;
  backtestPrice: number | null;
};
type Replay = { replay: { runtimeComparison: { matched: ReplayMatch[] } } };

function matchedPrice(replay: Replay, sample: Sample) {
  const rows = replay.replay?.runtimeComparison?.matched;
  assert(Array.isArray(rows), 'Expected replay-runtime-evidence JSON');
  const matches = rows.filter(
    (row) =>
      row.orderId === sample.orderId || row.orderLinkId === sample.orderId,
  );
  assert.equal(matches.length, 1, 'Expected one replay match for this order');
  const match = matches[0];
  assert(
    match.symbol === sample.symbol &&
      match.strategy === sample.strategy &&
      match.direction === sample.direction &&
      (!match.runtimeSignalId ||
        !sample.signalId ||
        match.runtimeSignalId === sample.signalId) &&
      positive(match.backtestPrice),
    'Incompatible replay entry',
  );
  return match.backtestPrice;
}

function positive(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0;
}

function readFills(sample: Sample, fills: Fill[]) {
  assert(
    Array.isArray(fills) && fills.length,
    'Expected executions for one order',
  );
  const ids = new Set<string>();
  let qty = 0,
    notional = 0,
    first = Infinity,
    last = 0;
  let fee: number | null = 0;
  for (const fill of fills) {
    assert(
      fill.orderId &&
        fill.orderId === fills[0].orderId &&
        (fill.orderId === sample.orderId ||
          fill.orderLinkId === sample.orderId) &&
        fill.symbol === sample.symbol &&
        fill.side === (sample.direction === 'LONG' ? 'Buy' : 'Sell'),
      'Execution does not match this order',
    );
    assert(
      fill.execId && !ids.has(fill.execId),
      'Missing or duplicate execution ID',
    );
    ids.add(fill.execId);
    const price = Number(fill.execPrice);
    const size = Number(fill.execQty);
    const time = Number(fill.execTime);
    assert(
      positive(price) &&
        positive(size) &&
        Number.isSafeInteger(time) &&
        time > 0,
      'Invalid execution',
    );
    first = Math.min(first, time);
    last = Math.max(last, time);
    qty += size;
    notional += price * size;
    if (
      fill.feeCurrency !== 'USDT' ||
      fill.execFee == null ||
      String(fill.execFee).trim() === ''
    ) {
      fee = null;
    } else {
      const cost = Number(fill.execFee);
      assert(Number.isFinite(cost), 'Invalid execution fee');
      if (fee !== null) fee += cost;
    }
  }
  return {
    source: 'executions',
    qty,
    price: notional / qty,
    first,
    last,
    fee,
    count: fills.length,
  };
}

function elapsed(end: number | null, start: number | null) {
  return positive(end) && positive(start) && end >= start ? end - start : null;
}

export function shortfall(
  report: Calibration,
  orderId: string,
  fills?: Fill[],
  replay?: Replay,
) {
  assert(
    report.reportType === 'execution-calibration' &&
      Array.isArray(report.samples),
    'Expected execution-calibration JSON',
  );
  const matches = report.samples.filter((sample) => sample.orderId === orderId);
  assert(
    orderId && matches.length === 1,
    'Expected exactly one runtime sample for this order',
  );
  const sample = matches[0];
  const {
    direction,
    symbol,
    runtimeLineage,
    signalClosePrice: base,
    signalCloseTimestamp: decision,
    arrivalSnapshotTime: arrival,
    orderSubmitTime: submit,
    orderAckTime: ack,
    bid,
    ask,
  } = sample;
  assert(
    runtimeLineage?.schemaVersion === 3 &&
      runtimeLineage.strategyRevision &&
      runtimeLineage.deploymentCompositionId,
    'Missing v3 runtime lineage',
  );
  assert(
    (direction === 'LONG' || direction === 'SHORT') && /^\S+USDT$/.test(symbol),
    'Expected a directional USDT entry',
  );
  assert(positive(base), 'Missing signal close benchmark');
  const fill =
    fills === undefined
      ? {
          source: sample.fillSource,
          qty: sample.qty,
          price: sample.fillAvgPrice,
          first: null,
          last: null,
          fee: sample.fee,
          count: null,
        }
      : readFills(sample, fills);
  assert(
    fill.source === 'exchange_position' || fill.source === 'executions',
    'Observed fill required. Supply --fills for requested or unknown prices',
  );
  const { price, qty, fee } = fill;
  const positionObservedAt =
    sample.fillSource === 'exchange_position' ? sample.fillTime : null;
  assert(
    positive(price) && positive(qty),
    'Missing actual entry price or quantity',
  );
  assert(fee == null || Number.isFinite(fee), 'Invalid fee');
  const sign = direction === 'LONG' ? 1 : -1;
  const notional = base * qty;
  const cost = (usdt: number) => ({ usdt, bps: (usdt / notional) * 10_000 });
  const move = (from: number, to: number) => cost(sign * (to - from) * qty);
  const benchmarkCost = move(base, price);
  const replayPrice =
    replay === undefined ? null : matchedPrice(replay, sample);
  const validQuote =
    sample.arrivalSource === 'top_of_book' &&
    !(positive(bid) && positive(ask) && bid > ask) &&
    elapsed(arrival, decision) !== null &&
    elapsed(submit, arrival) !== null &&
    ((fill.first ?? positionObservedAt) == null ||
      elapsed(fill.first ?? positionObservedAt, submit) !== null);
  const quoted = validQuote && positive(bid) && positive(ask);
  const midpoint = quoted
    ? (bid + ask) / 2
    : validQuote && positive(sample.arrivalMid)
      ? sample.arrivalMid
      : null;
  const touch = quoted ? (direction === 'LONG' ? ask : bid) : null;
  return {
    diagnostic: 'entry-execution-shortfall',
    orderId,
    signalId: sample.signalId,
    strategy: sample.strategy,
    symbol,
    direction,
    runtimeLineage,
    timestampsMs: {
      decision,
      arrival,
      submit,
      ack,
      positionObservedAt,
      firstFill: fill.first,
      lastFill: fill.last,
    },
    latencyMs: {
      decisionToSubmit: elapsed(submit, decision),
      quoteAge: elapsed(submit, arrival),
      submitToAck: elapsed(ack, submit),
      submitToObservation: elapsed(positionObservedAt, submit),
      submitToLastFill: elapsed(fill.last, submit),
    },
    signalClosePrice: base,
    arrivalSource: sample.arrivalSource ?? null,
    arrivalMid: midpoint,
    arrivalTouch: touch,
    fill,
    sampleQty: sample.qty,
    qtyDifference: positive(sample.qty) ? qty - sample.qty : null,
    signalNotionalUSDT: notional,
    priceShortfall: benchmarkCost,
    replayPrice,
    replayToFill: replayPrice === null ? null : move(replayPrice, price),
    components: {
      decisionToMid: midpoint === null ? null : move(base, midpoint),
      midToTouch:
        midpoint === null || touch === null ? null : move(midpoint, touch),
      unexplained: move(touch ?? midpoint ?? base, price),
    },
    feeSource:
      fee == null
        ? null
        : fills === undefined
          ? 'calibration_estimate'
          : 'exchange_executions',
    fees: fee == null ? null : cost(fee),
    total: fee == null ? null : cost(benchmarkCost.usdt + fee),
    calibrationReplayResidualBps: sample.replayEntryResidualBps ?? null,
  };
}

async function artifact(file: string) {
  const bytes = await readFile(file);
  return {
    data: JSON.parse(bytes.toString()),
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      calibration: { type: 'string' },
      order: { type: 'string' },
      fills: { type: 'string' },
      replay: { type: 'string' },
    },
  });
  assert(
    values.calibration && values.order,
    'Pass --calibration <report.json> --order <id> [--fills <fills.json>] [--replay <replay.json>]',
  );
  const report = await artifact(values.calibration);
  const fills = values.fills ? await artifact(values.fills) : null;
  const replay = values.replay ? await artifact(values.replay) : null;
  console.log(
    JSON.stringify(
      {
        calibrationSha256: report.sha256,
        fillsSha256: fills?.sha256 ?? null,
        replaySha256: replay?.sha256 ?? null,
        ...shortfall(report.data, values.order, fills?.data, replay?.data),
      },
      null,
      2,
    ),
  );
}
