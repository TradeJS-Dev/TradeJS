import { runStrategyMarket } from '../lib/marketResearch/strategies/orchestrator';
import { parseArgs } from 'node:util';
import { readFile } from 'node:fs/promises';
import { scanMarket } from '../lib/marketResearch/scan';
import { discoverMarket } from '../lib/marketResearch/discover';
import { sweepMarket } from '../lib/marketResearch/sweep';
import { walkMarket } from '../lib/marketResearch/walk';
import { fillMarket } from '../lib/marketResearch/fill';
import { defaults, fields } from '../lib/marketResearch/screen';
import { join } from 'node:path';
import { fetchBybitMarketSnapshot } from '@tradejs/connectors';
import { getDataEdges } from '@tradejs/infra/timescale/candles';
import {
  coverage,
  describe,
  fileFor,
  latestSnapshotId,
  loadDataset,
  storageUsage,
  syncMarket,
} from '../lib/marketResearch/dataset';
import { BTC, DAY, M15 } from '../lib/marketResearch/features';

const usage = `tradejs research:market sync [--start YYYY-MM-DD] [--end YYYY-MM-DD] [--rebuild]
tradejs research:market fill
tradejs research:market status [--snapshot SHA256] [--coverage] [--files]
tradejs research:market scan [--snapshot SHA256] [--rules rules.json] [--costBps 0] [--json]
tradejs research:market discover [--snapshot SHA256] [--costBps 15] [--json]
tradejs research:market walk [--snapshot SHA256] [--costBps 15] [--json]
tradejs research:market sweep [--snapshot SHA256] [--costBps 15] [--json]
tradejs research:market strategies --study ID --runtimeDir output/ID/runtime --risk 10 [--snapshot SHA256] [--missedFrom CONTROL_ID ...] [--missedHook STRATEGY:REASON] [--intake]
Use --intake with --missedFrom to verify available development signals without running replay.
Repeat --missedFrom to reuse compatible controls for missed-entry research.
Replay soft rejections on development only, then evaluate one frozen admission rule.
Requires data/research/ID/runtime.json with verified TradeJS deployments,
their active effective configs and revisions. Use an isolated installation from
the deployed package lock. Run sequentially. Resume using the same arguments.
Successful strategy studies verify reports and reclaim their replay cache.
See retention-status.json. Repeat the command to retry pending cleanup.
Intake and incomplete runs keep their inputs. Reusable controls stay available.

Scan the first 60% of the snapshot at 1, 4 and 16 bars. Last 40% excluded.
Discover searches fixed combinations at 1h on the first 60%, freezes up to five,
then checks them on the remaining 40% and reports full-period diagnostics.
Walk requires 1095 days. It evaluates 50,000 combinations in five market regimes
at 1h, with a fixed 60/40 split and ten rolling 365-day / 73-day comparisons.
Sweep extends Walk to 100,000 rules at 15m, 30m, 1h, 2h, 4h, 8h and 24h.
Select a rule and duration per regime on training periods only.
Rules are ANDed per event. Example file:
[{"name":"strength","side":"LONG","where":[{"field":"relative1hBps","op":">","value":200}]}]
Results are exploratory, measured in bps, with optional round-trip cost.
Available fields: ${fields.join(', ')}.
Use status --files for the selected snapshot. Other snapshots may overlap.

Bybit Trading linear USDT. UTC open dates [start,end).
Sync reads local M15 bars. Fill requests missing public M15 bars for the latest
snapshot from Bybit and publishes a new snapshot without writing to Timescale.
Default: 1095 days through the last cached BTC day in Timescale or the latest snapshot.
Sync checks public listing metadata. After --rebuild use fill to supplement Timescale again.
Unchanged months are reused. Use --rebuild after historical corrections.
Requires uv with Python 3.12 or TRADEJS_CHDB_PYTHON with chdb==4.5.1.`;

function day(value: string) {
  const t = Date.parse(value);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== value)
    throw new Error('Expected UTC day YYYY-MM-DD');
  return t;
}

