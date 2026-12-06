import { randomUUID } from 'node:crypto';
import { logger } from '@tradejs/infra/logger';
import {
  entryLifecycleMaxRecordBytes,
  entryLifecycleMaxRecords,
  entryLifecycleRetentionMs,
  entryLifecycleStorage,
} from '@tradejs/infra/redis';
import type {
  Connector,
  EntryExecutionFill,
  EntrySubmissionResponse,
  Order,
  PortfolioOrderObservation,
} from '@tradejs/types';

export interface EntryLifecycleScope {
  userName: string;
  deploymentId: string;
  accountId: string;
  connectorName: string;
}

interface EntryAttempt {
  attemptId: string;
  clientOrderId: string;
  qty: number;
  preparedAt: number;
  sentAt?: number;
  response?: EntrySubmissionResponse;
  order?: PortfolioOrderObservation;
  fills: EntryExecutionFill[];
  fillsComplete?: boolean;
  fillsTruncated?: boolean;
}

export interface EntryLifecycle extends EntryLifecycleScope {
  id: string;
  strategy: string;
  strategyRevision: string | null;
  deploymentCompositionId: string | null;
  symbol: string;
  signalId: string;
  admittedAt: number;
  finishedAt?: number;
  attempts: EntryAttempt[];
}

export const entryLifecycleEnabled = () =>
  process.env.RUNTIME_ENTRY_LIFECYCLE === '1';

const updateEntry = async (
  id: string,
  update: (entry: EntryLifecycle) => void,
) => {
  for (let retry = 0; retry < 8; retry += 1) {
    const raw = await entryLifecycleStorage.get(id);
    if (!raw) throw new Error('ENTRY_LIFECYCLE_EXPIRED');
    const entry = JSON.parse(raw) as EntryLifecycle;
    update(entry);
    const next = JSON.stringify(entry);
    if (next === raw || (await entryLifecycleStorage.compare(id, raw, next)))
      return;
  }
  throw new Error('ENTRY_LIFECYCLE_CONCURRENT_WRITE');
};

const warnWrite = (id: string, error: unknown) => {
  logger.warn('Entry lifecycle write failed (%s): %s', id, String(error));
};

export async function beginEntryLifecycle(
  identity: Omit<EntryLifecycle, 'id' | 'attempts' | 'finishedAt'>,
) {
  const id = randomUUID();
  await entryLifecycleStorage.create(
    id,
    identity.admittedAt,
    JSON.stringify({ ...identity, id, attempts: [] }),
  );
  const prepare: NonNullable<Order['prepareEntrySubmission']> = async (
    clientOrderId,
    qty,
  ) => {
    const attemptId = randomUUID();
    const preparedAt = Date.now();
    await updateEntry(id, ({ attempts }) => {
      if (
        attempts.length >= 4 ||
        attempts.some((a) => a.clientOrderId === clientOrderId)
      )
        throw new Error('ENTRY_LIFECYCLE_INVALID_ATTEMPT');
      attempts.push({ attemptId, clientOrderId, qty, preparedAt, fills: [] });
    });
    const save = (update: (attempt: EntryAttempt) => void) =>
      updateEntry(id, ({ attempts }) => {
        const attempt = attempts.find((a) => a.attemptId === attemptId);
        if (!attempt) throw new Error('ENTRY_LIFECYCLE_ATTEMPT_MISSING');
        update(attempt);
      }).catch((error: unknown) => warnWrite(id, error));
    return {
      sent: (at) =>
        save((a) => {
          a.sentAt ??= at;
        }),
      response: (response) =>
        save((a) => {
          a.response ??= response;
        }),
    };
  };

  return {
    prepare,
    observeOrder: (order: PortfolioOrderObservation) =>
      updateEntry(id, ({ attempts }) => {
        const attempt = attempts.find((a) => a.clientOrderId === order.id);
        if (attempt) mergeOrder(attempt, order);
      }).catch((error: unknown) => warnWrite(id, error)),
    finish: () =>
      updateEntry(id, (entry) => {
        entry.finishedAt ??= Date.now();
      }).catch((error: unknown) => warnWrite(id, error)),
  };
}

