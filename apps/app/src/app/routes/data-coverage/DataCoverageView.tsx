'use client';

import { useEffect, useState, type KeyboardEvent } from 'react';
import {
  Box,
  Button,
  Flex,
  Grid,
  Heading,
  Skeleton,
  Stack,
  Text,
  chakra,
} from '@chakra-ui/react';
import { FiChevronLeft, FiChevronRight } from 'react-icons/fi';
import type {
  DataCoverageDataset,
  DataCoverageSeriesDay,
} from '@tradejs/types';
import { PageAction, PageHeader, PageLayout } from '#shared/PageLayout';
import type { SavedCoverage } from '#app/lib/dataCoverageOverview';

const coverageSkeleton = {
  '--start-color': 'colors.gray.600',
  '--end-color': 'colors.gray.500',
  borderWidth: '1px',
  borderColor: 'gray.500',
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
};

const DAY_MS = 86_400_000;
const shortMonth = new Intl.DateTimeFormat('en-GB', {
  month: 'short',
  timeZone: 'UTC',
});
const fullMonth = new Intl.DateTimeFormat('en-GB', {
  month: 'long',
  year: 'numeric',
  timeZone: 'UTC',
});
const date = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const fullDate = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeZone: 'UTC',
});
const calculatedDate = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
const number = new Intl.NumberFormat('en-GB');

const colors = {
  complete: 'teal.500',
  partial: 'teal.800',
  gaps: 'orange.400',
  missing: 'red.500',
  outside: 'gray.700',
};

const legend = [
  [colors.complete, 'Complete'],
  [colors.partial, 'Some series outside range'],
  [colors.gaps, 'Gaps'],
  [colors.missing, 'All expected samples missing'],
  [colors.outside, 'Outside range'],
];

type CoverageResult = SavedCoverage | { error: true };

type ScanProgress = {
  scannedDays: number;
  totalDays: number;
  previous?: SavedCoverage | null;
};
const emptyCoverage: SavedCoverage[] = [];

async function loadCoverageOverview(
  dataset: string,
  year: number,
  signal: AbortSignal,
  onProgress: (progress: ScanProgress) => void,
): Promise<SavedCoverage> {
  const params = new URLSearchParams({
    dataset,
    year: String(year),
    progress: '1',
    overview: '1',
  });
  const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(135_000)]);
  for (;;) {
    const response = await fetch(`/api/data-coverage?${params}`, {
      signal: requestSignal,
    });
    if (response.status === 202) {
      onProgress(await response.json());
      await new Promise((resolve) => setTimeout(resolve, 1200));
      requestSignal.throwIfAborted();
      continue;
    }
    if (!response.ok) throw new Error('Could not load data coverage.');
    return response.json();
  }
}

