import type { DataDecision } from '@tradejs/types';
import { recordProviderDecision } from '../providerSummary';

it('counts zero midpoints separately from missing day anchors and stale decisions', () => {
  const frame = (asOf: number, stale: boolean): DataDecision => ({
    asOf,
    snapshot: null,
    manifestHash: String(asOf),
    inputs: {
      'demo.quote': {
        asOf,
        status: stale ? 'stale' : 'partial',
        revisionHash: 'rev',
        values: { mid: stale ? null : 0, change: null },
        missing: stale
          ? { mid: 'stale', change: 'stale' }
          : { change: 'no_day_anchor' },
      },
    },
  });
  const first = recordProviderDecision(undefined, frame(120000, false));
  const result = recordProviderDecision(first, frame(180000, true));
  expect(result).toMatchObject({
    firstAsOf: 120000,
    last: { asOf: 180000 },
    decisions: 2,
    statuses: { 'demo.quote': { partial: 1, stale: 1 } },
    coverage: {
      'demo.quote': {
        mid: { available: 1, missing: { stale: 1 } },
        change: { available: 0, missing: { no_day_anchor: 1, stale: 1 } },
      },
    },
  });
});