export async function* readEntryLifecycles(
  scope: Pick<EntryLifecycleScope, 'userName' | 'deploymentId'>,
  startTime: number,
  endTime: number,
) {
  for await (const raw of entryLifecycleStorage.read(startTime, endTime)) {
    const entry = JSON.parse(raw) as EntryLifecycle;
    if (
      entry.userName === scope.userName &&
      entry.deploymentId === scope.deploymentId
    )
      yield entry;
  }
}

const terminal = (order?: PortfolioOrderObservation) =>
  order != null && ['filled', 'cancelled', 'rejected'].includes(order.status);

const mergeOrder = (
  attempt: EntryAttempt,
  order: PortfolioOrderObservation,
) => {
  const prior = attempt.order;
  if (order.id !== attempt.clientOrderId) return;
  if (prior) {
    if (
      (terminal(prior) && !terminal(order)) ||
      prior.filledQty > order.filledQty
    )
      return;
    if (
      prior.exchangeTime !== undefined &&
      order.exchangeTime !== undefined &&
      prior.exchangeTime > order.exchangeTime
    )
      return;
    if (
      prior.status === order.status &&
      prior.filledQty === order.filledQty &&
      prior.exchangeTime === order.exchangeTime &&
      prior.exchangeOrderId === order.exchangeOrderId
    )
      return;
    if (prior.filledQty !== order.filledQty) attempt.fillsComplete = false;
  }
  attempt.order = order;
};

const noFill = (attempt: EntryAttempt) =>
  attempt.fills.length === 0 &&
  ((terminal(attempt.order) && attempt.order?.filledQty === 0) ||
    (!attempt.order && attempt.response?.status === 'rejected'));

const settled = (attempt: EntryAttempt) =>
  noFill(attempt) ||
  (terminal(attempt.order) &&
    attempt.fillsComplete &&
    attempt.fills.every((fill) => fill.exchangeTime !== null));

const observedSent = (attempt: EntryAttempt) =>
  attempt.sentAt !== undefined ||
  attempt.response !== undefined ||
  attempt.order !== undefined ||
  attempt.fills.length > 0;

const maxLookupSpanMs = 7 * 24 * 60 * 60 * 1000;

async function reconcileAttempt(
  connector: Connector,
  entry: EntryLifecycle,
  attempt: EntryAttempt,
  now: number,
) {
  if (!connector.getEntryExecutionFills || !connector.getEntryOrderObservation)
    return;
  const query = { symbol: entry.symbol, orderId: attempt.clientOrderId };
  // An order snapshot can fail independently of the trade history.
  const [observed, executions] = await Promise.allSettled([
    connector.getEntryOrderObservation(query),
    (async () => {
      const fills: EntryExecutionFill[] = [];
      let complete = true;
      // Include a clock-skew margin and cover each venue window after downtime.
      for (let startTime = attempt.preparedAt - 60_000; startTime < now; ) {
        const endTime = Math.min(now, startTime + maxLookupSpanMs - 1);
        const page = await connector.getEntryExecutionFills!({
          symbol: entry.symbol,
          clientOrderId: attempt.clientOrderId,
          startTime,
          endTime,
        });
        fills.push(...page.fills);
        complete &&= page.complete;
        startTime = endTime + 1;
      }
      return { fills, complete };
    })(),
  ]);

  await updateEntry(entry.id, (current) => {
    const saved = current.attempts.find(
      (a) => a.attemptId === attempt.attemptId,
    );
    if (!saved) return;
    if (observed.status === 'fulfilled' && observed.value)
      mergeOrder(saved, observed.value);
    if (executions.status === 'fulfilled') {
      const fills = new Map(
        saved.fills.map((fill) => [fill.executionId, fill]),
      );
      for (const fill of executions.value.fills) {
        const previous = fills.get(fill.executionId);
        if (!previous) {
          fills.set(fill.executionId, fill);
        } else {
          previous.exchangeTime ??= fill.exchangeTime;
          previous.receivedAt = Math.min(previous.receivedAt, fill.receivedAt);
        }
      }
      saved.fills = [...fills.values()].sort(
        (a, b) =>
          (a.exchangeTime ?? Infinity) - (b.exchangeTime ?? Infinity) ||
          a.executionId.localeCompare(b.executionId),
      );
      const observedQty = saved.order?.filledQty;
      const fillQty = saved.fills.reduce((sum, fill) => sum + fill.qty, 0);
      saved.fillsComplete =
        executions.value.complete &&
        observedQty !== undefined &&
        Math.abs(observedQty - fillQty) <= observedQty * 1e-9;
    }
    while (
      Buffer.byteLength(JSON.stringify(current)) > entryLifecycleMaxRecordBytes
    ) {
      // Preserve the earliest trades and make the incomplete coverage explicit.
      const last = saved.fills.pop();
      if (!last) throw new Error('ENTRY_LIFECYCLE_RECORD_TOO_LARGE');
      saved.fillsComplete = false;
      saved.fillsTruncated = true;
    }
  });
}