function DayDetails({
  dataset,
  year,
  day,
  calculatedAt,
  onClose,
}: {
  dataset: DataCoverageDataset;
  year: number;
  day: number;
  calculatedAt: number;
  onClose: () => void;
}) {
  const [details, setDetails] = useState<DataCoverageSeriesDay[] | 'error'>();
  const [showAll, setShowAll] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      dataset: dataset.id,
      year: String(year),
      day: String(day),
    });
    void fetch(`/api/data-coverage?${params}`, { signal: controller.signal })
      .then((response): Promise<DataCoverageSeriesDay[]> => {
        if (!response.ok) throw new Error('Could not load series.');
        return response.json();
      })
      .then((result) => {
        if (!controller.signal.aborted) setDetails(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setDetails('error');
      });
    return () => controller.abort();
  }, [dataset.id, day, year, calculatedAt]);

  const gaps = Array.isArray(details)
    ? details.filter(({ missing }) => missing > 0)
    : [];
  const visible =
    Array.isArray(details) && (showAll || gaps.length === 0) ? details : gaps;
  return (
    <Stack
      gap={2}
      borderTopWidth="1px"
      borderColor="border.emphasized"
      px={3}
      py={3}
    >
      <Flex align="center" justify="space-between" gap={2}>
        <Text fontWeight="semibold">{fullDate.format(day)} UTC</Text>
        <Button size="xs" variant="ghost" onClick={onClose}>
          Close details
        </Button>
      </Flex>
      <Stack h="290px" overflowY="auto" gap={2}>
        {details === undefined && (
          <Stack role="status" aria-label="Loading series" gap={2}>
            <Skeleton
              h="20px"
              w="170px"
              variant="shine"
              css={coverageSkeleton}
            />
            <Grid
              templateColumns="repeat(auto-fit, minmax(min(230px, 100%), 1fr))"
              gap={2}
            >
              {[0, 1, 2].map((item) => (
                <Skeleton
                  key={item}
                  h="48px"
                  variant="shine"
                  css={coverageSkeleton}
                />
              ))}
            </Grid>
          </Stack>
        )}
        {details === 'error' && (
          <Text role="alert" color="red.300">
            Could not load series.
          </Text>
        )}
        {Array.isArray(details) && (
          <>
            <Text color="fg.muted" fontSize="sm">
              {number.format(details.length)} series ·{' '}
              {number.format(gaps.length)} with gaps
            </Text>
            {gaps.length > 0 && gaps.length < details.length && (
              <Button
                size="xs"
                alignSelf="start"
                variant="outline"
                onClick={() => setShowAll(!showAll)}
              >
                {showAll ? 'Show gaps only' : 'Show all series'}
              </Button>
            )}
            <Grid
              as="ul"
              m={0}
              listStyleType="none"
              templateColumns="repeat(auto-fit, minmax(min(230px, 100%), 1fr))"
              gap={2}
            >
              {visible.map(({ key, loaded, missing }) => (
                <Box
                  as="li"
                  key={key}
                  bg="bg.panel"
                  borderRadius="sm"
                  px={2}
                  py={1}
                  fontSize="sm"
                >
                  <Text fontWeight="medium" overflowWrap="anywhere">
                    {key}
                  </Text>
                  <Text color={missing ? 'orange.300' : 'gray.400'}>
                    {number.format(loaded)} loaded · {number.format(missing)}{' '}
                    missing
                  </Text>
                </Box>
              ))}
            </Grid>
          </>
        )}
      </Stack>
    </Stack>
  );
}

type CoverageBlock = { from: number; to: number; label: string };

