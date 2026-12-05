import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import {
  BACKTEST_LOWER_TIMEFRAME_EXECUTION_ENABLED,
  BACKTEST_PRELOAD_DAYS,
} from '@tradejs/core/constants';
import { readCandleCoverageRuns } from '@tradejs/infra/timescale/candles';
import { connectors, ConnectorNames } from '@tradejs/connectors';
import { getStrategyDefaults } from '@tradejs/node/registry';
import type { Interval } from '@tradejs/types';
import { bybitArchiveDir } from '../lib/marketData/bybitSnapshotArchive';
import { buildBybitCoverage } from '../lib/marketData/bybitCoverage';
import {
  loadDeploymentReplayStrategies,
  resolveBacktestExecutionPreloadInterval,
} from '../lib/runEnvironment';

function utcTimestamp(value: string | undefined) {
  if (value && /^\d{13}$/.test(value)) return Number(value);
  if (
    !value ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z)?$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(Date.parse(value)).toISOString().slice(0, 10) !==
      value.slice(0, 10)
  ) {
    throw new Error(
      'Provide --start and --end as UTC dates, ISO UTC timestamps, or epoch milliseconds',
    );
  }
  return Date.parse(value);
}

function candleIntervals(values: readonly (string | undefined)[]) {
  const intervals = [
    ...new Set(values.map((value) => (value === 'D' ? 1440 : Number(value)))),
  ].sort((a, b) => a - b);
  if (
    !intervals.length ||
    intervals.some(
      (value) =>
        ![1, 3, 5, 15, 30, 60, 120, 240, 360, 720, 1440].includes(value),
    )
  ) {
    throw new Error(
      'Provide supported Bybit candle intervals in minutes or D with --intervals',
    );
  }
  return intervals;
}

export async function main() {
  const { values } = parseArgs({
    options: {
      strategy: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      intervals: { type: 'string' },
      warmupDays: { type: 'string' },
      tickers: { type: 'string' },
      deployment: { type: 'string' },
      user: { type: 'string', default: 'root' },
      out: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'tradejs bybit:market-coverage --strategy NAME --start UTC --end UTC [--intervals 5,15,60] [--warmupDays N] [--deployment ID] [--tickers A,B] [--out FILE]',
    );
    return;
  }
  const strategy = values.strategy?.trim();
  if (!strategy) throw new Error('--strategy is required');
  const start = utcTimestamp(values.start);
  const end = utcTimestamp(values.end);
  if (start >= end || end > Date.now())
    throw new Error('Expected a historical half-open window [start, end)');
  const warmupDays = Number(values.warmupDays ?? BACKTEST_PRELOAD_DAYS);
  if (!Number.isSafeInteger(warmupDays) || warmupDays < 0)
    throw new Error('--warmupDays must be a nonnegative integer');
  const projectRoot = process.env.PROJECT_CWD || process.cwd();
  const defaults = await getStrategyDefaults(strategy, projectRoot);
  if (!defaults) throw new Error(`Unknown strategy: ${strategy}`);

  let deploymentInterval: string | undefined;
  let binding;
  let selection = values.tickers
    ?.split(',')
    .map((ticker) => ticker.trim().toUpperCase())
    .filter(Boolean);
  if (values.deployment) {
    const { deployment, strategies } = await loadDeploymentReplayStrategies({
      userName: values.user,
      projectRoot,
      deploymentId: values.deployment,
    });
    const target = strategies.find(
      ({ strategyName }) => strategyName === strategy,
    );
    if (
      !target ||
      deployment.provider !== 'bybit' ||
      target.strategyConfig.UNIVERSE !== 'crypto'
    )
      throw new Error(
        `No active Bybit crypto strategy ${strategy} in deployment ${values.deployment}`,
      );
    deploymentInterval = target.strategyConfig.INTERVAL;
    for (const limit of [deployment.tickers, target.selection?.tickers]) {
      if (limit)
        selection = selection
          ? selection.filter((ticker) => limit.includes(ticker))
          : [...limit];
    }
    binding = {
      id: deployment.id,
      accountId: deployment.accountId,
      strategyRevision: target.strategyRevision,
      deploymentCompositionId: target.deploymentCompositionId,
    };
  }
  const requested = candleIntervals([
    ...(values.intervals
      ? values.intervals.split(',').map((value) => value.trim())
      : [defaults.INTERVAL ?? deploymentInterval ?? '15']),
    ...(deploymentInterval ? [deploymentInterval] : []),
  ]);
  const intervals = candleIntervals(
    requested.flatMap((interval) => {
      const execution =
        BACKTEST_LOWER_TIMEFRAME_EXECUTION_ENABLED &&
        resolveBacktestExecutionPreloadInterval(String(interval) as Interval);
      return execution ? [String(interval), execution] : [String(interval)];
    }),
  );

  const connector = await connectors[ConnectorNames.ByBit]({
    userName: values.user,
    universe: 'crypto',
  });
  const result = await buildBybitCoverage({
    dir: bybitArchiveDir(projectRoot),
    window: { start, end },
    strategy,
    intervals,
    warmupDays,
    selection,
    readCandles: readCandleCoverageRuns,
    readFunding: async (symbol, startTime, endTime) => {
      if (!connector.getFundingRateHistory)
        throw new Error('Bybit funding history unavailable');
      return connector.getFundingRateHistory({
        symbol,
        startTime,
        endTime: Math.min(Date.now(), endTime),
      });
    },
    checkReferences: true,
  });
  const report = { ...result, ...(binding ? { deployment: binding } : {}) };
  if (values.out) {
    await writeFile(values.out, JSON.stringify(report) + '\n', { flag: 'wx' });
    console.log(
      JSON.stringify({
        path: values.out,
        coverage: report.coverage,
        commonTickers: report.commonTickers.length,
        fullWindowTickers: report.fullWindowTickers.length,
      }),
    );
  } else console.log(JSON.stringify(report));
}
