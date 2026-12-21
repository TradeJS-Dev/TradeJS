import assert from 'node:assert/strict';
import type { PortfolioEntryBatch } from '@tradejs/types';
import type { PortfolioCapture } from '../../portfolio/candidate';
import {
  type Features,
  type Predicate,
  type AdmissionScope,
  matches,
} from './features';

type Scope = {
  strategy: string;
  scope?: { side: AdmissionScope['side']; pattern?: string };
  risk: number;
};
export type PortfolioCombination = {
  veto?: Predicate[];
  direct?: Scope[];
  recoveries: (Scope & {
    where: Predicate[];
    minimumSymbols?: number;
    /** Split this limit across all matching offers at the same close, before submission. */
    groupRiskLimit?: number;
    replacePending?: boolean;
  })[];
};
type Candidate = PortfolioEntryBatch['candidates'][number];
export type Sizing = { risk: number; simultaneous?: number };

function accepts(rule: Scope, c: Candidate, pattern?: string) {
  return (
    rule.strategy === c.strategy &&
    (!rule.scope ||
      (rule.scope.side === c.direction &&
        (rule.scope.pattern === undefined || rule.scope.pattern === pattern)))
  );
}

/**
 * For an offline portfolio replay, pass a frozen rule per child and the native
 * selection's remaining soft rejects. Group *offers*, before slot allocation
 * or order rounding. Only explicit replacement rules may count a pending
 * offer and move it to the native immediate ranking.
 */
export function portfolioSizing(
  rules: PortfolioCombination,
  candidates: readonly Candidate[],
  data: ReadonlyMap<string, Features>,
  patterns: ReadonlyMap<string, string | undefined>,
  rejected: ReadonlySet<string>,
  pending: ReadonlySet<string> = new Set(),
) {
  const recover = new Map<string, Sizing>();
  for (const rule of rules.recoveries) {
    const group = candidates.filter(
      (c) =>
        rejected.has(c.id) &&
        (!pending.has(c.id) || rule.replacePending === true) &&
        accepts(rule, c, patterns.get(c.id)) &&
        matches(rule.where, data.get(c.id)!) &&
        !matches(rules.veto ?? [], data.get(c.id)!),
    );
    const simultaneous = new Set(group.map((c) => c.symbol)).size;
    const min = rule.minimumSymbols ?? 1;
    assert.ok(Number.isInteger(min) && min > 0);
    if (rule.groupRiskLimit !== undefined)
      assert.ok(
        Number.isFinite(rule.groupRiskLimit) && rule.groupRiskLimit > 0,
        'Invalid group risk limit',
      );
    if (simultaneous < min) continue;
    const risk =
      rule.groupRiskLimit === undefined
        ? rule.risk
        : Math.min(rule.risk, rule.groupRiskLimit / group.length);
    for (const c of group) {
      assert.ok(!recover.has(c.id), 'Ambiguous recovery');
      recover.set(c.id, { risk, simultaneous });
    }
  }
  return recover;
}

// Called only for direct selections. The runtime reads this plan after
// selection, then normalizes the order and validates actual submission risk.
export function sizePortfolioOrder(
  rules: PortfolioCombination,
  c: Candidate,
  capture: PortfolioCapture,
  pattern: string | undefined,
  base: number,
  recovery?: Sizing,
) {
  const direct = (rules.direct ?? []).filter((rule) =>
    accepts(rule, c, pattern),
  );
  assert.ok(direct.length <= 1, 'Ambiguous direct sizing');
  const sizing = recovery ?? direct[0];
  if (!sizing) return;
  const plan = capture.decision.orderPlan;
  assert.ok(
    sizing.risk > 0 &&
      sizing.risk <= base &&
      plan.qty > 0 &&
      Number.isFinite(plan.qty),
  );
  plan.qty *= sizing.risk / base;
  return sizing.risk;
}