function CoverageRow({
  dataset,
  year,
  blocks,
  monthView,
  result,
  progress,
  updateFailed,
  selection,
  onSelect,
}: {
  dataset: DataCoverageDataset;
  year: number;
  blocks: CoverageBlock[];
  monthView: boolean;
  result?: CoverageResult;
  progress?: ScanProgress;
  updateFailed?: boolean;
  selection?: number;
  onSelect: (day: number) => void;
}) {
  const [focusedBlock, setFocusedBlock] = useState(0);
  const coverage = result && 'coverage' in result ? result.coverage : undefined;
  const byDay = new Map(coverage?.days.map((day) => [day.day, day]));
  const missing =
    coverage?.days.reduce((sum, day) => sum + day.missing, 0) ?? 0;
  const detailId = `coverage-day-${dataset.id}`;

  const moveFocus = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const target = {
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: blocks.length - 1,
    }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    const next = Math.max(0, Math.min(blocks.length - 1, target));
    event.currentTarget.parentElement
      ?.querySelectorAll('button')
      [next]?.focus();
  };

  return (
    <Box
      borderTopWidth="1px"
      borderColor="border.emphasized"
      aria-busy={!result}
    >
      <Grid
        templateColumns={{ base: '1fr', md: '235px minmax(0, 1fr)' }}
        alignItems="center"
        columnGap={4}
        rowGap={1}
        px={3}
        py={2}
      >
        <Grid minW={0} templateRows="20px repeat(3, 16px)">
          <Text
            fontWeight="medium"
            fontSize="sm"
            truncate
            title={dataset.label}
          >
            {dataset.label} · {dataset.interval}
          </Text>
          {result ? (
            <Text
              color={missing ? 'orange.300' : 'gray.400'}
              fontSize="xs"
              truncate
            >
              {'error' in result
                ? 'Could not load coverage'
                : `${number.format(result.coverage.series)} series · ${number.format(missing)} missing${monthView ? ' this year' : ''}`}
            </Text>
          ) : (
            <Skeleton
              alignSelf="center"
              h="8px"
              w="110px"
              maxW="100%"
              variant="shine"
              css={coverageSkeleton}
            />
          )}
          <Text
            color={updateFailed ? 'orange.300' : 'gray.400'}
            fontSize="xs"
            truncate
          >
            {updateFailed
              ? 'Update failed. Showing last result.'
              : (progress &&
                  (progress.scannedDays > 0
                    ? `${progress.scannedDays} of ${progress.totalDays} days scanned`
                    : result
                      ? 'Waiting to refresh'
                      : 'Waiting to scan')) ||
                (result &&
                  'calculatedAt' in result &&
                  `Calculated ${calculatedDate.format(result.calculatedAt)} UTC`)}
          </Text>
          <Box alignSelf="center">
            {coverage?.first != null && coverage.last != null ? (
              <Text color="fg.muted" fontSize="xs" truncate>
                {date.format(coverage.first)}
                {date.format(coverage.first) !== date.format(coverage.last) &&
                  ` – ${date.format(coverage.last)}`}
              </Text>
            ) : (
              !result && (
                <Skeleton
                  h="8px"
                  w="72px"
                  maxW="100%"
                  variant="shine"
                  css={coverageSkeleton}
                />
              )
            )}
          </Box>
        </Grid>
        <Grid
          templateColumns={`repeat(${blocks.length}, minmax(0, 1fr))`}
          gap={{ base: '2px', md: '3px' }}
          aria-label={`${dataset.provider} ${dataset.label} ${dataset.interval}`}
        >
          {blocks.map(({ from, to, label }, index) => {
            if (!result)
              return (
                <Skeleton
                  key={from}
                  h="24px"
                  borderRadius="sm"
                  variant="shine"
                  css={coverageSkeleton}
                />
              );
            let loaded = 0;
            let missingInBlock = 0;
            let activeSeriesDays = 0;
            for (let day = from; day < to; day += DAY_MS) {
              const counts = byDay.get(day);
              loaded += counts?.loaded ?? 0;
              missingInBlock += counts?.missing ?? 0;
              activeSeriesDays += counts?.series ?? 0;
            }
            const title = `${dataset.provider} ${dataset.label} ${dataset.interval}, ${label} UTC · ${activeSeriesDays ? `${number.format(loaded)} loaded · ${number.format(missingInBlock)} missing` : 'Outside loaded range'}`;
            const color = !activeSeriesDays
              ? colors.outside
              : missingInBlock
                ? loaded
                  ? colors.gaps
                  : colors.missing
                : activeSeriesDays <
                    (coverage?.series ?? 0) * ((to - from) / DAY_MS)
                  ? colors.partial
                  : colors.complete;
            return coverage ? (
              <chakra.button
                type="button"
                key={from}
                h="24px"
                minW={0}
                borderRadius="sm"
                bg={color}
                title={title}
                aria-label={title}
                aria-expanded={monthView ? selection === from : undefined}
                aria-controls={selection === from ? detailId : undefined}
                tabIndex={focusedBlock === index ? 0 : -1}
                onFocus={() => setFocusedBlock(index)}
                onKeyDown={(event) => moveFocus(event, index)}
                onClick={() => onSelect(from)}
                outline={selection === from ? '2px solid white' : undefined}
                _hover={{ opacity: 0.75 }}
                _focusVisible={{
                  outline: '2px solid white',
                  outlineOffset: '1px',
                }}
              />
            ) : (
              <Box key={from} h="24px" borderRadius="sm" bg={color} />
            );
          })}
        </Grid>
      </Grid>
      {selection !== undefined && result && 'calculatedAt' in result && (
        <Box id={detailId}>
          <DayDetails
            key={selection}
            dataset={dataset}
            year={year}
            day={selection}
            calculatedAt={result.calculatedAt}
            onClose={() => onSelect(selection)}
          />
        </Box>
      )}
    </Box>
  );
}

