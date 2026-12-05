import { readFile } from 'node:fs/promises';
import type { buildBybitCoverage } from './bybitCoverage';

type DeploymentBinding = {
  id: string;
  strategyRevision: string;
  deploymentCompositionId: string;
};

type CoverageReport = Pick<
  Awaited<ReturnType<typeof buildBybitCoverage>>,
  'version' | 'provider' | 'strategy' | 'window' | 'intervals' | 'warmupDays'
> & {
  symbols: Pick<
    Awaited<ReturnType<typeof buildBybitCoverage>>['symbols'][number],
    'symbol' | 'eligible'
  >[];
  deployment?: DeploymentBinding;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRange(value: unknown) {
  return (
    isRecord(value) &&
    typeof value.start === 'number' &&
    typeof value.end === 'number' &&
    Number.isSafeInteger(value.start) &&
    Number.isSafeInteger(value.end) &&
    value.start < value.end
  );
}

export async function readBybitCoverageReport(
  path: string,
): Promise<CoverageReport> {
  const report: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (
    !isRecord(report) ||
    report.version !== 1 ||
    report.provider !== 'bybit' ||
    typeof report.strategy !== 'string' ||
    !isRange(report.window) ||
    !Number.isSafeInteger(report.warmupDays) ||
    !Array.isArray(report.intervals) ||
    !report.intervals.every(Number.isSafeInteger) ||
    !Array.isArray(report.symbols) ||
    !report.symbols.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.symbol === 'string' &&
        Array.isArray(item.eligible) &&
        item.eligible.every(isRange),
    )
  ) {
    throw new Error('Invalid Bybit market coverage report');
  }
  return report as CoverageReport;
}

export function selectCoveredBybitTickers(
  report: CoverageReport,
  strategy: string | undefined,
  window: { start: number; end: number },
  intervals: readonly number[],
  requested?: string,
): string[] {
  const { start, end } = window;
  if (
    strategy !== report.strategy ||
    report.window.start > start ||
    report.window.end < end ||
    report.warmupDays < 0 ||
    intervals.some((interval) => !report.intervals.includes(interval))
  ) {
    throw new Error(
      'Bybit market coverage report does not match the strategy, window, intervals, or warmup',
    );
  }

  if (
    report.intervals.some(
      (interval) =>
        start % (interval * 60_000) !== 0 || end % (interval * 60_000) !== 0,
    )
  ) {
    throw new Error(
      'Bybit comparison window must align with every interval in the report',
    );
  }

  const covered = new Set(
    report.symbols
      .filter(({ eligible }) =>
        eligible.some((span) => span.start <= start && span.end >= end),
      )
      .map(({ symbol }) => symbol),
  );
  const selected = requested
    ? [
        ...new Set(
          requested
            .split(',')
            .map((symbol) => symbol.trim().toUpperCase())
            .filter(Boolean),
        ),
      ]
    : [...covered];
  if (!selected.length)
    throw new Error(
      'No Bybit contracts cover the whole run window. Choose a covered slice from the report.',
    );
  const invalid = selected.filter((symbol) => !covered.has(symbol));
  if (invalid.length)
    throw new Error(
      `Bybit contracts are incomplete for the requested window: ${invalid.join(', ')}`,
    );
  return selected;
}
