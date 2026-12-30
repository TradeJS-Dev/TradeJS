import type {
  Candle,
  IndicatorPluginEntry,
  IndicatorPluginComputeParams,
  IndicatorPluginStream,
} from '@tradejs/types';
import type { IndicatorsControllerCheckpointState } from './indicatorControllerContracts';

type Values = Record<string, number | null>;
type Stream = {
  definition: IndicatorPluginStream;
  keys: string[];
  state: ReturnType<IndicatorPluginStream['create']>;
};

export function createIndicatorPluginRunner(
  entries: IndicatorPluginEntry[],
  restored?: IndicatorsControllerCheckpointState,
) {
  const streams = new Map<string, Stream>();
  const callbacks: {
    key: string;
    compute: NonNullable<IndicatorPluginEntry['compute']>;
  }[] = [];
  const keys: string[] = [];
  for (const entry of entries) {
    const key = entry.historyKey || entry.indicator.id;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new Error('Invalid indicator history key: ' + key);
    if (entry.stream) {
      const definition = entry.stream;
      let group = streams.get(definition.id);
      if (!group) {
        const checkpoint = restored?.pluginCheckpoints?.[definition.id];
        const state = definition.create(checkpoint);
        // Older checkpoints have only the bounded seed candles.
        if (checkpoint === undefined && restored)
          for (const candle of restored.rawCoinCandles) state.next(candle);
        group = { definition, keys: [], state };
        streams.set(definition.id, group);
      } else if (group.definition !== definition) {
        throw new Error('Duplicate indicator stream: ' + definition.id);
      }
      group.keys.push(key);
    } else if (entry.compute) {
      callbacks.push({ key, compute: entry.compute });
    } else continue;
    keys.push(key);
  }
  if (!keys.length) return undefined;
  const current: Values = Object.fromEntries(
    keys.map((key) => [key, restored?.pluginIndicators?.[key] ?? null]),
  );
  const groups = [...streams.values()];
  const warned = new Set<string>();
  const warn = (key: string, error: unknown) => {
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(`Indicator plugin "${key}" compute failed: ${String(error)}`);
  };
  return {
    keys,
    needsBase: callbacks.length > 0,
    advance(
      candle: Candle,
      push: (key: string, value: number) => void,
      params?: IndicatorPluginComputeParams,
    ) {
      for (const { state, keys, definition } of groups) {
        try {
          const values = state.next(candle);
          for (const key of keys) {
            const value = values[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              current[key] = value;
              push(key, value);
            } else current[key] = null;
          }
        } catch (error) {
          for (const key of keys) current[key] = null;
          warn(definition.id, error);
        }
      }
      if (params)
        for (const { compute, key } of callbacks) {
          current[key] = null;
          try {
            const value = compute(params);
            if (typeof value === 'number' && Number.isFinite(value)) {
              current[key] = value;
              push(key, value);
            }
          } catch (error) {
            warn(key, error);
          }
        }
    },
    capture: () => ({ ...current }),
    checkpoint: () => ({
      pluginIndicators: { ...current },
      pluginCheckpoints: Object.fromEntries(
        groups.map(({ definition, state }) => [
          definition.id,
          state.checkpoint(),
        ]),
      ),
    }),
  };
}