function CoverageOverview({
  datasets,
  year,
  to,
  onLatestEnd,
  initialCoverage,
}: {
  datasets: DataCoverageDataset[];
  year: number;
  to: number;
  onLatestEnd: (end: number) => void;
  initialCoverage: SavedCoverage[];
}) {
  const [results, setResults] = useState<Record<string, CoverageResult>>(() =>
    Object.fromEntries(initialCoverage.map((row) => [row.dataset, row])),
  );
  const [scans, setScans] = useState<
    Record<string, ScanProgress | 'failed' | 'ready'>
  >(() =>
    Object.fromEntries(initialCoverage.map((row) => [row.dataset, 'ready'])),
  );
  const [month, setMonth] = useState<number>();
  const [selection, setSelection] = useState<{ id: string; day: number }>();
  const months = Array.from({ length: 12 }, (_, index) => ({
    from: Date.UTC(year, index, 1),
    to: Math.min(Date.UTC(year, index + 1, 1), to),
    label: fullMonth.format(Date.UTC(year, index, 1)),
  })).filter((block) => block.from < block.to);
  const monthBlock = months.find((block) => block.from === month);
  const blocks = monthBlock
    ? Array.from(
        { length: (monthBlock.to - monthBlock.from) / DAY_MS },
        (_, index) => {
          const from = monthBlock.from + index * DAY_MS;
          return { from, to: from + DAY_MS, label: fullDate.format(from) };
        },
      )
    : months;
  const visible = datasets.filter(({ id }) => {
    const result = results[id];
    return !result || 'error' in result || result.coverage.series > 0;
  });
  const providers = Map.groupBy(visible, ({ provider }) => provider);

  useEffect(() => {
    const controller = new AbortController();
    const savedIds = new Set(initialCoverage.map((row) => row.dataset));
    setScans(
      Object.fromEntries(
        datasets.map(({ id }) => [
          id,
          !savedIds.has(id) ? { scannedDays: 0, totalDays: 0 } : 'ready',
        ]),
      ),
    );

    let hasGaps = false;
    const loadRows = async (rows: DataCoverageDataset[]) => {
      for (const dataset of rows) {
        if (controller.signal.aborted) return;
        const { id } = dataset;
        try {
          const overview = await loadCoverageOverview(
            id,
            year,
            controller.signal,
            (progress) => {
              if (controller.signal.aborted) return;
              setScans((current) => ({ ...current, [id]: progress }));
              if (progress.previous) {
                const previous = progress.previous;
                setResults((current) => ({ ...current, [id]: previous }));
              }
            },
          );
          if (controller.signal.aborted) return;
          hasGaps ||= overview.coverage.days.some((day) => day.missing > 0);
          setResults((current) => ({ ...current, [id]: overview }));
          setScans((current) => ({ ...current, [id]: 'ready' }));
        } catch {
          if (controller.signal.aborted) return;
          setScans((current) => ({ ...current, [id]: 'failed' }));
          setResults((current) =>
            current[id] ? current : { ...current, [id]: { error: true } },
          );
        }
      }
    };
    const groups: DataCoverageDataset[][] = [];
    for (const rows of Map.groupBy(
      datasets,
      ({ provider }) => provider,
    ).values()) {
      const heavy = rows.filter(
        ({ id }) => id.includes('-candles-') || id.startsWith('coinalyze-'),
      );
      groups.push(
        heavy.sort((left, right) => right.stepMs - left.stepMs),
        rows.filter((row) => !heavy.includes(row)),
      );
    }

    let loading = false;
    const update = async () => {
      if (loading || document.hidden) return;
      loading = true;
      hasGaps = false;
      onLatestEnd((Math.floor(Date.now() / DAY_MS) + 1) * DAY_MS);
      try {
        await Promise.all(groups.map(loadRows));
        if (hasGaps && !controller.signal.aborted && !document.hidden) {
          await fetch('/api/data-coverage', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ year }),
            signal: controller.signal,
          });
        }
      } catch {
        // Keep the available coverage visible and retry on the next check.
      } finally {
        loading = false;
      }
    };
    void update();
    const timer = setInterval(update, 60_000);
    document.addEventListener('visibilitychange', update);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [datasets, initialCoverage, onLatestEnd, year]);

  const ready = Object.values(scans).filter(
    (state) => state === 'ready',
  ).length;
  const failed = Object.values(scans).filter(
    (state) => state === 'failed',
  ).length;
  const lastCalculated = Math.max(
    0,
    ...Object.values(results).map((row) =>
      'calculatedAt' in row ? row.calculatedAt : 0,
    ),
  );

  return (
    <Stack gap={3}>
      <Text role="status" color="fg.muted" fontSize="sm" minH="5">
        {lastCalculated > 0 && (
          <>
            Last calculated{' '}
            <time dateTime={new Date(lastCalculated).toISOString()}>
              {calculatedDate.format(lastCalculated)} UTC
            </time>
          </>
        )}
        {ready + failed < datasets.length && (
          <>
            {lastCalculated > 0 && ' · '}Updating coverage · {ready} of{' '}
            {datasets.length} datasets ready
          </>
        )}
      </Text>

      {monthBlock && (
        <Flex align="center" gap={3}>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setSelection(undefined);
              setMonth(undefined);
            }}
          >
            Back to year
          </Button>
          <Heading as="h2" size="sm">
            {monthBlock.label}
          </Heading>
        </Flex>
      )}
      {providers.size === 0 && (
        <Text color="fg.muted">No market data stored for {year}.</Text>
      )}
      {[...providers].map(([provider, rows]) => (
        <Box
          as="section"
          key={provider}
          borderWidth="1px"
          borderColor="border.emphasized"
          borderRadius="lg"
          bg="bg.muted"
        >
          <Grid
            templateColumns={{ base: '1fr', md: '235px minmax(0, 1fr)' }}
            alignItems="center"
            columnGap={4}
            px={3}
            py={2}
          >
            <Heading as="h2" size="sm">
              {provider}
            </Heading>
            <Grid
              templateColumns={`repeat(${blocks.length}, minmax(0, 1fr))`}
              gap={{ base: '2px', md: '3px' }}
              color="fg.muted"
              fontSize="xs"
            >
              {blocks.map(({ from }, index) => (
                <Text key={from} textAlign="center" truncate>
                  {monthBlock
                    ? index % 7 === 0
                      ? new Date(from).getUTCDate()
                      : ''
                    : shortMonth.format(from)}
                </Text>
              ))}
            </Grid>
          </Grid>
          {rows.map((dataset) => {
            const scan = scans[dataset.id];
            const result = results[dataset.id];
            return (
              <CoverageRow
                key={`${dataset.id}:${month ?? 'year'}`}
                dataset={dataset}
                year={year}
                blocks={blocks}
                monthView={Boolean(monthBlock)}
                result={result}
                progress={typeof scan === 'object' ? scan : undefined}
                updateFailed={
                  scan === 'failed' && Boolean(result && 'coverage' in result)
                }
                selection={
                  selection?.id === dataset.id ? selection.day : undefined
                }
                onSelect={(day) => {
                  if (!monthBlock) {
                    setMonth(day);
                    return;
                  }
                  setSelection((current) =>
                    current?.id === dataset.id && current.day === day
                      ? undefined
                      : { id: dataset.id, day },
                  );
                }}
              />
            );
          })}
        </Box>
      ))}
    </Stack>
  );
}

