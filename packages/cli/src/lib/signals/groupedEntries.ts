import type { GroupedEntry, Signal } from '@tradejs/types';

interface Pending {
  offer: GroupedEntry;
  finish: (outcome?: string | Signal) => Promise<void>;
}
export function collectGroupedEntries() {
  const groups = new Map<string, Pending[]>();
  let closed = false;
  return {
    add(key: string, pending: Pending) {
      if (closed) throw Error('Closed signal batch');
      const group = groups.get(key) ?? [];
      group.push(pending);
      groups.set(key, group);
    },
    async flush(
      load: () => Promise<{ breadthPct: number; btcHour: number }>,
      valid: () => boolean,
    ) {
      if (closed) throw Error('Closed signal batch');
      closed = true;
      let snapshot: Awaited<ReturnType<typeof load>> | undefined;
      try {
        if (valid() && [...groups.values()].some((xs) => xs.length >= 2))
          snapshot = await load();
      } finally {
        for (const entries of groups.values()) {
          const count = new Set(entries.map((x) => x.offer.symbol)).size;
          for (const { offer, finish } of entries) {
            const share =
              snapshot && count >= 2 && count === entries.length && valid()
                ? offer.select({ count, ...snapshot })
                : null;
            if (
              share !== null &&
              share > 0 &&
              share < 1 &&
              Number.isFinite(share)
            ) {
              await finish(await offer.submit(share));
            } else await finish();
          }
        }
      }
    },
  };
}
