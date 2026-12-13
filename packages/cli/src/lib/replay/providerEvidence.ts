import { isDeepStrictEqual } from 'node:util';
import { intervalToMs } from '@tradejs/core/data';
import { prepareDataSnapshot } from '@tradejs/node/dataProviders';
import { providerHash } from '@tradejs/infra/dataProviders';
import type {
  DataBinding,
  DataDecision,
  DataRun,
  DataSnapshot,
  RuntimeSignalEvaluationRecord,
} from '@tradejs/types';

export async function makeEvidenceRuns(
  root: string,
  strategy: string,
  bindings: readonly DataBinding[],
  evaluations: readonly RuntimeSignalEvaluationRecord[],
) {
  const verified = new Map<string, DataSnapshot>();
  const bySymbol = new Map<string, Map<number, DataDecision>>();
  for (const row of evaluations) {
    if (row.strategy !== strategy) continue;
    const decision = row.dataDecision;
    if (
      !decision?.snapshot ||
      !isDeepStrictEqual(row.runtimeLineage?.dataInputs, bindings) ||
      decision.asOf !== row.timestamp + intervalToMs(row.interval)
    )
      throw Error('Missing or inconsistent provider evidence for ' + strategy);
    const { manifestHash, ...body } = decision;
    if (manifestHash !== providerHash(body))
      throw Error('Invalid data decision checksum');
    const key = providerHash(decision.snapshot);
    const snapshot =
      verified.get(key) ?? (await prepareDataSnapshot(root, decision.snapshot));
    if (!snapshot) throw Error('Missing provider snapshot');
    verified.set(key, snapshot);
    const expected =
      bySymbol.get(row.symbol) ?? new Map<number, DataDecision>();
    if (expected.has(decision.asOf))
      throw Error('Duplicate provider evidence for ' + row.symbol);
    expected.set(decision.asOf, { ...decision, snapshot });
    bySymbol.set(row.symbol, expected);
  }
  if (!bySymbol.size) throw Error('Provider evaluation history unavailable');
  const runs = new Map<string, DataRun>();
  for (const [symbol, expected] of bySymbol)
    runs.set(symbol, { inputs: bindings, bindings, expected });
  return runs;
}
