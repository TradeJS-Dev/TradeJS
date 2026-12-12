import assert from 'node:assert/strict';
import { assessPortfolioAdmission } from '@tradejs/core/portfolio';
import type { Direction } from '@tradejs/types';

export interface ReplayAccountConfig {
  startingCapitalUsdt: number;
  shortInitialRiskLimitUsdt?: number;
}
export interface ReplayAdmission {
  signalId: string;
  decisionKey: string;
  symbol: string;
  direction: Direction;
  timestamp: number;
  phase: 'pending' | 'submit';
  qty: number;
  price: number;
  originalStop: number;
  requestedRisk: number;
}
interface Allocation {
  decisionKey: string;
  direction: Direction;
  initialRisk: number;
  notional: number;
  originalStop: number;
  phase: 'pending' | 'submit';
  filled: boolean;
}

/** One account per native shared replay, never a portfolio reconstructed from exits. */
export function createPortfolioReplayAccount(
  config: ReplayAccountConfig,
  feeRate: number,
) {
  assert.ok(
    Number.isFinite(config.startingCapitalUsdt) &&
      config.startingCapitalUsdt > 0,
  );
  assert.ok(
    config.shortInitialRiskLimitUsdt === undefined ||
      (Number.isFinite(config.shortInitialRiskLimitUsdt) &&
        config.shortInitialRiskLimitUsdt >= 0),
  );
  let cash = config.startingCapitalUsdt;
  const nativeCash = new Map<string, number>();
  const held = new Map<string, Allocation>();
  const admissionEvents: Array<
    ReplayAdmission & {
      allowed: boolean;
      reason: string | null;
      initialRisk: number | null;
      notional: number | null;
    }
  > = [];
  const markedEquity: Array<[number, number]> = [];
  const shortRiskByCycle: Array<[number, number, number]> = [];
  let maxShortInitialRisk = 0;
  let maxFilledShortInitialRisk = 0;
  let cycleMaxReserved = 0;
  let cycleMaxFilled = 0;
  const observeRisk = () => {
    let total = 0,
      filled = 0;
    for (const p of held.values())
      if (p.direction === 'SHORT') {
        total += p.initialRisk;
        if (p.filled) filled += p.initialRisk;
      }
    maxShortInitialRisk = Math.max(maxShortInitialRisk, total);
    maxFilledShortInitialRisk = Math.max(maxFilledShortInitialRisk, filled);
    cycleMaxReserved = Math.max(cycleMaxReserved, total);
    cycleMaxFilled = Math.max(cycleMaxFilled, filled);
    assert.ok(
      config.shortInitialRiskLimitUsdt === undefined ||
        total <= config.shortInitialRiskLimitUsdt + 1e-9,
      'SHORT initial risk limit exceeded',
    );
    return { total, filled };
  };
  return {
    syncCash(key: string, delta: number) {
      assert.ok(Number.isFinite(delta), 'Missing native cash observation');
      cash += delta - (nativeCash.get(key) ?? 0);
      nativeCash.set(key, delta);
    },
    reserve(event: ReplayAdmission) {
      const previous = held.get(event.signalId);
      assert.ok(
        !previous || (previous.phase === 'pending' && event.phase === 'submit'),
        'Duplicate portfolio reservation',
      );
      const assessment = assessPortfolioAdmission({
        cash,
        feeRate,
        shortInitialRiskLimit: config.shortInitialRiskLimitUsdt,
        held: [...held]
          .filter(([id]) => id !== event.signalId)
          .map(([, value]) => ({
            ...value,
            notional:
              value.notional * (value.phase === 'pending' ? 1 + feeRate : 1),
          })),
        entry: {
          direction: event.direction,
          qty: event.qty,
          executionPrice: event.price,
          originalStop: event.originalStop,
        },
      });
      admissionEvents.push({ ...event, ...assessment });
      if (
        !assessment.allowed ||
        assessment.initialRisk === null ||
        assessment.notional === null
      ) {
        held.delete(event.signalId);
        return false;
      }
      held.set(event.signalId, {
        decisionKey: event.decisionKey,
        direction: event.direction,
        initialRisk: assessment.initialRisk,
        notional: assessment.notional,
        originalStop: event.originalStop,
        phase: event.phase,
        filled: false,
      });
      observeRisk();
      return true;
    },
    confirmFill(signalId: string) {
      const allocation = held.get(signalId);
      assert.ok(
        allocation && allocation.phase === 'submit',
        'Fill without submitted risk reservation',
      );
      allocation.filled = true;
      observeRisk();
    },
    allocation(signalId: string) {
      return held.get(signalId);
    },
    release(signalId: string) {
      held.delete(signalId);
    },
    mark(timestamp: number, unrealized: number) {
      assert.ok(Number.isFinite(unrealized), 'Missing open-position mark');
      markedEquity.push([timestamp, cash + unrealized]);
      shortRiskByCycle.push([timestamp, cycleMaxReserved, cycleMaxFilled]);
      const current = observeRisk();
      cycleMaxReserved = current.total;
      cycleMaxFilled = current.filled;
    },
    finish(end: number, nativeNetPnl: number) {
      assert.equal(held.size, 0, 'Unreleased portfolio reservations at end');
      assert.ok(
        Math.abs(cash - config.startingCapitalUsdt - nativeNetPnl) < 1e-6,
        'Shared cash does not reconcile to native completed PnL',
      );
      markedEquity.push([end, cash]);
      return {
        startingCapitalUsdt: config.startingCapitalUsdt,
        shortInitialRiskLimitUsdt: config.shortInitialRiskLimitUsdt ?? null,
        maxShortInitialRisk,
        maxFilledShortInitialRisk,
        admissionEvents,
        markedEquity,
        shortRiskByCycle,
        finalCashUsdt: cash,
        finalOpenPositions: held.size,
      };
    },
  };
}
