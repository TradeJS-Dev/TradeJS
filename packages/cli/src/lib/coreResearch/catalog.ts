import fs from 'node:fs/promises';
import path from 'node:path';
import {
  readCoreResearchLedger,
  sha256Text,
  verifyCoreResearchLedger,
} from './io';
import {
  CORE_RESEARCH_LEDGER_SCHEMA,
  CORE_RESEARCH_SCHEMA,
  type CoreResearchLedgerRecord,
  type CoreResearchResult,
  type CoreResearchSpec,
  type CoreResearchComparisonSummary,
} from './types';

export function assessment(c: CoreResearchComparisonSummary) {
  const { candidate, delta } = c.cohorts.ALL;
  return {
    selection: c.selection.passed ? 'passed' : 'rejected',
    economy:
      candidate.pnl > 0
        ? 'positive'
        : delta.pnl > 0
          ? 'improved-but-nonpositive'
          : 'nonpositive',
    reasons: [
      ...c.selection.failedRules.map(
        (rule) => rule.scope + '.' + rule.metric + ' ' + rule.expected,
      ),
      ...c.selection.warnings,
    ],
  };
}

async function inventory(root: string, ledgersOnly = false) {
  const ledgers: string[] = [],
    specs: string[] = [];
  async function visit(dir: string) {
    const entries = await fs
      .readdir(dir, { withFileTypes: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' && dir === root) return [];
        throw error;
      });
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await visit(file);
      if (!entry.isFile()) continue;
      if (
        /(^|[-_.])trials([-_.].*)?\.jsonl$/.test(entry.name) ||
        entry.name === 'ledger.jsonl'
      )
        ledgers.push(file);
      if (!ledgersOnly && entry.name === 'spec.json') specs.push(file);
    }
  }
  await visit(root);
  return { ledgers: ledgers.sort(), specs: specs.sort() };
}

async function readArchive(ledgers: string[]) {
  const prepared = new Map<string, CoreResearchLedgerRecord>();
  const completed = new Map<string, CoreResearchLedgerRecord>();
  const journals = [];
  for (const file of ledgers) {
    const rows = await readCoreResearchLedger(file);
    if (
      rows.length &&
      rows.every(
        (r) =>
          r.schema !== CORE_RESEARCH_LEDGER_SCHEMA &&
          !r.recordHash &&
          !r.specSha256,
      )
    ) {
      journals.push({
        file,
        status: 'unverified-format',
        records: rows.length,
      });
      continue;
    }
    const proof = verifyCoreResearchLedger(rows);
    journals.push({ file, status: 'verified', ...proof });
    for (const row of rows) {
      if (row.event === 'prepared') prepared.set(row.specSha256, row);
      if (row.event === 'analysis_completed')
        completed.set(
          row.specSha256 + ':' + row.artifactHashes['result.json'],
          row,
        );
    }
  }
  return { prepared, completed, journals };
}

function totals(rows: Map<string, CoreResearchLedgerRecord>) {
  const counts = new Map<string, number>();
  for (const row of rows.values())
    counts.set(
      row.hypothesisFamily,
      (counts.get(row.hypothesisFamily) ?? 0) + row.hypothesesInRecord,
    );
  return counts;
}

export async function familyTrialCount(
  ledgerPath: string,
  family: string,
  root = path.resolve('data/research/core'),
) {
  const { ledgers } = await inventory(root, true);
  const paths = new Set([...ledgers, path.resolve(ledgerPath)]);
  const { prepared } = await readArchive([...paths]);
  return totals(prepared).get(family) ?? 0;
}

// The ledger authenticates the removed original, never the projected metrics.
async function retainedSource(
  file: string,
  identity: {
    researchId: string;
    specSha256: string;
    family: string;
    fileHash: string;
  },
  completed: Map<string, CoreResearchLedgerRecord>,
) {
  const stat = await fs.lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (!stat) return { status: 'missing-result', exposure: 'unknown' };
  if (!stat.isFile()) throw new Error('Invalid retained summary file');
  const raw = await fs.readFile(file, 'utf8');
  const summary = JSON.parse(raw) as {
    schema?: unknown;
    originalSha256?: unknown;
    retained?: { researchId?: unknown; specSha256?: unknown };
  };
  const hash = summary?.originalSha256;
  const evidence =
    typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)
      ? completed.get(identity.specSha256 + ':' + hash)
      : undefined;
  const linked =
    summary?.schema === 'tradejs-retained-research-summary/v1' &&
    summary.retained?.researchId === identity.researchId &&
    summary.retained.specSha256 === identity.specSha256 &&
    evidence?.researchId === identity.researchId &&
    evidence.hypothesisFamily === identity.family &&
    evidence.artifactHashes['spec.json'] === identity.fileHash;
  return {
    status: linked ? 'retained-original-linked' : 'retained-unverified',
    exposure: 'retrospective',
    retained: {
      file: path.basename(file),
      sha256: sha256Text(raw),
      originalSha256: evidence ? hash : undefined,
      contentVerified: false,
    },
  };
}

