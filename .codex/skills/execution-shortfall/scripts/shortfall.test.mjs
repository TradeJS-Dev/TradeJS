import assert from 'node:assert/strict';
import test from 'node:test';
import { shortfall } from './shortfall.mts';

const sample = {
  orderId: 'id',
  symbol: 'ETHUSDT',
  strategy: 'Example',
  direction: 'LONG',
  runtimeLineage: {
    schemaVersion: 3,
    strategyRevision: 'rev',
    deploymentCompositionId: 'composition',
  },
  signalCloseTimestamp: 100,
  signalClosePrice: 100,
  arrivalMid: 101,
  bid: 100.5,
  ask: 101.5,
  arrivalSnapshotTime: 110,
  arrivalSource: 'top_of_book',
  orderSubmitTime: 120,
  orderAckTime: 140,
  fillSource: 'exchange_position',
  fillTime: 180,
  fillAvgPrice: 102,
  qty: 2,
  fee: 0.1,
};
const calibration = (overrides = {}) => ({
  reportType: 'execution-calibration',
  samples: [{ ...sample, ...overrides }],
});

test('reconciles the signed price difference and counts fees once', () => {
  const result = shortfall(calibration(), 'id');
  assert.deepEqual(result.priceShortfall, { usdt: 4, bps: 200 });
  assert.equal(result.components.decisionToMid.usdt, 2);
  assert.equal(result.components.midToTouch.usdt, 1);
  assert.equal(result.components.unexplained.usdt, 1);
  assert.equal(result.total.usdt, 4.1);
  assert.equal(result.feeSource, 'calibration_estimate');
  assert.equal(result.latencyMs.submitToObservation, 60);
  assert.equal(result.latencyMs.submitToLastFill, null);
  const better = shortfall(calibration({ direction: 'SHORT' }), 'id');
  assert.equal(better.priceShortfall.usdt, -4);
  assert.equal(better.components.midToTouch.usdt, 1);
  assert.equal(better.total.usdt, -3.9);
});

test('reconciles partial fills by quantity, detects duplicates and reports missing fee evidence', () => {
  const fill = {
    symbol: 'ETHUSDT',
    side: 'Sell',
    orderId: '123',
    orderLinkId: 'id',
    execId: 'x',
    execPrice: '98',
    execQty: '3',
    execFee: '0.3',
    feeCurrency: 'USDT',
    execTime: '170',
  };
  const other = {
    ...fill,
    execId: 'y',
    execPrice: '100',
    execQty: '1',
    execFee: '0.1',
    execTime: '150',
  };
  const report = calibration({
    direction: 'SHORT',
    fillSource: 'requested_price',
  });
  const result = shortfall(report, 'id', [fill, other]);
  assert.equal(result.fill.price, 98.5);
  assert.equal(result.fill.first, 150);
  assert.equal(result.latencyMs.submitToLastFill, 50);
  assert.equal(result.feeSource, 'exchange_executions');
  assert.equal(result.priceShortfall.usdt, 6);
  assert.equal(result.total.usdt, 6.4);
  assert.equal(result.qtyDifference, 2);
  assert.equal(
    shortfall(report, 'id', [fill, { ...other, feeCurrency: null }]).total,
    null,
  );
  assert.throws(() => shortfall(report, 'id', [fill, fill]), /duplicate/);
  assert.throws(
    () => shortfall(report, 'id', [{ ...fill, side: 'Buy' }]),
    /does not match/,
  );
  assert.throws(() => shortfall(report, 'id'), /Observed fill/);
});

test('compares a matched replay at the same quantity and refuses a conflicting contract', () => {
  const match = {
    orderLinkId: 'id',
    symbol: 'ETHUSDT',
    strategy: 'Example',
    direction: 'SHORT',
    backtestPrice: 103,
  };
  const replay = { replay: { runtimeComparison: { matched: [match] } } };
  const report = calibration({ direction: 'SHORT' });
  const result = shortfall(report, 'id', undefined, replay);
  assert.deepEqual(result.replayToFill, { usdt: 2, bps: 100 });
  match.symbol = 'BTCUSDT';
  assert.throws(
    () => shortfall(report, 'id', undefined, replay),
    /Incompatible replay/,
  );
});

test('does not infer spread or a delay from future quotes or incomplete telemetry', () => {
  const result = shortfall(
    calibration({ arrivalSnapshotTime: 121, fee: null }),
    'id',
  );
  assert.equal(result.total, null);
  assert.equal(result.components.midToTouch, null);
  assert.equal(result.components.decisionToMid, null);
  assert.equal(result.components.unexplained.usdt, 4);
  assert.equal(result.latencyMs.quoteAge, null);
  assert.equal(
    shortfall(calibration({ arrivalSource: 'simulation' }), 'id').arrivalMid,
    null,
  );
  assert.throws(
    () => shortfall(calibration({ runtimeLineage: null }), 'id'),
    /lineage/,
  );
  assert.throws(
    () => shortfall({ ...calibration(), samples: [sample, sample] }, 'id'),
    /exactly one/,
  );
});
