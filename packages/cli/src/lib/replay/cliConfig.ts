import args from 'args';
import { Interval } from '@tradejs/types';
import { normalizeCliArgv } from '../cliArgs';

const REPLAY_UNSUPPORTED_FLAGS = [
  ['--live', '`yarn replay` is already the replacement for legacy `--live`.'],
  ['--config', '`yarn replay` does not use backtest configs.'],
  ['-c', '`yarn replay` does not use backtest configs.'],
  ['--tests', '`yarn replay` does not split work into backtest test cases.'],
  ['-n', '`yarn replay` does not split work into backtest test cases.'],
  ['--skip', '`yarn replay` does not support skipping backtest test cases.'],
  ['-s', '`yarn replay` does not support skipping backtest test cases.'],
  ['--parallel', '`yarn replay` does not use backtest worker parallelism.'],
  ['-p', '`yarn replay` does not use backtest worker parallelism.'],
  ['--top', '`yarn replay` does not rank top backtest variants.'],
  ['-T', '`yarn replay` does not rank top backtest variants.'],
  ['--ml', '`yarn replay` does not write ML dataset rows.'],
  ['-m', '`yarn replay` does not write ML dataset rows.'],
  ['--ai', '`yarn replay` does not write AI dataset rows.'],
  ['-A', '`yarn replay` does not write AI dataset rows.'],
  [
    '--progressStep',
    '`yarn replay` does not use backtest worker progress steps.',
  ],
  ['-g', '`yarn replay` does not use backtest worker progress steps.'],
] as const;

const hasCliFlag = (argv: string[], names: readonly string[]) =>
  argv.some(
    (arg) =>
      names.includes(arg) || names.some((name) => arg.startsWith(`${name}=`)),
  );

const assertNoUnsupportedReplayFlags = (argv: string[]) => {
  for (const [flag, message] of REPLAY_UNSUPPORTED_FLAGS) {
    if (hasCliFlag(argv, [flag])) {
      throw new Error(message);
    }
  }
};

args.example(
  'yarn replay --days 7 --cacheOnly',
  'Replay active runtime strategies on historical data',
);

args.option(
  ['k', 'marketCoverage'],
  'Require a Bybit market coverage report for the entire run window',
);
args.option(['t', 'tickers'], 'Selected tickers');
args.option(['e', 'exclude'], 'Exclude tickers from replay');
args.option(['l', 'tickersLimit'], 'Tickers limit');
args.option(['f', 'timeframe'], 'Timeframe', 15);
args.option(['d', 'days'], 'Run replay only for the last N days');
args.option('startTime', 'Explicit replay start timestamp (ms or seconds)');
args.option('endTime', 'Explicit replay end timestamp (ms or seconds)');
args.option(
  'runtimeEvidence',
  'Immutable runtime evidence JSON used for offline runtime comparison',
);
args.option(
  'deployment',
  'Git-owned runtime deployment used when runtime evidence is omitted',
  'production',
);
args.option(['u', 'updateOnly'], 'Only update tickers history', false);
args.option(['C', 'cacheOnly'], 'Do not update tickers history', false);
args.option(
  'chart',
  'Save compact replay chart data for the strategies UI',
  false,
);
args.option(
  'allData',
  'Use the complete cached candle range for the selected provider, interval, and symbols',
  false,
);
args.option(
  'maxLossValue',
  'Override MAX_LOSS_VALUE for every selected runtime strategy without changing its declaration',
);
args.option(
  'portfolioSnapshot',
  'Directory containing the cached portfolio market snapshot',
);
args.option(
  'portfolioOutput',
  'Output JSON path for a portfolio strategy replay',
);
args.option(
  ['R', 'portfolioReport'],
  'Write aggregate portfolio metrics and SVG charts; skip runtime/exchange comparison',
  false,
);
args.option(
  ['M', 'portfolioCompareTo'],
  'Compare a full shared replay with a prior portfolio report JSON',
);
args.option(
  ['B', 'portfolioBatchSize'],
  'Maximum number of symbols held in memory by one portfolio replay batch',
  4,
);
args.option(
  ['X', 'portfolioOutputSuffix'],
  'Optional safe suffix for parallel portfolio report shards',
);
args.option(['L', 'showTickersList'], 'Just show only ticker list', false);
args.option(['U', 'user'], 'Use user config', 'root');
args.option(
  ['o', 'connector'],
  'Connector provider or name for replay (e.g. bybit, binance, coinbase, custom)',
  'bybit',
);

export const replayNormalizedArgv = normalizeCliArgv(process.argv, {
  '-C': '--cacheOnly',
  '-E': '--endTime',
  '-S': '--startTime',
  '-U': '--user',
});

assertNoUnsupportedReplayFlags(replayNormalizedArgv);

export const replayFlags = args.parse(replayNormalizedArgv);
export const replayInterval = String(replayFlags.timeframe ?? 15) as Interval;
export const replayUserName = String(replayFlags.user ?? 'root');
export const replayProjectRoot =
  String(process.env.PROJECT_CWD || process.cwd()).trim() || process.cwd();
export const replayRuntimeEvidencePath =
  typeof replayFlags.runtimeEvidence === 'string' &&
  replayFlags.runtimeEvidence.trim()
    ? replayFlags.runtimeEvidence.trim()
    : null;
export const replayDeploymentId = String(
  replayFlags.deployment ?? 'production',
).trim();
export const isReplayUpdateOnlyRun = Boolean(replayFlags.updateOnly);
