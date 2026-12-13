import { readCoreResearchTrace } from './trace';
import type { CoreResearchSpec } from './types';

/** Fixed calendar blocks measure concentration, not statistical independence. */
export async function assessCoreResearchSupport(
  spec: CoreResearchSpec,
  criteria: NonNullable<CoreResearchSpec['support']>,
) {
  const symbols = new Set(spec.universe.symbols);
  const blockMs = spec.robustness.clusterDays * 86_400_000;
  const variants = [];
  const change = criteria.change;
  const kind = change?.kind ?? 'signal';
  for (const variant of spec.variants) {
    if (!variant.traceFiles?.length) continue;
    const setups = new Set<string>();
    const decisions = new Map<string, Map<string, number>>();
    const timestamps = new Set<number>();
    const blocks = new Map<number, Set<number>>();
    const seenSymbols = new Set<string>();
    const runs = new Set<string | undefined>();
    let fallbackRows = 0;
    for await (const event of readCoreResearchTrace(variant.traceFiles)) {
      if (variant.runId && event.backtestRunId !== variant.runId) continue;
      runs.add(event.backtestRunId);
      if (
        event.event === 'skip_summary' ||
        (kind === 'exit'
          ? event.event !== 'position_exited'
          : kind === 'entry'
            ? event.event !== 'entry_executed' &&
              event.event !== 'entry_rejected'
            : event.event !== 'signal_emitted' &&
              event.event !== 'entry_rejected') ||
        event.strategy !== spec.strategy ||
        !symbols.has(event.symbol) ||
        (spec.hypothesis.target !== 'ALL' &&
          event.direction !== spec.hypothesis.target) ||
        !Number.isSafeInteger(event.timestamp) ||
        event.timestamp < spec.window.start ||
        event.timestamp >= spec.window.end
      )
        continue;
      timestamps.add(event.timestamp);
      seenSymbols.add(event.symbol);
      if (
        event.setupIdentitySource === 'strategy-context' &&
        event.setupIdentity
      ) {
        const id = JSON.stringify([
          event.symbol,
          event.direction,
          event.setupIdentity,
        ]);
        setups.add(id);
        const decision =
          event.event === 'position_exited'
            ? [event.exitCode, event.exitReason]
            : kind === 'entry'
              ? [
                  event.event,
                  event.researchEntryDecision?.allowed ??
                    event.event === 'entry_executed',
                ]
              : [];
        const rows = decisions.get(id) ?? new Map<string, number>();
        rows.set(
          JSON.stringify([event.timestamp, ...decision]),
          event.timestamp,
        );
        decisions.set(id, rows);
      } else fallbackRows++;
      const block = Math.floor((event.timestamp - spec.window.start) / blockMs);
      const times = blocks.get(block) ?? new Set<number>();
      times.add(event.timestamp);
      blocks.set(block, times);
    }
    if (runs.size > 1)
      throw new Error(`Support traces mix runs for ${variant.id}`);
    variants.push({
      id: variant.id,
      role: variant.role,
      setups,
      decisions,
      events: timestamps.size,
      symbols: seenSymbols.size,
      fallbackRows,
      blocks: [...blocks]
        .sort(([a], [b]) => a - b)
        .map(([index, times]) => ({
          start: spec.window.start + index * blockMs,
          events: times.size,
        })),
      passed:
        timestamps.size >= criteria.minimumEvents &&
        blocks.size >= criteria.minimumBlocks,
    });
  }
  const control = variants.find((v) => v.role === 'control');
  const candidates = variants.filter((v) => v.role === 'candidate');
  const comparisons = control
    ? candidates.map((candidate) => {
        let added = 0,
          removed = 0,
          modified = 0;
        const changedBlocks = new Set<number>();
        for (const id of new Set([...control.setups, ...candidate.setups])) {
          const left = control.decisions.get(id);
          const right = candidate.decisions.get(id);
          if (!left) added++;
          else if (!right) removed++;
          else if (
            left.size === right.size &&
            [...left.keys()].every((key) => right.has(key))
          )
            continue;
          else modified++;
          for (const [key, time] of [...(left ?? []), ...(right ?? [])]) {
            if (!left?.has(key) || !right?.has(key))
              changedBlocks.add(
                Math.floor((time - spec.window.start) / blockMs),
              );
          }
        }
        return {
          candidate: candidate.id,
          commonSetups: control.setups.size - removed,
          kind,
          added,
          removed,
          modified,
          changedSetups: added + removed + modified,
          changedBlocks: changedBlocks.size,
        };
      })
    : [];
  const missing =
    !control ||
    ((criteria.minimumCommonSetups !== undefined || !!change) &&
      candidates.length !==
        spec.variants.filter((v) => v.role === 'candidate').length) ||
    (!!change && variants.some((v) => v.fallbackRows > 0 || !v.events));
  const insufficient =
    variants.some((v) => !v.passed) ||
    comparisons.some(
      (c) =>
        c.commonSetups < (criteria.minimumCommonSetups ?? 0) ||
        (!!change &&
          (c.changedSetups < change.minimumSetups ||
            c.changedBlocks < change.minimumBlocks)),
    );
  return {
    schema: 'tradejs-core-research-support/v1',
    window: { start: spec.window.start, end: spec.window.end },
    target: spec.hypothesis.target,
    blockDays: spec.robustness.clusterDays,
    criteria,
    status: missing
      ? 'missing-evidence'
      : change && comparisons.some((c) => c.changedSetups === 0)
        ? 'no-effect'
        : insufficient
          ? 'insufficient-support'
          : 'supported',
    variants: variants.map(({ setups, decisions: _decisions, ...variant }) => ({
      ...variant,
      explicitSetups: setups.size,
    })),
    comparisons,
  };
}
