#!/usr/bin/env node

import 'dotenv/config';
import { closeRedisConnection } from '@tradejs/infra/redis';
import { closeTimescalePool } from '@tradejs/infra/timescale/client';

type ScriptModule = {
  main?: () => Promise<unknown> | unknown;
};

type ScriptLoader = () => Promise<unknown>;

const scriptLoaders: Record<string, ScriptLoader> = {
  'research-visuals': () => import('./scripts/researchVisuals'),
  'agent-run': () => import('./scripts/agentRun'),
  'ticker-profiles': () => import('./scripts/tickerProfiles'),
  'data:replay': () => import('./scripts/dataReplay'),
  'news:sync': () => import('./scripts/newsSync'),
  'news:world:sync': () => import('./scripts/newsWorldSync'),
  'news:import': () => import('./scripts/newsImport'),
  ...Object.fromEntries(
    (['sync', 'backfill', 'coverage'] as const).map((command) => [
      'data:' + command,
      async () => ({
        main: async () =>
          (await import('./scripts/dataProviders')).runDataCommand(command),
      }),
    ]),
  ),
  'ai-export': () => import('./scripts/aiExport'),
  'ai-pocket-search': () => import('./scripts/aiPocketSearch'),
  'ai-train': () => import('./scripts/aiTrain'),
  jev: () => import('./scripts/jev'),
  'bybit:market-snapshot': () => import('./scripts/bybitMarketSnapshot'),
  'bybit:market-coverage': () => import('./scripts/bybitMarketCoverage'),
  backtest: () => import('./scripts/backtest'),
  'portfolio-backtest': () => import('./scripts/replay'),
  'binance:breadth-universes:update': () =>
    import('./scripts/binanceBreadthUniversesUpdate'),
  'binance:market-ingest': () => import('./scripts/binanceMarketIngest'),
  bot: () => import('./scripts/bot'),
  'candles:migrate-provider': () => import('./scripts/candlesMigrateProvider'),
  'clean-dir': () => import('./scripts/cleanDir'),
  'clean-redis': () => import('./scripts/cleanRedis'),
  'clean-tests': () => import('./scripts/cleanTests'),
  'coverage:backfill': () => import('./scripts/coverageBackfill'),
  continuity: () => import('./scripts/continuity'),
  'derivatives:ingest': () => import('./scripts/derivativesIngest'),
  'derivatives:ingest:coinalyze:all': () =>
    import('./scripts/derivativesIngestCoinalyzeAll'),
  'derivatives:sync:coinalyze': () =>
    import('./scripts/derivativesSyncCoinalyze'),
  doctor: () => import('./scripts/doctor'),
  'execution-calibration': () => import('./scripts/executionCalibration'),
  'infra-down': () => import('./scripts/infraDown'),
  'infra-init': () => import('./scripts/infraInit'),
  'infra-up': () => import('./scripts/infraUp'),
  'maintenance:cleanup-market-context': () =>
    import('./scripts/cleanupMarketContext'),
  migration: () => import('./scripts/migration'),
  'market-ws': () => import('./scripts/marketWs'),
  'mcp-worker': () => import('./scripts/mcpWorker'),
  'hyperliquid:whale-backfill': () =>
    import('./scripts/hyperliquidWhaleBackfill'),
  'hyperliquid:whale-ingest': () => import('./scripts/hyperliquidWhaleIngest'),
  'hyperliquid:whales:update': () =>
    import('./scripts/hyperliquidWhalesUpdate'),
  'ml-export': () => import('./scripts/mlExport'),
  'ml-inspect': () => import('./scripts/mlInspect'),
  'ml-train:latest': () => import('./scripts/mlTrainLatestSelect'),
  'research:auto': () => import('./scripts/researchAuto'),
  'research:core': () => import('./scripts/coreResearch'),
  'research:signal': () => import('./scripts/signalResearch'),
  'research:market': () => import('./scripts/marketResearch'),
  'research:strategy': () => import('./scripts/strategyResearch'),
  results: () => import('./scripts/results'),
  'replay-runtime-evidence': () => import('./scripts/replayRuntimeEvidence'),
  'runtime-feedback-replay': () => import('./scripts/runtimeFeedbackReplay'),
  'runtime-feedback-notify': () => import('./scripts/runtimeFeedbackNotify'),
  'runtime-feedback-process': () => import('./scripts/runtimeFeedbackProcess'),
  'runtime-feedback-sync': () => import('./scripts/runtimeFeedbackSync'),
  'entry-latency': () => import('./scripts/entryLatency'),
  'runtime-evidence': () => import('./scripts/runtimeEvidence'),
  'runtime-evidence-sync': () => import('./scripts/runtimeEvidenceSync'),
  'runtime-scorecard': () => import('./scripts/runtimeScorecard'),
  'runtime-control': () => import('./scripts/runtimeControl'),
  'strategy-release': () => import('./scripts/strategyRelease'),
  'server-health': () => import('./scripts/serverHealth'),
  'runtime-parity': () => import('./scripts/runtimeParity'),
  signals: () => import('./scripts/signals'),
  'signals-daemon': () => import('./scripts/signalsDaemon'),
  replay: () => import('./scripts/replay'),
  'signals-summary': () => import('./scripts/signalsSummary'),
  'spread:ingest': () => import('./scripts/derivativesIngest'),
  'test-ml': () => import('./scripts/test-ml'),
  'test-script': () => import('./scripts/test'),
  'user-add': () => import('./scripts/user-add'),
};

const printUsage = () => {
  const commands = Object.keys(scriptLoaders).sort();
  console.log(
    `Usage: tradejs <command> [args]\\n\\nCommands:\\n${commands.join('\\n')}`,
  );
};

const runLoadedModule = async (loaded: unknown) => {
  const record = loaded as ScriptModule | null | undefined;
  if (typeof record?.main === 'function') {
    await record.main();
  }
};

const cleanupCliResources = async () => {
  await Promise.allSettled([closeRedisConnection(), closeTimescalePool()]);
};

const main = async () => {
  const [, scriptPath, command = '', ...args] = process.argv;
  const loader = scriptLoaders[command];
  if (!loader) {
    printUsage();
    process.exit(command ? 1 : 0);
  }

  if (command.startsWith('data:')) {
    // Only the standalone collector process gets this restricted environment.
    for (const key of Object.keys(process.env)) {
      if (
        !/^(?:PATH|HOME|PWD|TMPDIR|LANG|TZ|NODE_ENV|PROJECT_CWD|PGOPTIONS|PG_(?:HOST|USER|PASSWORD|PORT|DATABASE|DB|POOL_MAX|CONNECTION_TIMEOUT_MS))$/.test(
          key,
        ) &&
        !(
          (command === 'data:sync' || command === 'data:backfill') &&
          key.startsWith('TRADEJS_DATA_')
        )
      )
        delete process.env[key];
    }
  }
  const nextArgs = [...args];
  if (command === 'spread:ingest') {
    nextArgs.push('--provider', 'binance_coinbase_spread');
  }
  if (command === 'portfolio-backtest') {
    nextArgs.unshift(
      '--deployment',
      'production',
      '--cacheOnly',
      '--allData',
      '--maxLossValue',
      '10',
      '--portfolioReport',
    );
  }

  process.argv = [process.argv[0], scriptPath, ...nextArgs];
  try {
    const loaded = await loader();
    await runLoadedModule(loaded);
  } finally {
    await cleanupCliResources();
  }
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { cleanupCliResources, main, printUsage, runLoadedModule };
