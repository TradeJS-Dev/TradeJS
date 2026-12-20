import type { missedBreakdown, rejectedCounts } from './missedSearch';
import { join } from 'node:path';
import {
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
  mkdtempSync,
  rmdirSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { freeze, read, type Plan } from './artifacts';
import {
  economicRows,
  type strategyValidation,
  type chooseEstimates,
} from './strategyValidation';
import type { Observation, Variant } from './features';
import { sha256File } from '../../coreResearch/io';
import assert from 'node:assert/strict';
type Report = ReturnType<typeof strategyValidation>;
type Selection = ReturnType<typeof chooseEstimates>;
export function describeVariant(v: Variant) {
  if (v.kind === 'control') return 'Нет подходящего варианта';
  if (v.kind === 'probe') return 'Проверка отклонённых сигналов';
  if (v.kind === 'hold')
    return 'Закрыть оставшуюся позицию через ' + v.bars * 15 + ' мин';
  return (
    (v.kind === 'admit'
      ? 'Допустить отклонённый вход при '
      : 'Исключить вход при ') +
    v.where.map((p) => p.field + ' ' + p.op + ' ' + p.value).join(' и ')
  );
}
const number = (n: number | null, k = 2) =>
  n == null ? 'н/д' : n.toFixed(k).replace('.', ',');
type Recovery =
  | ReturnType<typeof missedBreakdown>
  | ReturnType<typeof rejectedCounts>;
export function missedTable(results: Record<string, Recovery>) {
  const out = [
    '### Пропущенные входы',
    'Отбор охватывает отказы по оценке качества и явно указанное условие допуска. На первых 60% проверяется широкий допуск. В тесте и за весь период исполняется только выбранное правило. Сопоставление учитывает момент, стратегию, инструмент, сторону и исходный стоп. Вытесненные сделки исчезли из исходного набора. Прочие изменения включают новые и изменённые сделки после смены состояния позиции. Суммы в USDT.',
    '| Период | Отказов | Восстановлено | Прибыльных | Убыточных | Итог входов | Вытеснено | Итог вытесненных | Прочие изменения | Общая разница |\n|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n' +
      Object.entries(results)
        .map(([period, r]) => {
          if (!('recovered' in r))
            return (
              '| ' +
              period +
              ' | ' +
              r.rejected +
              ' | — | — | — | — | — | — | — | — |'
            );
          const a = r.recovered.ALL,
            b = r.displaced.ALL;
          return (
            '| ' +
            [
              period,
              r.rejected,
              a.count,
              a.wins,
              a.losses,
              number(a.net),
              b.count,
              number(b.net),
              number(r.otherDelta),
              number(r.netDelta),
            ].join(' | ') +
            ' |'
          );
        })
        .join('\n'),
  ];
  return out.join('\n\n');
}
export function reportMetrics(report: Report) {
  const out = [
    '| Вариант | Период | Группа | N | PnL | PnL/trade | PF | WR, % | realized MaxDD | cadence/day | Серия потерь |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [name, data] of [
    ['Исходный', report.base],
    ['Проверяемый', report.other],
  ] as const) {
    if (!data) continue;
    for (const [window, w] of Object.entries(data.windows))
      for (const side of ['ALL', 'LONG', 'SHORT'] as const) {
        const a = w[side];
        out.push(
          '| ' +
            [
              name,
              window,
              side === 'ALL' ? 'ALL (aggregate portfolio)' : side,
              a.trades,
              number(a.pnl),
              number(a.pnlPerTrade, 4),
              number(a.profitFactor, 3),
              number(a.winRatePct),
              number(a.realizedMaxDrawdown),
              number(a.cadencePerDay, 3),
              a.maximumConsecutiveLosses,
            ].join(' | ') +
            ' |',
        );
      }
  }
  return out.join('\n');
}
export function riskTable(report: Report) {
  const out = [
    '| Вариант | Стратегия / направление / тип / запрос USDT | N | До стопа, среднее | Максимум | С резервом, среднее | Максимум |',
    '|---|---|---:|---:|---:|---:|---:|',
  ];
  for (const [name, data] of [
    ['Исходный', report.base],
    ['Проверяемый', report.other],
  ] as const) {
    if (!data) continue;
    for (const [key, r] of Object.entries(data.risks))
      out.push(
        '| ' +
          [
            name,
            key,
            r.n,
            number(r.avgStop, 4),
            number(r.maxStop, 4),
            number(r.plannedCount ? r.avgPlanned : null, 4),
            number(r.plannedCount ? r.maxPlanned : null, 4),
          ].join(' | ') +
          ' |',
      );
  }
  return out.join('\n');
}
export async function renderResult(params: {
  folder: string;
  plan: Plan;
  i: number;
  size: number;
  selection: Selection;
  report: Report;
  rows: Observation[];
  candidate?: Observation[];
}) {
  const { folder, plan, i, size, selection, report, rows, candidate } = params;
  const { name, sources } = plan.experiments[i];
  const { start, cutoff, end } = plan.split;
  const input = join(folder, 'chart.json'),
    base = join(folder, 'comparison');
  const curve = (
    data: Observation[],
    role: 'baseline' | 'candidate',
    label: string,
  ) => {
    const t = economicRows(data);
    return {
      id: role,
      role,
      label,
      trades: t.map((r) => [Math.min(r.exitTimestamp, end - 1), r.netProfit]),
      metrics: {
        trades: t.length,
        pnl: t.reduce((v, r) => v + r.netProfit, 0),
      },
    };
  };
  const spec = {
    schema: 'tradejs-research-comparison-chart/v1',
    title: name + ' · проверка рыночных условий',
    subtitle:
      (plan.missedFrom
        ? 'Возврат пропущенных входов · риск '
        : 'Штатные правила допуска · риск ') +
      plan.risk +
      ' USDT · без финансирования',
    universeLabel: size + ' USDT-контрактов Bybit',
    pnlUnit: 'USDT',
    window: { start, end, highlightStart: cutoff },
    series: [
      curve(rows, 'baseline', name + ' · ' + sources[0].revision),
      ...(candidate
        ? [curve(candidate, 'candidate', describeVariant(selection.variant))]
        : []),
    ],
  };
  freeze(input, spec);
  const renderer = join(
    process.env.TRADEJS_FRAMEWORK_REPOSITORY_ROOT!,
    '.codex/skills/strategy-backtest-research/scripts/research-comparison-chart.mjs',
  );
  if (!existsSync(base + '.summary.json')) {
    const stage = mkdtempSync(join(folder, 'render-'));
    const proc = spawnSync(
      process.execPath,
      [renderer, '--spec', input, '--out', join(stage, 'comparison')],
      { cwd: process.cwd(), encoding: 'utf8' },
    );
    if (proc.status !== 0)
      throw Error('Chart: ' + (proc.error?.message ?? proc.stderr).slice(-600));
    for (const ext of ['.svg', '.png', '.summary.json'])
      renameSync(join(stage, 'comparison' + ext), base + ext);
    rmdirSync(stage);
  }
  const summary = read<{ artifacts: Record<string, string> }>(
    base + '.summary.json',
  );
  for (const [file, hash] of Object.entries(summary.artifacts))
    assert.equal(await sha256File(join(folder, file)), hash);
  const detail = [
    '# ' + name + ' · исследование рыночных условий',
    'Диагностический расчёт без фандинга. Для оценки чистой прибыли нужен повтор с историческими ставками.',
    describeVariant(selection.variant),
    'Проверено ' +
      selection.evaluated +
      ' вариантов, критерии отбора выполнили ' +
      selection.eligible +
      '. Вывод `' +
      report.verdict +
      '`.',
    '![Чистый результат, просадка и серия убытков](comparison.png)',
    ...(plan.missedFrom
      ? [missedTable(read(join(folder, 'missed.json')))]
      : []),
    reportMetrics(report),
    'Сигналы, открытые до границы и закрытые после неё, входят только в общую и календарную статистику. В исходном прогоне таких сделок ' +
      report.base.crossing +
      '.',
    '### Движение цены после сигнала',
    'Для исполненных (filled), отклонённых (rejected) и остальных сигналов (not-filled) показано изменение цены по направлению сигнала от ближайшего открытия без издержек. Каждый момент имеет одинаковый вес. Горизонты указаны в свечах M15. Это диагностика без влияния на отбор.',
    [
      '| Период / статус / сторона / свечей | Сигналов | Моментов | Среднее, б.п. |',
      '|---|---:|---:|---:|',
      ...read<
        { key: string; moments: number; signals: number; grossBps: number }[]
      >(join(folder, 'signals.json')).map(
        (x) =>
          '| ' +
          [x.key, x.signals, x.moments, number(x.grossBps)].join(' | ') +
          ' |',
      ),
    ].join('\n'),
    riskTable(report),
    'Результат в USDT по закрытым позициям. Позиции на конец окна принудительно закрыты. Для графика последняя метка перенесена внутрь интервала на 1 мс. LONG и SHORT показывают просадку своего направления. Сумма сделок по инструментам не учитывает общий залог и ликвидации. Даты, правила и ограничения описаны в [сводке](../report.md).',
  ];
  writeFileSync(join(folder, 'report.md'), detail.join('\n\n') + '\n');
}
export function writeSummary(dir: string, plan: Plan, symbols: number) {
  const lines = [
    plan.missedFrom
      ? '# Поиск пропущенных прибыльных входов'
      : '# Поиск улучшений действующих стратегий',
    ...(plan.missedFrom
      ? [
          'Исследуем сигналы, которые дошли до фильтра качества и не были выбраны. Сигналы, не созданные детектором, в этот поиск не входят. Сначала проверяем широкий допуск на первых 60%, затем максимум одно правило на стратегию. Оценки по найденной группе не учитывают всю цепочку замещённых сделок. В таблице приведён результат повторного исполнения.',
        ]
      : []),
    'Период с ' +
      new Date(plan.split.start).toISOString().slice(0, 10) +
      ' по ' +
      new Date(plan.split.end - 1).toISOString().slice(0, 10) +
      ' включительно, UTC. Отбор до ' +
      new Date(plan.split.cutoff).toISOString().slice(0, 10) +
      '. Остальные 40% открываются после фиксации варианта. Даты уже использовались в прежних исследованиях.',
    'Проверяется ' +
      symbols +
      ' контрактов Bybit USDT с 30 днями прогрева. Состав рынка на момент запуска. Риск ' +
      plan.risk +
      ' USDT на вход со штатными понижающими коэффициентами. Комиссии и проскальзывание указаны в манифесте каждого варианта. Фандинг не учитывается. Денежные показатели служат для диагностики. Сравнение на общей выборке, включая расширение списков по счетам. Для одиночных стратегий капитал по инструментам не объединяется. Для портфельных стратегий сохраняются их собственные ограничения позиций.',
    'В таблице показана сумма в USDT на последних 40% после повторного исполнения. Полные таблицы и графики находятся в отчётах стратегий.',
    '| Стратегия | Статус | Исходный | Проверяемый | Разница | Вариант |',
    '|---|---|---:|---:|---:|---|',
  ];
  for (const [i, e] of plan.experiments.entries()) {
    const key = i + '-' + e.name,
      file = join(dir, key, 'result.json');
    if (!existsSync(file)) {
      const status = existsSync(join(dir, key, 'failure.json'))
        ? 'Ошибка'
        : existsSync(join(dir, key, 'selection.json'))
          ? 'Проверка'
          : existsSync(join(dir, key, 'probe/manifest.json'))
            ? 'Проверка отказов'
            : existsSync(join(dir, key, 'control/manifest.json'))
              ? 'Исходный прогон'
              : 'В очереди';
      lines.push('| ' + e.name + ' | ' + status + ' | — | — | — | — |');
      continue;
    }
    const { report, selection } = JSON.parse(readFileSync(file, 'utf8')) as {
      report: Report;
      selection: Selection;
    };
    const a = report.base.windows.test.ALL,
      b = report.other?.windows.test.ALL;
    lines.push(
      '| [' +
        e.name +
        '](' +
        key +
        '/report.md) | ' +
        report.verdict +
        ' | ' +
        number(a.pnl) +
        ' | ' +
        number(b?.pnl ?? null) +
        ' | ' +
        number(b ? b.pnl - a.pnl : null) +
        ' | ' +
        describeVariant(selection.variant) +
        ' |',
    );
  }
  lines.push(
    '',
    'Оценки на этапе отбора приблизительны. Столбец разницы заполняется только после нового исполнения в симуляторе. Отсутствие кандидата означает нехватку устойчивых изменений на первых 60%. Статус research-only-improvement означает улучшение по заданным критериям на изученной истории. Для переноса в торговлю нужны дополнительные независимые данные и проверка капитала.',
  );
  if (plan.missedFrom) {
    lines.push(
      '',
      '## Сигналы на первых 60% истории',
      'Учитываются только доступные на этапе отбора записи. Одновременные отказы на разных инструментах считаются одним моментом. Число отказов ещё не показывает прибыльность. Прочерк означает, что исходный прогон пока недоступен.',
      '',
      '| Стратегия | Сигналов | Отказов для анализа | Моментов | Выбрано без исполнения | Вне отбора портфеля |',
      '|---|---:|---:|---:|---:|---:|',
    );
    for (const [i, e] of plan.experiments.entries()) {
      const file = join(dir, i + '-' + e.name, 'intake.json');
      const r = existsSync(file)
        ? read<ReturnType<typeof rejectedCounts>>(file)
        : null;
      lines.push(
        '| ' +
          [
            e.name,
            ...(r
              ? [r.signals, r.rejected, r.moments, r.unfilled, r.notSelected]
              : ['—', '—', '—', '—', '—']),
          ].join(' | ') +
          ' |',
      );
    }
  }
  writeFileSync(join(dir, 'report.md.tmp'), lines.join('\n') + '\n');
  renameSync(join(dir, 'report.md.tmp'), join(dir, 'report.md'));
}
