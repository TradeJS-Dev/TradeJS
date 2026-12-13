import { setTimeout as wait } from 'node:timers/promises';
import type { CollectorIO, DataResource } from '@tradejs/types';

export function createCollectorTransport(
  resources: Readonly<Record<string, DataResource>>,
  maxRequests: number,
  signal: AbortSignal,
) {
  let requests = 0,
    bytes = 0;
  const io: CollectorIO = {
    async *read({ resource, query, dateRange }) {
      const r = Object.hasOwn(resources, resource)
        ? resources[resource]
        : undefined;
      if (!r) throw Error('Unknown provider resource');
      const url = new URL(r.url);
      if (
        url.protocol !== 'https:' ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw Error('Invalid provider endpoint');
      if (r.dateRangePath || dateRange !== undefined) {
        if (
          !r.dateRangePath ||
          !dateRange ||
          !Number.isSafeInteger(dateRange.from) ||
          !Number.isSafeInteger(dateRange.to) ||
          dateRange.from < 0 ||
          dateRange.from >= dateRange.to ||
          dateRange.to > Date.UTC(10000, 0, 1)
        )
          throw Error('Invalid provider date range');
        const day = (t: number) => new Date(t).toISOString().slice(0, 10);
        url.pathname += '/' + day(dateRange.from) + '/' + day(dateRange.to - 1);
      }
      for (const [name, value] of Object.entries(query)) {
        if (typeof value !== 'string') throw Error('Invalid provider query');
        url.searchParams.set(name, value);
      }
      const headers = new Headers();
      if (r.auth) {
        if (!/^TRADEJS_DATA_[A-Z0-9_]+$/.test(r.auth.env))
          throw Error('Invalid credential reference');
        const token = process.env[r.auth.env];
        if (!token) throw Error('Missing provider credential');
        headers.set(r.auth.header, (r.auth.prefix ?? '') + token);
      }
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        if (requests >= maxRequests)
          throw Error('Provider request budget exhausted');
        requests++;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
        const res = await fetch(url, {
          headers,
          signal: deadline,
          redirect: 'error',
        }).catch(() => null);
        if (res?.ok && res.body) {
          let size = 0;
          const reader = res.body.getReader();
          try {
            for (;;) {
              const { value: chunk, done } = await reader.read();
              if (done) break;
              bytes += chunk.byteLength;
              size += chunk.byteLength;
              if (size > 32 * 1024 * 1024) throw Error('Too large');
              yield chunk;
            }
          } catch {
            throw Error('Incomplete or oversized provider response');
          } finally {
            await reader.cancel().catch(() => undefined);
          }
          return;
        }
        await res?.body?.cancel();
        const status = res?.status ?? 0;
        if (attempt >= 2 || (status && status !== 429 && status < 500))
          throw Error('Provider HTTP error ' + status);
        const retry = res?.headers.get('Retry-After');
        const delay = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : 250 * 2 ** attempt;
        if (!Number.isFinite(delay) || delay > 30000 || requests >= maxRequests)
          throw Error('Provider unavailable or quota exhausted');
        await wait(Math.max(0, delay), undefined, { signal });
      }
    },
  };
  return { io, usage: () => ({ requests, bytes }) };
}