export function DataCoverageView({
  datasets,
  latest,
  initialCoverage,
}: {
  datasets: DataCoverageDataset[];
  latest: number;
  initialCoverage: SavedCoverage[];
}) {
  const [latestEnd, setLatestEnd] = useState(latest);
  const latestYear = new Date(latestEnd - DAY_MS).getUTCFullYear();
  const [selectedYear, setYear] = useState<number>();
  const year = selectedYear ?? latestYear;
  const to = Math.min(Date.UTC(year + 1, 0, 1), latestEnd);

  return (
    <PageLayout>
      <Stack gap={4}>
        <PageHeader
          title="Data coverage"
          actions={
            <>
              <PageAction
                aria-label="Previous year"
                disabled={year <= 1970}
                onClick={() => setYear(year - 1)}
              >
                <FiChevronLeft />
              </PageAction>
              <Text
                minW="52px"
                textAlign="center"
                fontSize="sm"
                aria-live="polite"
              >
                {year}
              </Text>
              <PageAction
                aria-label="Next year"
                disabled={year === latestYear}
                onClick={() =>
                  setYear(year + 1 === latestYear ? undefined : year + 1)
                }
              >
                <FiChevronRight />
              </PageAction>
            </>
          }
        />
        <Stack gap={3}>
          <Text fontSize="sm" color="fg.muted">
            Open a month to see daily coverage, then open a day to see its
            instruments or indices. Dates are in UTC.
          </Text>
          <Flex gapX={5} gapY={2} wrap="wrap" aria-label="Coverage legend">
            {legend.map(([color, label]) => (
              <Flex key={label} align="center" gap={2}>
                <Box w={3} h={3} borderRadius="sm" bg={color} />
                <Text fontSize="sm" color="gray.300">
                  {label}
                </Text>
              </Flex>
            ))}
          </Flex>
          <CoverageOverview
            key={year}
            onLatestEnd={setLatestEnd}
            datasets={datasets}
            year={year}
            to={to}
            initialCoverage={
              year === new Date(latest - DAY_MS).getUTCFullYear()
                ? initialCoverage
                : emptyCoverage
            }
          />
        </Stack>
      </Stack>
    </PageLayout>
  );
}
