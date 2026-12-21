import assert from 'node:assert/strict';
import type {
  PortfolioEntryBatch,
  PortfolioEntryCandidate,
  PortfolioStrategyEntry,
  Signal,
} from '@tradejs/types';
import { matches, type Features, type Variant } from './features';
import type { PortfolioCapture } from '../../portfolio/candidate';

export function selectedPattern(signal: Signal) {
  const context = signal.additionalIndicators?.tradingPatternsContext;
  return context &&
    typeof context === 'object' &&
    'selectedPattern' in context &&
    typeof context.selectedPattern === 'string'
    ? context.selectedPattern
    : undefined;
}

type Gate = PortfolioEntryCandidate['gate'];
type Trial = Extract<Variant, { kind: 'probe' | 'admit' | 'control' }>;

export function originalGate(
  gate: Gate,
  analysis: Signal['aiAnalysis'],
  direction: Signal['direction'],
  minimum: number,
): Gate {
  if (!gate.approved) return gate;
  assert.ok(
    analysis &&
      typeof analysis.quality === 'number' &&
      Number.isFinite(analysis.quality),
    'Missing gate decision',
  );
  const score =
    analysis.direction === direction ? Math.round(analysis.quality) : 0;
  if (score >= minimum) return gate;
  return {
    ...gate,
    approved: false,
    reason: `AI_QUALITY_BELOW_MIN (${score} < ${minimum})`,
  };
}

// Keep the local model running in PARITY. Defer only its numeric threshold to
// the batch, where native portfolio confirmations and competing entries are known.
export function missedAdmission(
  entry: PortfolioStrategyEntry,
  trial: Trial,
  hookReason?: string,
) {
  const declinedByHook = new WeakSet<Signal>();
  const minimum = new Map<string, number>();
  const instrumented: PortfolioStrategyEntry = {
    ...entry,
    resolveChildren(config) {
      return entry.resolveChildren(config).map((child) => {
        const { manifest } = child.entry;
        if (hookReason) {
          const gate = manifest.hooks?.beforeEntryGate;
          assert.ok(
            gate &&
              child.config.AI_ENABLED !== true &&
              entry.manifest.name === manifest.name,
            'Expected standalone non-AI entry policy',
          );
          return {
            ...child,
            entry: {
              ...child.entry,
              manifest: {
                ...manifest,
                hooks: {
                  ...manifest.hooks,
                  async beforeEntryGate(params) {
                    assert.equal(params.ctx.env, 'PARITY');
                    const result = await gate(params);
                    if (result?.allow !== false || result.reason !== hookReason)
                      return result;
                    const signal =
                      params.decision.signal ?? params.entry.signal;
                    assert.ok(signal, 'No identity for rejected signal');
                    declinedByHook.add(signal);
                    return { allow: true };
                  },
                },
              },
            },
          };
        }
        if (child.config.AI_ENABLED !== true) return child;
        const adapter = manifest.aiAdapter;
        const map = adapter?.mapEntryRuntimeFromConfig;
        const original = map?.(child.config);
        assert.ok(
          map &&
            original?.mode === 'gate' &&
            original.enabled !== false &&
            Number(original.minQuality) > 0,
          'Unsupported gate ' + manifest.name,
        );
        minimum.set(manifest.name, Number(original.minQuality));
        return {
          ...child,
          entry: {
            ...child.entry,
            manifest: {
              ...manifest,
              aiAdapter: {
                ...adapter,
                mapEntryRuntimeFromConfig(settings) {
                  const policy = map(settings);
                  assert.ok(
                    settings.ENV === 'PARITY' &&
                      policy?.mode === 'gate' &&
                      policy.minQuality === original.minQuality,
                    'Unexpected replay policy',
                  );
                  return { ...policy, minQuality: 0 };
                },
              },
            },
          },
        };
      });
    },
  };
  return {
    entry: instrumented,
    select(
      batch: PortfolioEntryBatch,
      captures: readonly PortfolioCapture[],
      data: Map<string, Features>,
      narrow?: (
        remaining: ReadonlySet<string>,
        pending: ReadonlySet<string>,
      ) => ReadonlySet<string>,
    ) {
      assert.equal(captures.length, batch.candidates.length);
      const restored = new Map<string, Gate>();
      const eligible = new Set<string>();
      for (const [j, c] of batch.candidates.entries()) {
        const { signal, decision, approved } = captures[j];
        const threshold = minimum.get(c.strategy);
        const deferred = declinedByHook.has(signal);
        if (!threshold && !deferred) continue;
        const analysis = signal.aiAnalysis;
        const gate = deferred
          ? {
              ...c.gate,
              approved: false,
              reason: 'STUDY_ENTRY_POLICY:' + hookReason,
            }
          : originalGate(c.gate, analysis, c.direction, threshold!);
        if (gate.approved) continue;
        restored.set(c.id, gate);
        c.gate = gate;
        if (
          !approved ||
          gate.explicitHardBlock ||
          decision.orderPlan.positionIntent === 'increase' ||
          (analysis?.direction != null && analysis.direction !== c.direction)
        )
          continue;
        if (
          trial.kind === 'probe' ||
          (trial.kind === 'admit' &&
            (narrow || matches(trial.where, data.get(c.id)!)) &&
            (!trial.scope ||
              (trial.scope.side === c.direction &&
                selectedPattern(signal) === trial.scope.pattern)))
        )
          eligible.add(c.id);
      }
      const baseline = entry.selectEntries(batch);
      const pending = new Set(baseline.pending.map((p) => p.candidateId));
      if (!narrow) for (const id of pending) eligible.delete(id);
      for (const id of baseline.ranked) eligible.delete(id);
      if (narrow) {
        const keep = narrow(eligible, pending);
        for (const id of eligible) if (!keep.has(id)) eligible.delete(id);
      }
      // Recompute ranks only after eligibility is frozen. A promoted pending
      // offer must leave the confirmation queue exactly once.
      for (const c of batch.candidates)
        if (eligible.has(c.id))
          c.gate = { ...c.gate, approved: true, reason: null };
      const chosen = eligible.size ? entry.selectEntries(batch) : baseline;
      assert.deepEqual(
        chosen.pending,
        baseline.pending.filter((p) => !eligible.has(p.candidateId)),
        'Unexpected change to native confirmations',
      );
      for (const id of pending)
        if (eligible.has(id))
          assert.ok(
            chosen.ranked.includes(id),
            'Missing immediate replacement',
          );
      return { chosen, restored, eligible, pending };
    },
  };
}
