import type {
  AiPocketCadenceMode,
  AiPocketCadenceProfile,
  AiPocketCoverageFamily,
  AiPocketSearchRow,
} from './aiPocketSearch';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MIN_SUPPORT = 20;
const LOW_CADENCE_EVENT_LIMIT = 200;
const LOW_CADENCE_MAX_EVENT_SHARE = 1 / 3;

const countIndependentEvents = (rows: Array<{ timestamp?: number | null }>) => {
  const timestampEvents = new Set<number>();
  let rowsWithoutTimestamp = 0;
  for (const row of rows) {
    if (typeof row.timestamp === 'number' && Number.isFinite(row.timestamp)) {
      timestampEvents.add(row.timestamp);
    } else {
      rowsWithoutTimestamp += 1;
    }
  }
  return timestampEvents.size + rowsWithoutTimestamp;
};

const getPeriodDays = (rows: Array<{ timestamp?: number | null }>) => {
  let minTimestamp: number | null = null;
  let maxTimestamp: number | null = null;
  for (const row of rows) {
    const timestamp = row.timestamp;
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
      continue;
    }
    minTimestamp =
      minTimestamp == null ? timestamp : Math.min(minTimestamp, timestamp);
    maxTimestamp =
      maxTimestamp == null ? timestamp : Math.max(maxTimestamp, timestamp);
  }
  if (minTimestamp == null || maxTimestamp == null) {
    return null;
  }
  return Math.max((maxTimestamp - minTimestamp) / DAY_MS, 1);
};

const clampInt = (value: number, minimum: number, maximum: number) =>
  Math.max(minimum, Math.min(maximum, Math.ceil(value)));

export const resolveAiPocketCadenceProfile = ({
  trainRows,
  validationRows = [],
  testRows = [],
  mode = 'auto',
  validationSplit = 0,
  minSupport,
  minEvents,
  minValidationSupport,
  minValidationEvents,
  maxEventCountShare = 0.25,
  explicitMaxEventCountShare = false,
}: {
  trainRows: Array<{ timestamp?: number | null }>;
  validationRows?: Array<{ timestamp?: number | null }>;
  testRows?: Array<{ timestamp?: number | null }>;
  mode?: AiPocketCadenceMode;
  validationSplit?: number;
  minSupport?: number;
  minEvents?: number;
  minValidationSupport?: number;
  minValidationEvents?: number;
  maxEventCountShare?: number;
  explicitMaxEventCountShare?: boolean;
}): AiPocketCadenceProfile => {
  const trainEvents = countIndependentEvents(trainRows);
  const validationEvents = countIndependentEvents(validationRows);
  const testEvents = countIndependentEvents(testRows);
  const trainPeriodDays = getPeriodDays(trainRows);
  const trainEventsPerDay =
    trainPeriodDays == null ? null : trainEvents / trainPeriodDays;
  const sparseSample = trainEvents < LOW_CADENCE_EVENT_LIMIT;
  const lowCadence = trainEventsPerDay != null && trainEventsPerDay < 0.25;
  const adaptiveSample = mode === 'auto' && sparseSample;
  const adaptiveThresholds =
    adaptiveSample &&
    (minSupport == null ||
      minEvents == null ||
      (validationRows.length > 0 &&
        (minValidationSupport == null || minValidationEvents == null)) ||
      !explicitMaxEventCountShare);
  const resolvedMinSupport =
    minSupport ??
    (adaptiveSample
      ? clampInt(trainEvents * 0.1, 3, DEFAULT_MIN_SUPPORT)
      : DEFAULT_MIN_SUPPORT);
  const resolvedMinEvents =
    minEvents ??
    (minSupport != null || !adaptiveSample
      ? Math.max(5, Math.ceil(resolvedMinSupport * 0.5))
      : clampInt(resolvedMinSupport * 0.5, 3, 10));
  const hasValidation = validationRows.length > 0;
  const resolvedMinValidationSupport =
    minValidationSupport ??
    (hasValidation
      ? Math.max(3, Math.ceil(resolvedMinSupport * validationSplit * 0.5))
      : 0);
  const resolvedMinValidationEvents =
    minValidationEvents ??
    (hasValidation
      ? Math.max(
          adaptiveSample ? 3 : 2,
          Math.ceil(resolvedMinEvents * validationSplit * 0.5),
        )
      : 0);
  const resolvedMaxEventCountShare =
    adaptiveSample && !explicitMaxEventCountShare
      ? Math.max(maxEventCountShare, LOW_CADENCE_MAX_EVENT_SHARE)
      : maxEventCountShare;

  return {
    mode,
    lowCadence,
    sparseSample,
    adaptiveThresholds,
    trainRows: trainRows.length,
    trainEvents,
    trainPeriodDays,
    trainEventsPerDay,
    validationRows: validationRows.length,
    validationEvents,
    testRows: testRows.length,
    testEvents,
    minSupport: resolvedMinSupport,
    minEvents: resolvedMinEvents,
    minValidationSupport: resolvedMinValidationSupport,
    minValidationEvents: resolvedMinValidationEvents,
    maxEventCountShare: resolvedMaxEventCountShare,
  };
};

