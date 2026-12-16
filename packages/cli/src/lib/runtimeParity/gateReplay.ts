import { randomUUID } from 'node:crypto';
import { releaseTestingSymbolCache, testing } from '@tradejs/node/backtest';
import {
  resolveRuntimeComposition,
  verifyProviderPackages,
} from '@tradejs/node/runtimeStrategies';
import type { RuntimeSignalEvaluationRecord as Evaluation } from '@tradejs/types';
import { makeEvidenceRuns } from '../replay/providerEvidence';
import { buildRuntimeModeStrategyConfig } from '../runtimeModeConfig';

const gateDecisions = (rows: readonly Evaluation[]) => {
  const decisions = new Map<string, string>();
  for (const row of rows) {
    if (row.status === 'skip') continue;
    const analysis = row.aiAnalysis;
    const key = [
      row.strategy,
      row.symbol,
      row.interval,
      row.timestamp,
      row.direction,
    ].join('/');
    if (
      row.status !== 'signal' ||
      !row.direction ||
      !analysis ||
      !Number.isFinite(analysis.quality) ||
      analysis.direction === undefined ||
      !Number.isFinite(row.timestamp)
    ) {
      throw new Error('Missing gate evidence at ' + key);
    }
    if (decisions.has(key))
      throw new Error('Ambiguous gate evidence at ' + key);
    decisions.set(
      key,
      JSON.stringify({
        profile: row.policyProfileId,
        direction: analysis.direction,
        quality: analysis.quality,
        gateDecision: analysis.gateDecision,
        qualityReason: analysis.qualityReason,
      }),
    );
  }
  return decisions;
};

export function compareGateDecisions(
  recorded: readonly Evaluation[],
  replayed: readonly Evaluation[],
) {
  const expected = gateDecisions(recorded);
  const actual = gateDecisions(replayed);
  const differences: string[] = [];
  for (const key of new Set([...expected.keys(), ...actual.keys()])) {
    if (expected.get(key) !== actual.get(key)) {
      differences.push(
        key +
          ' recorded=' +
          (expected.get(key) ?? 'missing') +
          ' recomputed=' +
          (actual.get(key) ?? 'missing'),
      );
    }
  }
  return { recorded: expected.size, recomputed: actual.size, differences };
}

// Compare signal-time decisions, including rejections. An order fill may occur
// later or never, so neither order timestamps nor the matching tolerance apply.
export async function verifyGateReplay(params: {
  projectRoot: string;
  userName: string;
  connectorName: string;
  window: { start: number; end: number };
  evaluations: Evaluation[];
}) {
  const { projectRoot, userName, connectorName, window, evaluations } = params;
  const { deployments } = await resolveRuntimeComposition({ projectRoot });
  const groups = new Map<string, Evaluation[]>();
  for (const row of evaluations) {
    const key = JSON.stringify([
      row.deploymentId,
      row.accountId,
      row.strategy,
      row.symbol,
    ]);
    const rows = groups.get(key) ?? [];
    rows.push(row);
    groups.set(key, rows);
  }

  let recorded = 0;
  let recomputed = 0;
  let excluded = 0;
  const differences: string[] = [];
  for (const rows of groups.values()) {
    const first = rows[0];
    const { strategy, symbol, deploymentId, accountId } = first;
    const deployment = deployments.find((d) => d.deploymentId === deploymentId);
    const target = deployment?.strategies.find(
      (s) => s.strategyName === strategy,
    );
    if (
      !deployment ||
      !target ||
      deployment.declaration.accountId !== accountId ||
      deployment.declaration.connectorName.toLowerCase() !==
        connectorName.toLowerCase() ||
      rows.some(
        (r) =>
          r.userName !== userName ||
          r.interval !== target.interval ||
          r.runtimeLineage?.strategyRevision !== target.strategyRevision ||
          r.runtimeLineage?.deploymentCompositionId !==
            deployment.deploymentCompositionId ||
          (r.strategyRevision != null &&
            r.strategyRevision !== target.strategyRevision) ||
          (r.universe != null && r.universe !== target.universe),
      )
    ) {
      throw new Error(
        'Incompatible gate replay configuration or lineage for ' +
          strategy +
          '/' +
          symbol,
      );
    }
    if (
      target.strategyConfig.AI_ENABLED !== true ||
      target.strategyConfig.AI_MODE !== 'gate'
    ) {
      excluded++;
      continue;
    }
    const strategyConfig = buildRuntimeModeStrategyConfig({
      strategyConfig: {
        ...target.strategyConfig,
        AI_REPLAY_ANALYSES: [],
        REPLAY_RECOMPUTE_GATE: true,
      },
      env: 'PARITY',
      interval: target.interval,
      makeOrders: true,
      recordRuntimeTrades: false,
    });
    let dataRun;
    if (target.dataInputs?.length) {
      await verifyProviderPackages(projectRoot, target.dataInputs);
      dataRun = (
        await makeEvidenceRuns(projectRoot, strategy, target.dataInputs, rows)
      ).get(symbol);
      if (!dataRun) throw new Error('Missing provider evidence for ' + symbol);
    }
    try {
      const result = await testing({
        userName,
        connectorName,
        symbol,
        deploymentId,
        accountId,
        universe: target.universe,
        interval: target.interval,
        assetClass: first.assetClass,
        policyProfileId: target.strategyConfig.POLICY_PROFILE_ID,
        dataRun,
        strategyName: strategy,
        strategyConfig,
        name: 'gate-replay-' + symbol,
        testId: randomUUID(),
        testSuiteId: randomUUID(),
        options: { start: window.start, end: window.end },
        executionCostsCacheOnly: true,
        collectReplaySignalEvaluations: true,
      });
      if (!result?.inlineReplaySignalEvaluations?.length) {
        throw new Error(
          'Missing replay evaluations for ' + strategy + '/' + symbol,
        );
      }
      const compared = compareGateDecisions(
        rows,
        result.inlineReplaySignalEvaluations,
      );
      recorded += compared.recorded;
      recomputed += compared.recomputed;
      differences.push(...compared.differences);
    } finally {
      releaseTestingSymbolCache({
        cwd: projectRoot,
        userName,
        connectorName,
        symbol,
      });
    }
  }
  const summary =
    'Independent AI gate replay: recorded=' +
    recorded +
    ', recomputed=' +
    recomputed +
    ', differences=' +
    differences.length +
    ', non-gate targets=' +
    excluded;
  if (differences.length)
    throw new Error([summary, ...differences.slice(0, 10)].join('\n'));
  if (!recorded) throw new Error('No comparable gate decisions. ' + summary);
  return summary;
}
