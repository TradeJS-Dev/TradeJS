import type {
  PortfolioEntryBatch,
  PortfolioEntryCandidate,
  PortfolioEntrySelection,
} from '@tradejs/types';

export function validatePortfolioSelection(
  batch: PortfolioEntryBatch,
  selection: PortfolioEntrySelection,
  step: number,
): Map<string, number> {
  const reductions = new Map<string, number>();
  for (const { candidateId, fraction } of selection.reductions ?? []) {
    if (
      !(Number.isFinite(fraction) && fraction > 0 && fraction < 1) ||
      reductions.has(candidateId) ||
      !selection.ranked.includes(candidateId)
    )
      throw Error('Invalid portfolio reduction');
    reductions.set(candidateId, fraction);
  }
  const seen = new Set<string>();
  const available = new Map(batch.candidates.map((item) => [item.id, item]));
  const take = (id: string): PortfolioEntryCandidate => {
    const candidate = available.get(id);
    if (!candidate || seen.has(id)) {
      throw new Error(`Unknown or repeated portfolio candidate: ${id}`);
    }
    seen.add(id);
    return candidate;
  };
  for (const id of selection.ranked) {
    const { gate, recoverable } = take(id);
    if (
      !gate.approved &&
      !(
        reductions.has(id) &&
        recoverable &&
        !gate.explicitHardBlock &&
        gate.reason?.startsWith('AI_QUALITY_BELOW_MIN (')
      )
    )
      throw new Error(`Rejected immediate entry: ${id}`);
  }
  for (const { candidateId, confirmAt } of selection.pending) {
    const { gate } = take(candidateId);
    if (
      gate.approved ||
      gate.explicitHardBlock ||
      !gate.reason?.startsWith('AI_QUALITY_BELOW_MIN (') ||
      confirmAt !== batch.closedAt + step
    ) {
      throw new Error(`Invalid delayed portfolio entry: ${candidateId}`);
    }
  }
  return reductions;
}