export const AI_POCKET_SEARCH_CLI_DECIMAL_DEFAULTS = {
  minProfitFactor: '1.2',
  minWinRate: '0',
  minTotalProfit: '0',
  validationSplit: '0',
  testSplit: '0.4',
} as const;

export const parseAiPocketTestSince = (value: unknown): number => {
  const text = typeof value === 'string' ? value.trim() : '';
  const numeric = typeof value === 'number' || /^\d+$/.test(text);
  const iso = text.match(
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/,
  );
  const validCalendar =
    iso != null &&
    Number(iso[2]) >= 1 &&
    Number(iso[2]) <= 12 &&
    Number(iso[3]) >= 1 &&
    Number(iso[3]) <=
      new Date(Date.UTC(Number(iso[1]), Number(iso[2]), 0)).getUTCDate() &&
    Number(iso[4]) < 24 &&
    Number(iso[5]) < 60 &&
    Number(iso[6] ?? 0) < 60;
  const timestamp = numeric
    ? Number(value)
    : validCalendar
      ? Date.parse(text)
      : NaN;
  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    timestamp > 8_640_000_000_000_000
  ) {
    throw new Error('--testSince requires a valid UTC timestamp or epoch ms');
  }
  return timestamp;
};

export type AiPocketLabelHorizonPurge = { crossing: number; unknown: number };

export const classifyAiPocketLabelHorizon = (
  decisionTimestamp: number,
  exitTimestamp: unknown,
  cutoff: number,
): keyof AiPocketLabelHorizonPurge | null => {
  if (decisionTimestamp >= cutoff) return null;
  if (typeof exitTimestamp !== 'number' || !Number.isFinite(exitTimestamp)) {
    return 'unknown';
  }
  if (exitTimestamp < decisionTimestamp) {
    throw new Error(
      '--testSince requires label exitTimestamp >= decision timestamp',
    );
  }
  return exitTimestamp >= cutoff ? 'crossing' : null;
};

export type PocketBoundaries = {
  testSince: number | null;
  validationSince: number | null;
};

// Resolve once on all selected timestamps, before evaluating features or filtering sides.
export function pocketBoundaries(
  timestamps: Iterable<number | null | undefined>,
  validationSplit: number,
  testSplit: number,
  testSince?: number | null,
): PocketBoundaries {
  if (testSince != null) {
    if (validationSplit !== 0)
      throw new Error('--testSince requires --validationSplit 0');
    return {
      testSince: parseAiPocketTestSince(testSince),
      validationSince: null,
    };
  }
  if (!testSplit && !validationSplit)
    return { testSince: null, validationSince: null };
  const unique = new Set<number>();
  for (const t of timestamps) {
    if (typeof t !== 'number' || !Number.isFinite(t))
      throw new Error('Holdout requires a finite timestamp on every row');
    unique.add(t);
  }
  const sorted = [...unique].sort((a, b) => a - b);
  if (testSplit > 0 && sorted.length < 2)
    throw new Error(
      'Holdout requires non-empty development and test partitions',
    );
  const count = (ratio: number) =>
    ratio > 0 ? Math.max(1, Math.floor(sorted.length * ratio)) : 0;
  const start =
    sorted.length - Math.min(count(testSplit), Math.max(0, sorted.length - 1));
  const validation = Math.min(count(validationSplit), Math.max(0, start - 1));
  return {
    testSince: sorted[start] ?? null,
    validationSince: validation ? sorted[start - validation] : null,
  };
}

