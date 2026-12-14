import { setTimeout as wait } from 'node:timers/promises';
import type { CollectorIO, DataResource } from '@tradejs/types';

export function createCollectorTransport(
  resources: Readonly<Record<string, DataResource>>,
  maxRequests: number,
  signal: AbortSignal,
  fileBudget?: number,
) {
  let requests = 0,
    bytes = 0;
  const io: CollectorIO = {
    async *read({ resource, query, dateRange, file }) {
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
      if (r.dailyFile || file !== undefined) {
        if (
          !r.dailyFile ||
          !file ||
          !Number.isSafeInteger(file.day) ||
          file.day < 0 ||
          file.day >= Date.UTC(10000, 0, 1) ||
          file.day % 86400000 !== 0 ||
          typeof file.symbol !== 'string' ||
          !/^[A-Z0-9]{1,60}$/.test(file.symbol) ||
          !fileBudget ||
          !Number.isSafeInteger(fileBudget) ||
          fileBudget <= 0
        )
          throw Error('Invalid daily provider file');
        url.pathname +=
          '/' +
          new Date(file.day).toISOString().slice(0, 10).replaceAll('-', '/') +
          '/' +
          file.symbol +
          '.csv.gz';
      }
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
        const deadline = AbortSignal.any([
          signal,
          AbortSignal.timeout(file ? 1800000 : 15000),
        ]);
        let res = await fetch(url, {
          headers,
          signal: deadline,
          redirect: file ? 'manual' : 'error',
        }).catch(() => null);
        if (file && res && [301, 302, 303, 307, 308].includes(res.status)) {
          await res.body?.cancel();
          const location = res.headers.get('location');
          const target = location ? URL.parse(location) : null;
          if (
            !target ||
            target.protocol !== 'https:' ||
            target.port ||
            target.username ||
            target.password ||
            !r.storageHosts?.includes(target.hostname)
          )
            throw Error('Invalid provider storage redirect');
          if (requests >= maxRequests)
            throw Error('Provider request budget exhausted');
          requests++;
          // Signed storage URLs are short-lived. Never forward provider credentials.
          res = await fetch(target, {
            redirect: 'error',
            signal: deadline,
          }).catch(() => null);
        }
        if (res?.ok && res.body) {
          if (
            file &&
            (res.status !== 200 ||
              Number(res.headers.get('content-length')) > fileBudget! - bytes)
          ) {
            await res.body.cancel();
            throw Error('Partial or oversized provider file');
          }
          let size = 0;
          const reader = res.body.getReader();
          try {
            for (;;) {
              const { value: chunk, done } = await reader.read();
              if (done) break;
              bytes += chunk.byteLength;
              size += chunk.byteLength;
              if (file ? bytes > fileBudget! : size > 32 * 1024 * 1024)
                throw Error('Too large');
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