export function createEntryLifecycleReconciler() {
  // The journal provides recovery after a restart. Keep polling backoff out
  // of Redis so repeated identical observations do not grow the AOF.
  const retries = new Map<string, { count: number; due: number }>();
  return async (
    scope: EntryLifecycleScope,
    loadConnector: () => Promise<Connector | undefined>,
    now = Date.now(),
  ) => {
    type Pending = {
      entry: EntryLifecycle;
      attempt: EntryAttempt;
      count: number;
      due: number;
    };
    const pending: Pending[] = [];
    const retained = new Set<string>();
    for await (const entry of readEntryLifecycles(
      scope,
      now - entryLifecycleRetentionMs,
      now,
    )) {
      if (
        entry.accountId !== scope.accountId ||
        entry.connectorName.toLowerCase() !== scope.connectorName.toLowerCase()
      )
        continue;
      for (const attempt of entry.attempts) {
        if (settled(attempt)) continue;
        const { attemptId, preparedAt } = attempt;
        retained.add(attemptId);
        const { due, count } = retries.get(attemptId) ?? {
          due: preparedAt,
          count: 0,
        };
        if (due > now) continue;
        pending.push({ entry, attempt, count, due });
        // Keep only the next four lookups in memory.
        pending.sort((a, b) => a.count - b.count || a.due - b.due);
        if (pending.length > 4) pending.pop();
      }
    }
    for (const id of retries.keys()) {
      if (!retained.has(id)) retries.delete(id);
    }
    if (!pending.length) return;
    const connector = await loadConnector();
    if (
      connector?.accountId !== scope.accountId ||
      connector?.deploymentId !== scope.deploymentId
    )
      return;
    await Promise.all(
      pending.map(async ({ entry, attempt, count }) => {
        const due = now + Math.min(60_000 * 2 ** Math.min(count, 8), 3_600_000);
        retries.set(attempt.attemptId, { count: count + 1, due });
        await reconcileAttempt(connector, entry, attempt, now).catch(
          (error: unknown) => warnWrite(entry.id, error),
        );
      }),
    );
  };
}

const delta = (start?: number, end?: number | null) =>
  start != null &&
  end != null &&
  Number.isSafeInteger(start) &&
  Number.isSafeInteger(end) &&
  start > 0 &&
  end >= start
    ? end - start
    : null;

const distribution = (values: Array<number | null>) => {
  const sorted = values
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n,
    medianMs: n
      ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2
      : null,
    p95Ms: n ? sorted[Math.ceil(n * 0.95) - 1] : null,
  };
};

