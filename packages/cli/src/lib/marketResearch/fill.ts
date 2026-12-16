import { link, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readMarketCandleBatches } from '@tradejs/infra/timescale/candles';
import { sha256Text } from '../coreResearch/io';
import {
  describe,
  fileFor,
  loadDataset,
  materialize,
  publishSnapshot,
  type MarketDataset,
} from './dataset';
import { BTC, DAY, M15, featureSql } from './features';
import {
  downloadMissing,
  missingIntervals,
  validatePage,
  type Page,
} from './gaps';

function supplement(
  pages: Page[],
  start: number,
  first: boolean,
): typeof readMarketCandleBatches {
  return async function* (provider, symbols, interval, from, until) {
    // The first partition has no predecessor in Parquet for the trailing window.
    if (first)
      yield* readMarketCandleBatches(provider, symbols, interval, from, start);
    for (const page of pages) {
      const rows = validatePage(
        page,
        JSON.parse(await readFile(page.file, 'utf8')),
      );
      if (rows.length !== page.rows) throw new Error('Bybit page size changed');
      yield rows
        .filter(([timestamp]) => timestamp >= from && timestamp < until)
        .map(([timestamp, open, high, low, close, volume, turnover]) => ({
          symbol: page.symbol,
          timestamp,
          open,
          high,
          low,
          close,
          volume,
          turnover,
        }));
    }
  };
}

export async function combinePages(
  root: string,
  id: string,
  dataset: MarketDataset,
  pages: Page[],
  progress: (text: string) => void,
) {
  const addedRows = pages.reduce((n, p) => n + p.rows, 0);
  if (!addedRows)
    return {
      id,
      addedRows,
      reused: dataset.parts.length,
      ...describe(dataset),
    };
  const stage = await mkdtemp(join(root, '.combine-'));
  const parts: MarketDataset['parts'] = [];
  const pending: string[] = [];
  try {
    for (const [i, p] of dataset.parts.entries()) {
      const updates = pages.filter(
        (page) => page.rows && page.from < p.end && page.until > p.start - DAY,
      );
      if (!updates.length) {
        parts.push(p);
        continue;
      }
      progress('Recomputing ' + new Date(p.start).toISOString().slice(0, 7));
      const dir = await mkdtemp(join(stage, 'month-'));
      try {
        await link(fileFor(root, p.sha256), join(dir, 'base-current.parquet'));
        if (i > 0)
          await link(
            fileFor(root, dataset.parts[i - 1].sha256),
            join(dir, 'base-previous.parquet'),
          );
        const next = await materialize(
          dir,
          dataset.instruments,
          p.start,
          p.end,
          supplement(updates, p.start, i === 0),
          p,
        );
        await rename(join(dir, 'features.parquet'), join(stage, next.sha256));
        pending.push(next.sha256);
        parts.push(next);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    const combined = { ...dataset, parts, filledFrom: id, addedRows };
    if (describe(combined).rows !== describe(dataset).rows + addedRows)
      throw new Error('Unexpected updated row count');
    if ((await readFile(join(root, 'latest'), 'utf8')).trim() !== id)
      throw new Error('Latest snapshot changed during download. Re-run fill.');
    return {
      ...(await publishSnapshot(
        root,
        stage,
        combined,
        pending,
        parts.length - pending.length,
      )),
      addedRows,
    };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function fillMarket(
  root: string,
  progress: (text: string) => void,
) {
  const { id, dataset } = await loadDataset(root);
  if (dataset.featureHash !== sha256Text(featureSql(0)))
    throw new Error('Sync market features before filling gaps');
  const dir = join(root, '.fill-' + id);
  const spans = missingIntervals(root, dataset);
  const last = dataset.parts
    .at(-1)
    ?.coverage.find((c) => c.symbol === BTC)?.last;
  const pages = await downloadMissing(
    dir,
    spans,
    progress,
    last === undefined ? undefined : last + M15,
  );
  const result = await combinePages(root, id, dataset, pages, progress);
  await rm(dir, { force: true, recursive: true });
  return result;
}
