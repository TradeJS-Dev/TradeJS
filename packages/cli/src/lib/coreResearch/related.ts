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

// These records document exposure. Never import their metrics into a core comparison.
export async function relatedHistory(
  project: string,
  filter: { strategy?: string; family?: string; start?: number; end?: number },
) {
  const exposures = [];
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
  if (
    filter.strategy &&
    path.basename(filter.strategy) === filter.strategy &&
    !filter.strategy.startsWith('.')
  ) {
    const dir = path.join(project, 'notes', filter.strategy);
    for (const entry of await children(dir)) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const file = path.join(dir, entry.name);
      const text = await regular(file);
      if (!text || (filter.family && !text.includes(filter.family))) continue;
      notes.push({
        file: path.relative(project, file),
        sha256: sha256Text(text),
        title: text.match(/^# (.+)$/m)?.[1],
      });
    }
  }
  return { exposures, notes };
}
