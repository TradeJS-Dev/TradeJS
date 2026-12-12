import assert from 'node:assert/strict';
import {
  buildResearchEntryPayload,
  evaluateResearchEntryPolicy,
  matchesResearchEntryRules,
} from '@tradejs/node/backtest';
import type { PortfolioEntryBatch, ResearchEntryPolicy } from '@tradejs/types';
import type { PortfolioCapture } from '../portfolio/candidate';

export interface PortfolioResearchSelectionConfig {
  /** Frozen rules; null blocks a side, [] preserves its original approval. */
  rules: ResearchEntryPolicy['rules'];
  order: 'ticker' | 'short-relative-turnover';
  /** A causal, preregistered market series at the completed batch timestamp. */
  breadthAt?: (closedAt: number) => number | undefined;
  /** Additional learned SHORT filter; LONG never passes through this filter. */
  shortGate?: ResearchEntryPolicy;
}

/** Batch-level filters do not alter quantities, exits, or native execution. */
export function createPortfolioResearchSelection(
  config: PortfolioResearchSelectionConfig,
) {
  return async (
    batch: PortfolioEntryBatch,
    captures: readonly PortfolioCapture[],
  ) => {
    const captured = new Map(
      captures.map((capture) => [capture.signal.signalId, capture]),
    );
    assert.equal(captured.size, captures.length, 'Duplicate captured signal');
    const scores = new Map<string, number>();
    const selected: PortfolioEntryBatch['candidates'][number][] = [];
    for (const candidate of batch.candidates) {
      const capture = captured.get(candidate.id);
      assert.ok(capture, 'Candidate without native decision');
      if (!candidate.gate.approved) continue;
      const rules = config.rules[candidate.direction];
      if (rules === null) continue;
      const latest = batch.market.candle(candidate.symbol, 0);
      const prior = Array.from(
        { length: 20 },
        (_, back) => batch.market.candle(candidate.symbol, back + 1)?.turnover,
      );
      let relativeTurnoverMedian20: number | undefined;
      if (
        latest &&
        Number.isFinite(latest.turnover) &&
        prior.every(
          (value) => typeof value === 'number' && Number.isFinite(value),
        )
      ) {
        const sorted = (prior as number[]).sort((a, b) => a - b);
        const denominator = sorted[9] + sorted[10];
        if (denominator > 0) {
          const value = (2 * latest.turnover) / denominator;
          if (Number.isFinite(value)) relativeTurnoverMedian20 = value;
        }
      }
      const breadth = config.breadthAt?.(batch.closedAt);
      const nativePayload = buildResearchEntryPayload(capture.signal);
      const additional = nativePayload.additionalIndicators;
      const payload = {
        ...nativePayload,
        additionalIndicators: {
          ...(additional &&
          typeof additional === 'object' &&
          !Array.isArray(additional)
            ? additional
            : {}),
          portfolioResearch: {
            marketBreadth:
              typeof breadth === 'number' && Number.isFinite(breadth)
                ? breadth
                : undefined,
            relativeTurnoverMedian20,
          },
        },
      };
      if (!matchesResearchEntryRules(payload, rules)) continue;
      if (
        candidate.direction === 'SHORT' &&
        config.shortGate &&
        !(await evaluateResearchEntryPolicy(config.shortGate, capture.signal))
      )
        continue;
      if (
        candidate.direction === 'SHORT' &&
        config.order === 'short-relative-turnover' &&
        relativeTurnoverMedian20 === undefined
      )
        continue;
      scores.set(candidate.id, relativeTurnoverMedian20 ?? 0);
      selected.push(candidate);
    }
    selected.sort((a, b) => a.symbol.localeCompare(b.symbol));
    // Keep LONG ticker slots fixed. Only exchange SHORT within this same batch.
    const shorts = selected
      .filter(({ direction }) => direction === 'SHORT')
      .sort((a, b) =>
        config.order === 'ticker'
          ? a.symbol.localeCompare(b.symbol)
          : scores.get(b.id)! - scores.get(a.id)! ||
            a.symbol.localeCompare(b.symbol),
      );
    let shortIndex = 0;
    return {
      ranked: selected.map((candidate) =>
        candidate.direction === 'SHORT'
          ? shorts[shortIndex++].id
          : candidate.id,
      ),
      pending: [],
    };
  };
}
