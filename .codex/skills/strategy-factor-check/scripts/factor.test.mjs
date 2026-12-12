import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateFactor } from './factor.mts';

const start = Date.UTC(2026, 0, 1, 1);
const step = 900_000;
const symbols = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT', 'EUSDT'];
const window = {
  start,
  end: start + 3 * step,
  interval: 15,
  horizons: [1, 2],
  symbols,
};

function fixture(changes = {}) {
  return async (universe, interval, from, until) => {
    assert.equal(interval, 15);
    assert.equal(until, window.end - step);
    const rows = [];
    for (const [index, symbol] of universe.entries()) {
      for (let t = from; t < until; t += step) {
        const bar = (t + step - start) / step;
        // At the next quarter-hour, reverse the ranking since the hour close.
        const series = [
          100 + index,
          (100 + index) * (1 - index / 16),
          (100 + index) * (1 + index / 16),
        ];
        const close = changes[symbol]?.[bar] ?? series[bar] ?? 100;
        if (close !== 0) rows.push({ symbol, timestamp: t, close });
      }
    }
    return rows.reverse();
  };
}

test('aligns by symbol and UTC hour, ranks each decision, and censors the end', async () => {
  const {
    results: [one, two],
  } = await evaluateFactor(window, fixture());
  assert.equal(one.meanRankIC, -1);
  assert.equal(one.icPeriods, 2);
  assert.equal(one.boundaryPeriods, 1);
  assert.equal(two.meanRankIC, 1);
  assert.equal(two.pairedPeriods, 1);
  assert.equal(two.pairedTopMinusBottomPp, 25);
  assert.equal(two.quintilesLowToHigh[4].meanBeatBtcRate, 1);
  assert.equal(one.quintilesLowToHigh[4].meanBeatBtcRate, 0.5);
  assert.deepEqual(
    two.quintilesLowToHigh.map((g) => g.meanExcessPct),
    [6.25, 12.5, 18.75, 25, 31.25],
  );
});

test('missing future prices never change membership or bridge a gap', async () => {
  const testWindow = { ...window, symbols: [...symbols, 'FUSDT', 'GUSDT'] };
  const {
    results: [one, two],
    coverage,
  } = await evaluateFactor(testWindow, fixture({ GUSDT: { 1: 0 } }));
  assert.equal(coverage.GUSDT.missingBars, 1);
  assert.equal(one.missingOutcomes, 1);
  assert.equal(two.missingOutcomes, 1);
  assert.equal(two.quintilesLowToHigh[4].observations, 0);
  assert.equal(two.pairedTopMinusBottomPp, null);
});

test('tied scores share a group and constant ranks are uninformative', async () => {
  const tied = Object.fromEntries(
    symbols.map((symbol) => [symbol, { 0: 100 }]),
  );
  const {
    results: [, two],
  } = await evaluateFactor(window, fixture(tied));
  assert.equal(two.meanRankIC, null);
  assert.equal(two.quintilesLowToHigh[2].observations, 5);
  assert.equal(two.pairedTopMinusBottomPp, null);
});

test('moving BTC cannot break ties between unchanged targets', async () => {
  const prices = [1, 2.1, 3.8, 4.2, 5];
  const flat = Object.fromEntries(
    symbols.map((symbol, i) => [
      symbol,
      {
        0: prices[i],
        1: prices[i],
        2: prices[i] * (1.01 + i / 100),
      },
    ]),
  );
  const report = await evaluateFactor(
    { ...window, start: start + step, horizons: [1] },
    fixture({ ...flat, BTCUSDT: { 0: 100000, 1: 100010, 2: 100010 } }),
  );
  assert.equal(report.results[0].meanRankIC, null);
  assert.equal(report.results[0].quintilesLowToHigh[2].observations, 5);
});

test('missing BTC, non-USDT, duplicates and gaps in decision history fail closed', async () => {
  const report = await evaluateFactor(window, fixture({ BTCUSDT: { 0: 0 } }));
  assert.equal(report.missingBenchmarkPeriods, 3);
  assert.equal(report.results[0].meanRankIC, null);
  await assert.rejects(
    evaluateFactor({ ...window, symbols: [...symbols, 'ETHUSDC'] }, fixture()),
    /USDT/,
  );
  await assert.rejects(
    evaluateFactor(window, async (...args) => {
      const rows = await fixture()(...args);
      return [...rows, rows[0]];
    }),
    /Duplicate/,
  );
});