export const splitAiPocketResearchRowsByTimestamp = <
  T extends { timestamp?: number | null; exitTimestamp?: number | null },
>(
  rows: T[],
  validationSplit: number,
  testSplit = 0,
  testSince?: number | null,
  frozen?: PocketBoundaries,
) => {
  const bounds =
    frozen ??
    pocketBoundaries(
      rows.map((r) => r.timestamp),
      validationSplit,
      testSplit,
      testSince,
    );
  const trainRows: T[] = [],
    validationRows: T[] = [],
    testRows: T[] = [];
  const labelHorizonPurge: AiPocketLabelHorizonPurge = {
    crossing: 0,
    unknown: 0,
  };
  for (const row of rows) {
    const t = row.timestamp;
    if (bounds.testSince != null || bounds.validationSince != null) {
      if (typeof t !== 'number' || !Number.isFinite(t))
        throw new Error('Holdout requires a finite timestamp on every row');
      if (bounds.testSince != null) {
        const purge = classifyAiPocketLabelHorizon(
          t,
          row.exitTimestamp,
          bounds.testSince,
        );
        if (purge) {
          labelHorizonPurge[purge]++;
          continue;
        }
        if (t >= bounds.testSince) {
          testRows.push(row);
          continue;
        }
      }
      if (bounds.validationSince != null && t >= bounds.validationSince) {
        validationRows.push(row);
        continue;
      }
    }
    trainRows.push(row);
  }
  if (bounds.testSince != null && (!trainRows.length || !testRows.length))
    throw new Error(
      'Holdout requires non-empty development and test partitions',
    );
  return {
    trainRows,
    validationRows,
    testRows,
    ...(bounds.testSince == null ? {} : { labelHorizonPurge }),
  };
};

export const splitAiPocketCoverageRowsByTimestamp = <
  T extends Pick<AiPocketSearchRow, 'timestamp' | 'featureCoverage'>,
>(
  rows: T[],
  family: AiPocketCoverageFamily,
  validationSplit: number,
  testSplit = 0,
) => {
  const covered = (row: T) => row.featureCoverage?.[family] === true;
  if (testSplit <= 0)
    return splitAiPocketResearchRowsByTimestamp(
      rows.filter(covered),
      validationSplit,
    );
  // A sparse provider can have zero development events. Never move the outer test to fill that gap.
  const global = splitAiPocketResearchRowsByTimestamp(
    rows,
    validationSplit,
    testSplit,
  );
  return {
    ...global,
    trainRows: global.trainRows.filter(covered),
    validationRows: global.validationRows.filter(covered),
    testRows: global.testRows.filter(covered),
  };
};

export const sealAiPocketTestPartition = <
  T extends { timestamp?: number | null },
>(
  split: {
    trainRows: T[];
    validationRows: T[];
    testRows: T[];
  },
  sealed: boolean,
) => {
  const finiteTimestamps = split.testRows
    .map((row) => row.timestamp)
    .filter((timestamp): timestamp is number => Number.isFinite(timestamp));
  return {
    discoveryRows: [
      ...split.trainRows,
      ...split.validationRows,
      ...(sealed ? [] : split.testRows),
    ],
    searchTestRows: sealed ? [] : split.testRows,
    evidence: {
      sealed,
      rows: split.testRows.length,
      events: countIndependentEvents(split.testRows),
      startTimestamp: finiteTimestamps.length
        ? Math.min(...finiteTimestamps)
        : null,
      endTimestamp: finiteTimestamps.length
        ? Math.max(...finiteTimestamps)
        : null,
    },
  };
};

export const readAiPocketSearchCliOption = ({
  argv,
  longName,
  shortName,
}: {
  argv: string[];
  longName: string;
  shortName?: string;
}): string | undefined => {
  const longPrefix = `--${longName}=`;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(longPrefix)) {
      return arg.slice(longPrefix.length);
    }
    if (
      arg === `--${longName}` ||
      (shortName != null && arg === `-${shortName}`)
    ) {
      return argv[index + 1];
    }
  }

  return undefined;
};
