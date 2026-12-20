import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256Text } from './io';
import type { SignalSpec } from '../signalResearch';
import type { StrategyResearchSpec } from '../strategyResearch/types';

const children = async (dir: string) =>
  fs.readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
const regular = async (file: string) => {
  try {
    if (!(await fs.lstat(file)).isFile())
      throw new Error('Expected regular file ' + file);
    return await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
};

type Trial = {
  strategy?: string;
  family?: string;
  start?: number;
  end?: number;
  mechanism?: string;
  trigger?: string;
  primaryCohort?: string;
  horizon?: string | number;
  intervalMs?: number;
  verdict?: string;
  stage?: string;
  question?: Trial;
};
type StudyFile = Trial & {
  exp?: { name?: string };
  studies?: Trial[];
  trials?: Trial[];
  testSince?: number;
  holdoutFrom?: number;
  holdoutOpenedAt?: string;
  hypothesis?: { family?: string };
  window?: { start?: number; end?: number };
};
const label = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;
const epoch = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined;

// These records document exposure. Never import their metrics into a core comparison.
export async function relatedHistory(
  project: string,
  filter: { strategy?: string; family?: string; start?: number; end?: number },
) {
  const exposures = [];
  const inventory: Array<{
    file: string;
    sha256: string;
    kind: string;
    status: string;
    strategy?: string;
    family?: string;
  }> = [];
  const reservations: Array<{
    file: string;
    family: string;
    strategy: string;
    start?: number;
    end?: number;
    mechanism?: string;
  }> = [];
  const notes = [];
  const matches = (
    strategy: string,
    family: string,
    start: number,
    end: number,
  ) =>
    (!filter.strategy || filter.strategy === strategy) &&
    (!filter.family || filter.family === family) &&
    (filter.start === undefined || filter.start < end) &&
    (filter.end === undefined || filter.end > start);
  for (const kind of ['signal', 'strategy']) {
    const dir = path.join(project, 'data/research', kind);
    for (const entry of await children(dir)) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const base = path.join(dir, entry.name);
      const file = path.join(
        base,
        kind === 'signal' ? 'report.json' : 'spec.json',
      );
      const raw = await regular(file);
      if (!raw) continue;
      const id = entry.name;
      const record = {
        kind,
        id,
        file: path.relative(project, file),
        sha256: sha256Text(raw),
      };
      if (kind === 'signal') {
        const { spec, schema } = JSON.parse(raw) as {
          spec: SignalSpec;
          schema: string;
        };
        if (schema !== 'tradejs-signal-report/v1') continue;
        const { strategy, family, start, end } = spec;
        if (matches(strategy, family, start, end))
          exposures.push({ ...record, strategy, family, start, end });
      } else {
        const spec = JSON.parse(raw) as StrategyResearchSpec;
        if (spec.schema !== 'tradejs-strategy-research/v1') continue;
        const state = await regular(path.join(base, 'state.json'));
        const {
          strategy,
          hypothesis: { family },
          window,
        } = spec.core;
        const start = window.start;
        const opened = state && JSON.parse(state).holdoutOpenedAt;
        const resolved =
          opened || spec.testSince
            ? undefined
            : await regular(path.join(base, 'resolved-spec.json'));
        const end = opened
          ? window.end
          : resolved
            ? (JSON.parse(resolved) as StrategyResearchSpec).testSince
            : spec.testSince;
        if (end > start && matches(strategy, family, start, end))
          exposures.push({ ...record, strategy, family, start, end });
      }
    }
  }
  const root = path.join(project, 'data/research');
  const directories = async (dir: string) =>
    (await children(dir))
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort();
  async function source(dir: string, name: string) {
    const file = path.join(dir, name);
    const raw = await regular(file);
    if (!raw) return;
    const record = {
      file: path.relative(project, file),
      sha256: sha256Text(raw),
    };
    try {
      const doc: StudyFile = JSON.parse(raw);
      if (doc && typeof doc === 'object' && !Array.isArray(doc))
        return { record, doc };
    } catch {
      /* A partial file cannot establish exposure. */
    }
    inventory.push({ ...record, kind: 'metadata', status: 'invalid' });
  }
  const nights = path.join(root, 'nightly');
  for (const day of await directories(nights)) {
    const parent = path.join(nights, day);
    for (const name of [
      '',
      ...(await directories(parent)).filter((n) => /^run-\d+$/.test(n)),
    ]) {
      const dir = path.join(parent, name);
      const plan = await source(dir, 'plan.json');
      const follow = await source(dir, 'follow.json');
      const ledger = await source(dir, 'trials.json');
      const recorded = new Set<string>();
      const trials = ledger?.doc.trials;
      if (ledger && Array.isArray(trials))
        for (const [i, t] of trials.entries()) {
          const q = t?.question ?? t;
          const sourcePlan = t?.stage === 'follow' ? follow : plan;
          const strategy = label(q?.strategy),
            family = label(q?.family);
          const start = epoch(t?.start ?? q?.start ?? sourcePlan?.doc.start),
            end = epoch(t?.end ?? q?.end ?? sourcePlan?.doc.end);
          if (!strategy || !family || !start || !end || end <= start) {
            inventory.push({
              ...ledger.record,
              kind: 'nightly',
              status: 'incomplete',
              strategy,
              family,
            });
            continue;
          }
          recorded.add(family);
          if (matches(strategy, family, start, end))
            exposures.push({
              ...ledger.record,
              id: ledger.record.file + '#' + (i + 1),
              kind: 'nightly',
              strategy,
              family,
              start,
              end,
              verdict: label(t.verdict),
              mechanism: label(q.mechanism ?? q.trigger),
              direction: label(q.primaryCohort),
              horizon: q.horizon ?? q.intervalMs,
            });
        }
      for (const entry of [plan, follow]) {
        if (!entry || !Array.isArray(entry.doc.studies)) continue;
        for (const q of entry.doc.studies) {
          const strategy = label(q?.strategy),
            family = label(q?.family);
          if (
            strategy &&
            family &&
            !recorded.has(family) &&
            (!filter.strategy || filter.strategy === strategy) &&
            (!filter.family || filter.family === family)
          )
            reservations.push({
              ...entry.record,
              strategy,
              family,
              start: epoch(entry.doc.start),
              end: epoch(entry.doc.end),
              mechanism: label(q.mechanism ?? q.trigger),
            });
        }
      }
    }
  }
  // Index personal manifests separately. A plan alone is not evidence that a test was opened.
  for (const id of await directories(root)) {
    if (['core', 'signal', 'strategy', 'nightly'].includes(id)) continue;
    const dir = path.join(root, id);
    const meta =
      (await source(dir, 'spec.json')) ?? (await source(dir, 'plan.json'));
    if (!meta) continue;
    const { doc, record } = meta;
    const strategy = label(doc.exp?.name) ?? label(doc.strategy);
    const family = label(doc.hypothesis?.family) ?? label(doc.family) ?? id;
    if (
      (filter.strategy && filter.strategy !== strategy) ||
      (filter.family && filter.family !== family)
    )
      continue;
    const start = epoch(doc.start ?? doc.window?.start);
    const end = epoch(doc.end ?? doc.window?.end);
    const cutoff = epoch(doc.testSince ?? doc.holdoutFrom);
    const limit =
      end && cutoff && !doc.holdoutOpenedAt ? Math.min(end, cutoff) : end;
    const observed = (await children(dir)).some(
      (e) =>
        e.isFile() &&
        /^(report\.md|result\.json|summary\.md|trials\.json)$/.test(e.name),
    );
    inventory.push({
      ...record,
      kind: 'manual',
      strategy,
      family,
      status: observed ? 'report-present' : 'plan-only',
    });
    if (
      observed &&
      strategy &&
      start &&
      limit &&
      limit > start &&
      matches(strategy, family, start, limit)
    )
      exposures.push({
        ...record,
        kind: 'manual',
        id,
        strategy,
        family,
        start,
        end: limit,
      });
  }
  const noteRoot = path.join(project, 'notes');
  for (const strategy of await directories(noteRoot)) {
    if (filter.strategy && strategy !== filter.strategy) continue;
    const dir = path.join(noteRoot, strategy);
    for (const entry of await children(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = path.join(dir, entry.name);
      const text = await regular(file);
      if (!text || (filter.family && !text.includes(filter.family))) continue;
      const header = text.split('\\n---', 1)[0].slice(0, 2000);
      notes.push({
        file: path.relative(project, file),
        sha256: sha256Text(text),
        strategy,
        kind: header.match(/^kind: (.+)$/m)?.[1],
        status: header.match(/^status: (.+)$/m)?.[1],
        title: text.match(/^# (.+)$/m)?.[1],
      });
    }
  }
  return { exposures, notes, inventory, reservations };
}
