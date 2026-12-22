import { createHash } from 'node:crypto';
import type { DataDecision, TestingBoxResult } from '@tradejs/types';

type Summary = NonNullable<TestingBoxResult['dataSummary']>;

/** Count availability per requested field, including partially populated frames. */
export function recordProviderDecision(
  previous: Summary | undefined,
  decision: DataDecision,
): Summary {
  const summary: Summary = previous ?? {
    decisions: 0,
    hash: '',
    statuses: {},
    firstAsOf: decision.asOf,
    last: decision,
  };
  summary.decisions++;
  summary.last = decision;
  summary.hash = createHash('sha256')
    .update(summary.hash + decision.manifestHash)
    .digest('hex');
  const coverage = (summary.coverage ??= {});
  for (const [id, slice] of Object.entries(decision.inputs)) {
    const counts = (summary.statuses[id] ??= {});
    counts[slice.status] = (counts[slice.status] ?? 0) + 1;
    const fields = (coverage[id] ??= Object.create(null));
    for (const key of new Set([
      ...Object.keys(slice.values),
      ...Object.keys(slice.missing),
    ])) {
      const field = (fields[key] ??= {
        available: 0,
        missing: Object.create(null),
      });
      if (slice.values[key] != null && !slice.missing[key]) field.available++;
      else {
        const reason = slice.missing[key] || 'missing';
        field.missing[reason] = (field.missing[reason] ?? 0) + 1;
      }
    }
  }
  return summary;
}