type Filter = {
  strategy?: string;
  family?: string;
  start?: number;
  end?: number;
};
export async function researchCatalog(root: string, filter: Filter = {}) {
  const { ledgers, specs } = await inventory(root);
  const { prepared, completed, journals } = await readArchive(ledgers);
  const counts = totals(prepared);
  const studies = [];
  const issues: Array<{ file: string; reason: string }> = [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const file of specs) {
    try {
      const text = await fs.readFile(file, 'utf8');
      const spec = JSON.parse(text) as CoreResearchSpec;
      if (spec.schema !== CORE_RESEARCH_SCHEMA) continue;
      const { strategy, researchId, hypothesis, window, stage } = spec;
      const family = hypothesis.family;
      if (
        (filter.strategy && filter.strategy !== strategy) ||
        (filter.family && filter.family !== family) ||
        (filter.start !== undefined && window.end <= filter.start) ||
        (filter.end !== undefined && window.start >= filter.end)
      )
        continue;
      const specSha256 = sha256Text(text.trim());
      const base = {
        prepared: prepared.has(specSha256),
        directory: path.relative(root, path.dirname(file)),
        researchId,
        specSha256,
        strategy,
        hypothesis,
        stage,
        start: window.start,
        end: window.end,
        symbols: spec.universe.sha256,
        familyTrials: counts.get(family) ?? 0,
        variants: spec.variants.map(({ id, role, configSha256 }) => ({
          id,
          role,
          configSha256,
        })),
      };
      const resultPath = path.join(path.dirname(file), 'result.json');
      const stat = await fs
        .lstat(resultPath)
        .catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'ENOENT') throw e;
          return undefined;
        });
      if (!stat) {
        studies.push({
          ...base,
          ...(await retainedSource(
            path.join(path.dirname(file), 'result.retained-summary.json'),
            { researchId, specSha256, family, fileHash: sha256Text(text) },
            completed,
          )),
          comparisons: [],
        });
        continue;
      }
      if (!stat.isFile()) throw new Error('Invalid result file');
      const raw = await fs.readFile(resultPath, 'utf8');
      const resultSha256 = sha256Text(raw);
      const result = JSON.parse(raw) as CoreResearchResult;
      const proof = completed.get(specSha256 + ':' + resultSha256);
      if (
        result.specSha256 !== specSha256 ||
        result.researchId !== researchId ||
        proof?.researchId !== researchId ||
        proof.hypothesisFamily !== family ||
        proof.artifactHashes['spec.json'] !== sha256Text(text)
      )
        throw new Error('Missing or inconsistent ledger proof');
      const key = specSha256 + ':' + resultSha256;
      if (seen.has(key)) {
        duplicates.push(base.directory);
        continue;
      }
      seen.add(key);
      studies.push({
        ...base,
        resultSha256,
        status: 'verified',
        exposure: 'retrospective',
        comparisons: result.comparisons.map((c) => ({
          id: c.candidateId,
          control: c.controlId,
          ...assessment(c),
          pnl: c.cohorts.ALL.candidate.pnl,
          delta: c.cohorts.ALL.delta.pnl,
          trades: c.cohorts.ALL.candidate.trades,
          drawdown: c.cohorts.ALL.candidate.realizedMaxDrawdown,
          added: c.candidateOnly,
          removed: c.controlOnly,
          holm: c.bootstrap.holmAdjustedPValue,
        })),
      });
    } catch (error) {
      issues.push({ file, reason: String(error) });
    }
  }
  const matchingFamilies = new Set(studies.map((s) => s.hypothesis.family));
  return {
    schema: 'tradejs-research-catalog/v1',
    journals,
    duplicates,
    issues,
    studies,
    families: Object.fromEntries(
      [...counts].filter(
        ([family]) =>
          (!filter.family || family === filter.family) &&
          (!filter.strategy || matchingFamilies.has(family)),
      ),
    ),
  };
}