export function buildEntryLifecycleReport(entries: EntryLifecycle[]) {
  const rows = entries.map((entry) => {
    const { attempts, admittedAt } = entry;
    const sentOrders = attempts.filter(observedSent).length;
    const hasFill = attempts.some(
      (a) => a.fills.length > 0 || (a.order?.filledQty ?? 0) > 0,
    );
    const status = hasFill
      ? 'executed'
      : entry.finishedAt !== undefined && attempts.every(noFill)
        ? 'ended_without_execution'
        : 'unknown';
    const candidateFills = attempts
      .flatMap((attempt) => attempt.fills.map((fill) => ({ attempt, fill })))
      .sort(
        (a, b) =>
          (a.fill.exchangeTime ?? Infinity) - (b.fill.exchangeTime ?? Infinity),
      );
    const first = candidateFills[0];
    const reliableFirst =
      first &&
      attempts.every(
        (attempt) =>
          noFill(attempt) ||
          (terminal(attempt.order) &&
            attempt.fillsComplete &&
            attempt.fills.every((fill) => fill.exchangeTime !== null)),
      ) &&
      first.fill.exchangeTime !== null &&
      first.fill.exchangeTime <= first.fill.receivedAt
        ? first
        : undefined;
    const firstSent = attempts.find(observedSent)?.sentAt;
    return {
      ...entry,
      status,
      sentOrders,
      firstFill: reliableFirst?.fill ?? null,
      firstFillAttemptId: reliableFirst?.attempt.attemptId ?? null,
      latencyMs: {
        admissionToSend: delta(admittedAt, firstSent),
        sendToFirstFill: delta(
          reliableFirst?.attempt.sentAt,
          reliableFirst?.fill.exchangeTime,
        ),
        admissionToFirstFill: delta(
          admittedAt,
          reliableFirst?.fill.exchangeTime,
        ),
      },
    };
  });
  return {
    counts: {
      admittedSignals: new Set(
        entries.map((entry) =>
          JSON.stringify([
            entry.userName,
            entry.deploymentId,
            entry.accountId,
            entry.strategyRevision,
            entry.strategy,
            entry.signalId,
          ]),
        ),
      ).size,
      admissions: rows.length,
      sentOrders: rows.reduce((sum, row) => sum + row.sentOrders, 0),
      executed: rows.filter((row) => row.status === 'executed').length,
      endedWithoutExecution: rows.filter(
        (row) => row.status === 'ended_without_execution',
      ).length,
      unknown: rows.filter((row) => row.status === 'unknown').length,
    },
    latencyMs: {
      admissionToSend: distribution(
        rows.map((row) => row.latencyMs.admissionToSend),
      ),
      sendToFirstFill: distribution(
        rows.map((row) => row.latencyMs.sendToFirstFill),
      ),
      admissionToFirstFill: distribution(
        rows.map((row) => row.latencyMs.admissionToFirstFill),
      ),
    },
    rows,
  };
}

export async function readEntryLatencyReport({
  userName,
  deploymentId,
  strategy,
  accountId,
  startTime,
  endTime,
}: {
  userName: string;
  deploymentId: string;
  strategy: string;
  accountId?: string;
  startTime: number;
  endTime: number;
}) {
  if (
    !Number.isSafeInteger(startTime) ||
    !Number.isSafeInteger(endTime) ||
    startTime <= 0 ||
    endTime <= startTime ||
    endTime - startTime > entryLifecycleRetentionMs
  ) {
    throw new Error(
      'Select a positive entry latency window of at most 30 days',
    );
  }

  const entries: EntryLifecycle[] = [];
  for await (const entry of readEntryLifecycles(
    { userName, deploymentId },
    startTime,
    endTime,
  )) {
    if (
      entry.strategy === strategy &&
      (accountId === undefined || entry.accountId === accountId)
    ) {
      entries.push(entry);
    }
  }

  const capacityEvictedThrough = await entryLifecycleStorage.evictedThrough();
  const report = {
    schema: 'tradejs-entry-latency/v1' as const,
    deploymentId,
    strategy,
    accountId: accountId ?? null,
    admissionWindow: { startTime, endTime },
    coverage: {
      scope: 'retained_admissions_only' as const,
      windowStartsBeforeRetention:
        startTime < Date.now() - entryLifecycleRetentionMs,
      windowMayHaveCapacityEvictions:
        capacityEvictedThrough !== null && capacityEvictedThrough >= startTime,
    },
    storageLimits: {
      retentionMs: entryLifecycleRetentionMs,
      maxRecords: entryLifecycleMaxRecords,
      maxRecordBytes: entryLifecycleMaxRecordBytes,
    },
    ...buildEntryLifecycleReport(entries),
  };
  return { report, capacityEvictedThrough };
}