export async function main(args = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      study: { type: 'string' },
      runtimeDir: { type: 'string' },
      intake: { type: 'boolean' },
      missedHook: { type: 'string' },
      missedFrom: { type: 'string', multiple: true },
      risk: { type: 'string' },
      start: { type: 'string' },
      end: { type: 'string' },
      snapshot: { type: 'string' },
      rebuild: { type: 'boolean' },
      rules: { type: 'string' },
      costBps: { type: 'string' },
      coverage: { type: 'boolean' },
      files: { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const [command] = positionals;
  if (positionals.length !== 1) throw new Error(usage);
  if (
    command !== 'scan' &&
    command !== 'discover' &&
    command !== 'walk' &&
    command !== 'sweep' &&
    (values.rules !== undefined || values.costBps !== undefined || values.json)
  )
    throw new Error(usage);
  if (command !== 'status' && (values.files || values.coverage))
    throw new Error(usage);
  const root = join(
    process.env.PROJECT_CWD || process.cwd(),
    'data/market-history/bybit/m15',
  );
  if (command === 'strategies') {
    if (
      !values.study ||
      ((values.intake || values.missedHook !== undefined) &&
        !values.missedFrom) ||
      !values.runtimeDir ||
      !values.risk ||
      values.start !== undefined ||
      values.end !== undefined ||
      values.rebuild
    )
      throw Error(usage);
    const result = await runStrategyMarket(root, {
      name: values.study,
      dependencies: values.runtimeDir,
      missedFrom: values.missedFrom,
      intake: values.intake,
      missedHook: values.missedHook,
      risk: Number(values.risk),
      snapshot: values.snapshot,
    });
    console.log(JSON.stringify(result));
    return;
  }
  if (
    values.study !== undefined ||
    values.runtimeDir !== undefined ||
    values.missedFrom !== undefined ||
    values.intake !== undefined ||
    values.missedHook !== undefined ||
    values.risk !== undefined
  )
    throw Error(usage);
  if (command === 'fill') {
    if (
      values.start !== undefined ||
      values.end !== undefined ||
      values.rebuild ||
      values.snapshot !== undefined
    )
      throw new Error(usage);
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    console.log(
      JSON.stringify(
        await fillMarket(root, (message) => console.error(message)),
      ),
    );
    return;
  }
  if (command === 'sync') {
    if (values.snapshot !== undefined) throw new Error(usage);
    process.env.TRADEJS_TIMESCALE_READ_ONLY = 'true';
    let end: number;
    if (values.end === undefined) {
      const cache = (await getDataEdges('bybit', BTC, 15)).max;
      const prior = await latestSnapshotId(root);
      const saved =
        prior && !values.rebuild
          ? (await loadDataset(root, prior)).dataset.parts
              .at(-1)
              ?.coverage.find((c) => c.symbol === BTC)?.last
          : undefined;
      const latest = Math.max(cache ?? 0, saved ?? 0);
      if (!latest) throw new Error('No cached BTCUSDT M15 candles');
      end = Math.floor(Math.min(Date.now(), latest + M15) / DAY) * DAY;
    } else end = day(values.end);
    const start =
      values.start === undefined ? end - 1095 * DAY : day(values.start);
    const snapshot = await fetchBybitMarketSnapshot();
    const result = await syncMarket(root, snapshot, start, end, {
      rebuild: values.rebuild,
      progress: (month, reuse) =>
        console.error(month, reuse ? 'verified' : 'preparing'),
    });
    console.log(JSON.stringify({ root, ...result }));
    return;
  }
  if (
    command === 'scan' ||
    command === 'discover' ||
    command === 'walk' ||
    command === 'sweep'
  ) {
    if (
      values.start !== undefined ||
      values.end !== undefined ||
      values.rebuild ||
      values.costBps?.trim() === ''
    )
      throw new Error(usage);
    const out = join(
      process.env.PROJECT_CWD || process.cwd(),
      'data/research/market',
    );
    if (command === 'sweep') {
      if (values.rules !== undefined) throw new Error(usage);
      const report = await sweepMarket(
        root,
        out,
        values.snapshot,
        Number(values.costBps ?? 15),
        (phase, detail) => console.error(phase, detail),
      );
      if (values.json) console.log(JSON.stringify(report));
      else {
        console.log(
          'Вариантов %d, достаточно данных у %d, прошли отбор %d.',
          report.combinations,
          report.supported,
          report.qualified,
        );
        console.table(report.durations);
        console.log(
          'После совместного выбора правила и срока прошли проверку режимов при фиксированном выборе %d, при скользящем %d.',
          report.fixedPassed,
          report.rollingPassed,
        );
        console.log(report.file);
      }
      return;
    }
    if (command === 'walk') {
      if (values.rules !== undefined) throw new Error(usage);
      const report = await walkMarket(
        root,
        out,
        values.snapshot,
        Number(values.costBps ?? 15),
        (phase, detail) => console.error(phase, detail),
      );
      if (values.json) console.log(JSON.stringify(report));
      else {
        console.log(
          'Вариантов %d, достаточно данных у %d, прошли отбор %d.',
          report.combinations,
          report.supported,
          report.qualified,
        );
        console.log(
          'Прошли проверку режимов при фиксированном выборе %d, при скользящем %d.',
          report.fixedPassed,
          report.rollingPassed,
        );
        console.table(report.regimes);
        console.log(report.file, report.csv);
      }
      return;
    }
    if (command === 'discover') {
      if (values.rules !== undefined) throw new Error(usage);
      const report = await discoverMarket(
        root,
        out,
        values.snapshot,
        Number(values.costBps ?? 15),
        (phase, detail) => console.error(phase, detail),
      );
      if (values.json) console.log(JSON.stringify(report));
      else {
        console.log(
          'Вариантов %d, достаточно наблюдений у %d, прошли отбор %d.',
          report.attempts,
          report.supported,
          report.passedDevelopment,
        );
        console.table(
          report.finalists.map((r) => ({
            Правило: r.rule,
            'Минимум при отборе, б.п.': r.developmentFloorBps?.toFixed(2),
            'Минимум при проверке, б.п.': r.holdoutFloorBps?.toFixed(2) ?? '—',
            'Оба этапа': r.passed ? 'да' : 'нет',
          })),
        );
        console.log(report.file);
      }
      return;
    }
    const rules: unknown =
      values.rules === undefined
        ? defaults
        : JSON.parse(await readFile(values.rules, 'utf8'));
    const report = await scanMarket(
      root,
      out,
      values.snapshot,
      rules,
      Number(values.costBps ?? 0),
    );
    if (values.json) console.log(JSON.stringify(report));
    else {
      const bps = (v: number | null) => (v == null ? '—' : v.toFixed(2));
      console.log(
        'Предварительный поиск до %s, правая граница исключена. Изменения в базисных пунктах.',
        new Date(report.developmentEndExclusive).toISOString(),
      );
      console.table(
        report.results.map((r) => ({
          Правило: r.rule,
          Минут: r.horizon * 15,
          Сигналов: r.signals,
          'С контролем': r.pairsCount,
          Моментов: r.moments,
          Среднее: bps(r.meanBps),
          Контроль: bps(r.controlBps),
          Разница: bps(r.excessBps),
          'После затрат': bps(r.afterCostBps),
        })),
      );
      console.log(report.file);
    }
    return;
  }
  if (
    values.start !== undefined ||
    values.end !== undefined ||
    values.rebuild ||
    command !== 'status'
  )
    throw new Error(usage);
  const { id, dataset } = await loadDataset(root, values.snapshot);
  console.log(
    JSON.stringify({
      root,
      id,
      ...describe(dataset),
      ...(await storageUsage(root)),
      files: values.files
        ? dataset.parts.map((p) => fileFor(root, p.sha256))
        : undefined,
      coverage: values.coverage ? coverage(dataset) : undefined,
    }),
  );
}
