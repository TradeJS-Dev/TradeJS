import assert from 'node:assert/strict';
import type { MarketReplayOptions } from '../../replay/portfolioStrategyReplay';
import { selectedPattern } from './missedAdmission';
import type { Observation } from './features';

type RecordOrders = NonNullable<MarketReplayOptions['recordOrders']>;
type Test = Parameters<RecordOrders>[1];
type ReplayAction = (connector: Test, budget: number) => Promise<void>;
export type SizedObservation = Observation & {
  pattern?: string;
  exitReason?: string;
  rawQty?: number;
};
const same = (a: number, b: number) =>
  assert.ok(
    Number.isFinite(a) && Math.abs(a - b) < 1e-7,
    'Replay economics differ',
  );

// Only for independent, cash-unconstrained direct positions with quantity-
// invariant management. Replay the native order stream, never scale the PnL.
// Any rejection, partial exit divergence or timing change invalidates reuse.
export class RiskReplay {
  private readonly streams = new Map<
    string,
    { make: () => Test; actions: ReplayAction[] }
  >();
  private readonly orders = new Map<
    string,
    { qty: number; pattern?: string }
  >();
  private readonly decisions = new Map<string, Observation>();
  record: RecordOrders = (symbol, test, make) => {
    const actions: ReplayAction[] = [];
    assert.ok(!this.streams.has(symbol));
    this.streams.set(symbol, { make, actions });
    const {
      placeOrder,
      setStopLoss,
      setTakeProfits,
      checkExits,
      closePosition,
    } = test;
    test.placeOrder = async (order) => {
      const accepted = await placeOrder(order);
      if (!accepted) return accepted;
      assert.ok(order.signal && order.positionIntent !== 'increase');
      const id = JSON.stringify([symbol, order.signal.signalId]);
      const pattern = selectedPattern(order.signal);
      assert.ok(!this.orders.has(id));
      this.orders.set(id, { qty: order.qty, pattern });
      const signal = order.signal;
      actions.push(async (conn, budget) => {
        const row = this.decisions.get(id);
        assert.ok(row?.fill && !row.fill.delayed && row.fill.requested === 10);
        assert.equal(await conn.getPosition(symbol), null);
        const qty = row.recovered ? order.qty * (budget / 10) : order.qty;
        const placed = await conn.placeOrder({
          ...order,
          signal: { ...signal },
          qty,
          beforeSubmit: undefined,
        });
        assert.ok(
          placed,
          'Sizing changed admission for ' + id + ' at ' + budget,
        );
      });
      return accepted;
    };
    test.setStopLoss = async (order) => {
      const placed = await setStopLoss(order);
      assert.ok(placed);
      actions.push(async (c) => {
        assert.ok(await c.setStopLoss(order));
      });
      return placed;
    };
    test.setTakeProfits = async (order) => {
      const placed = await setTakeProfits(order);
      assert.ok(placed);
      actions.push(async (c) => {
        assert.ok(await c.setTakeProfits(order));
      });
      return placed;
    };
    test.checkExits = async (candle) => {
      actions.push(async (c) => {
        await c.checkExits(candle);
      });
      return checkExits(candle);
    };
    test.closePosition = async (order) => {
      const closed = await closePosition(order);
      assert.ok(closed);
      actions.push(async (c) => {
        const position = await c.getPosition(symbol);
        assert.ok(position && (await c.closePosition(order)));
      });
      return closed;
    };
  };
  bind(rows: ReadonlyMap<string, Observation>) {
    for (const [id, r] of rows)
      if (r.fill) {
        assert.ok(this.orders.has(id));
        this.decisions.set(id, r);
      }
    assert.equal(this.decisions.size, this.orders.size);
  }
  async run(budget: number) {
    assert.ok(Number.isFinite(budget) && budget > 0 && budget <= 10);
    const results = new Map<string, SizedObservation>();
    for (const [symbol, { make, actions }] of this.streams) {
      if (!actions.length) continue;
      const conn = make();
      for (const action of actions) await action(conn, budget);
      assert.equal(await conn.getPosition(symbol), null);
      for (const rec of await conn.drainMlResultsBatch()) {
        const id = JSON.stringify([symbol, rec.signalId]);
        const r = this.decisions.get(id),
          t = rec.tradeResult,
          order = this.orders.get(id);
        assert.ok(t && r?.fill && order && !results.has(id));
        assert.equal(t.entryTimestamp, r.fill.entry);
        assert.equal(t.exitTimestamp, r.fill.exit);
        same(t.entryPrice, r.fill.price);
        const fee = t.openFee + t.closeFee;
        if (!r.recovered || budget === 10) {
          same(t.qty, r.fill.qty);
          same(t.netProfit, r.fill.net);
          same(fee, r.fill.fee);
          same(t.totalSlippageCost ?? 0, r.fill.slippage);
        }
        assert.ok(
          t.qty > 0 && t.qty <= r.fill.qty && Number.isFinite(t.netProfit),
        );
        const requested = r.recovered ? budget : 10;
        results.set(id, {
          ...r,
          pattern: order.pattern,
          exitReason: t.exitReason,
          rawQty: order.qty,
          fill: {
            ...r.fill,
            qty: t.qty,
            net: t.netProfit,
            fee,
            slippage: t.totalSlippageCost ?? 0,
            requested,
            planned:
              r.fill.planned === null
                ? null
                : (r.fill.planned * requested) / 10,
          },
        });
      }
    }
    assert.equal(results.size, this.decisions.size);
    return [...results.values()];
  }
}
