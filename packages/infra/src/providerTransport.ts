import { setTimeout as wait } from 'node:timers/promises';
import type { CollectorIO, DataResource } from '@tradejs/types';

// Error bodies may echo credentials. Only pass known codes and normalized timestamps.
async function checkedFailure(res: Response) {
  const reader = res.body?.getReader();
  if (!reader) return;
  let message = '';
  try {
    const decoder = new TextDecoder();
    while (message.length <= 8192) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value.length > 8192) return;
      message += decoder.decode(part.value, { stream: true });
    }
    const error = JSON.parse(message)?.error;
    if (error?.code === 'credits_exhausted') {
      const reset = Date.parse(error.resets_at);
      return (
        'credits_exhausted' +
        (Number.isFinite(reset)
          ? ' until ' + new Date(reset).toISOString()
          : '')
      );
    }
    if (res.status === 422) {
      const code = error?.code;
      return [
        'no_data',
        'invalid_parameter',
        'unsupported_kind',
        'validation_error',
        'invalid_identifier',
        'series_unavailable',
        'not_found',
      ].includes(code)
        ? code
        : 'unprocessable_series';
    }
  } catch {
    // The HTTP status still controls retry policy.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function createCollectorTransport(
  resources: Readonly<Record<string, DataResource>>,
  maxRequests: number,
  signal: AbortSignal,
  fileBudget?: number,
) {
  let requests = 0,
    bytes = 0;
  const limits: Record<string, string> = {};
  const io: CollectorIO = {
    supportsPathId: true,
    async *read({ resource, query, pathId, dateRange, file, deadlineAt }) {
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
      if (r.url.includes('{id}') || pathId !== undefined) {
        const parts = url.pathname.split('/');
        const slot = encodeURIComponent('{id}');
        const index = parts.indexOf(slot);
        if (
          r.dateRangePath ||
          r.dailyFile ||
          r.url.split('{id}').length !== 2 ||
          !r.url.split('/').includes('{id}') ||
          /%7[bd]|[\t\n\r]/i.test(r.url) ||
          index < 0 ||
          parts.lastIndexOf(slot) !== index ||
          typeof pathId !== 'string' ||
          !/^[A-Za-z0-9_-]{1,200}$/.test(pathId)
        )
          throw Error('Invalid provider path identifier');
        parts[index] = pathId;
        url.pathname = parts.join('/');
      }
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
        if (
          deadlineAt !== undefined &&
          (!Number.isSafeInteger(deadlineAt) || Date.now() >= deadlineAt)
        )
          throw Error('Provider collection window closed');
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
        if (res) {
          for (const name of [
            'X-RateLimit-Limit',
            'X-RateLimit-Remaining',
            'X-Quota-Limit',
            'X-Quota-Remaining',
            'X-RateLimit-Reset',
            'API-KEY-MAX-LIMIT',
            'API-KEY-USE-LIMIT',
          ]) {
            const value = res.headers.get(name);
            if (value && /^(?:[0-9]{1,16}|unlimited)$/.test(value))
              limits[name] = value;
          }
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
        if (res && (res.status === 429 || res.status === 422)) {
          const reason = await checkedFailure(res);
          if (reason)
            throw Error('Provider HTTP error ' + res.status + ' ' + reason);
        } else await res?.body?.cancel();
        const status = res?.status ?? 0;
        if (attempt >= 2 || (status && status !== 429 && status < 500))
          throw Error('Provider HTTP error ' + status);
        const retry = res?.headers.get('Retry-After');
        const delay = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Date.parse(retry) - Date.now()
          : 250 * 2 ** attempt;
        if (
          !Number.isFinite(delay) ||
          delay > 30000 ||
          requests >= maxRequests ||
          (deadlineAt !== undefined && Date.now() + delay >= deadlineAt)
        )
          throw Error('Provider unavailable or quota exhausted');
        await wait(Math.max(0, delay), undefined, { signal });
      }
    },
  };
  return {
    io,
    usage: () => ({
      requests,
      bytes,
      ...(Object.keys(limits).length ? { limits: { ...limits } } : {}),
    }),
  };
}
