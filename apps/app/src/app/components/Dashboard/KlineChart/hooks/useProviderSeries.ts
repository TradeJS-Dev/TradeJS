import { useEffect, useMemo, useState } from 'react';
import type { Chart, Crosshair, IndicatorTooltipData } from 'klinecharts';
import { intervalToMs } from '@tradejs/core/data';
import type {
  IndicatorProviderSeries,
  IndicatorProviderSource,
  KlineChartData,
} from '@tradejs/types';
import type { UIFilters } from '#app/types/ui';

type Series = IndicatorProviderSeries | 'unavailable' | 'unconfigured';
type Result = Record<string, Series>;

// Keep observations out of the shared OHLC store and IndexedDB. A backtest,
// a live chart and a replay can all show the same symbol at the same time.
export function useProviderSeries(
  chart: Pick<
    Chart,
    'getVisibleRange' | 'subscribeAction' | 'unsubscribeAction'
  > | null,
  data: KlineChartData,
  filters: UIFilters,
  ids: string[],
) {
  const [window, setWindow] = useState<{
    from: number;
    to: number;
    now: number;
  }>();
  const [response, setResponse] = useState<{ key: string; results: Result }>();
  const enabled = !!chart && ids.length > 0;
  const { symbol, interval, backtestId, backtestStrategy } = filters;
  const width = enabled ? intervalToMs(interval) : 0;
  const lastOpen = data.at(-1)?.timestamp;
  useEffect(() => {
    if (!chart || !enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let now = Date.now();
    const update = () => {
      const { from, to } = chart.getVisibleRange();
      const start = Math.max(0, Math.floor(from / 64) * 64 - 64);
      const end = Math.ceil(to / 64) * 64 + 64;
      const time = now;
      setWindow((prev) =>
        prev?.from === start && prev.to === end && prev.now === time
          ? prev
          : { from: start, to: end, now: time },
      );
    };
    const refresh = () => {
      now = Date.now();
      update();
      if (lastOpen !== undefined && lastOpen + width > now && !backtestId) {
        timer = setTimeout(
          refresh,
          Math.min(lastOpen + width - now + 100, 2_147_483_647),
        );
      }
    };
    refresh();
    chart.subscribeAction('onVisibleRangeChange', update);
    return () => {
      clearTimeout(timer);
      chart.unsubscribeAction('onVisibleRangeChange', update);
    };
  }, [chart, enabled, lastOpen, width, backtestId, data.length]);
  const end = Math.min(window?.to ?? 0, data.length);
  const timestamps =
    enabled && window
      ? data
          .slice(Math.max(window.from, end - 2048), end)
          .map((c) => c.timestamp)
          .filter((t) => t + width <= window.now)
      : [];
  const key =
    timestamps.length && (!backtestId || backtestStrategy)
      ? JSON.stringify({
          symbol,
          interval,
          timestamps,
          ids,
          ...(backtestId
            ? { backtest: { name: backtestId, strategy: backtestStrategy } }
            : {}),
        })
      : '';
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    const load = async () => {
      const { ids: requested, ...params } = JSON.parse(key);
      const results: Result = {};
      for (const id of requested) {
        try {
          const r = await fetch('/api/indicators/series', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...params, id }),
            signal: controller.signal,
          });
          results[id] = r.ok
            ? await r.json()
            : r.status === 404
              ? 'unconfigured'
              : 'unavailable';
        } catch {
          if (controller.signal.aborted) return;
          results[id] = 'unavailable';
        }
      }
      if (!controller.signal.aborted) setResponse({ key, results });
    };
    const timer = setTimeout(() => void load(), 80);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key]);
  const empty = useMemo((): Result | undefined => {
    if (!enabled || key || !window) return;
    return Object.fromEntries(
      ids.map((id) => [
        id,
        backtestId && !backtestStrategy
          ? 'unconfigured'
          : { title: '', points: {} },
      ]),
    );
  }, [enabled, key, window, ids, backtestId, backtestStrategy]);
  return response?.key === key ? response.results : empty;
}

/** A gap is an empty point. Only numeric observations may reach the plot. */
export function providerPlot(series?: Series) {
  const result: Record<number, Record<string, number>> = {};
  if (typeof series !== 'object') return result;
  for (const [time, point] of Object.entries(series.points)) {
    const values: Record<string, number> = {};
    if (point.status === 'available' || point.status === 'partial') {
      for (const [field, value] of Object.entries(point.values)) {
        if (typeof value === 'number' && Number.isFinite(value))
          values[field] = value;
      }
    }
    result[Number(time)] = values;
  }
  return result;
}

export function providerTooltip(
  name: string,
  source: IndicatorProviderSource,
  series?: Series,
) {
  return ({
    crosshair,
    bounding,
  }: {
    crosshair: Crosshair;
    bounding: { width: number };
  }): IndicatorTooltipData => {
    const stamp = crosshair.kLineData?.timestamp ?? crosshair.timestamp;
    const data = typeof series === 'object' ? series : undefined;
    const point = stamp === undefined ? undefined : data?.points[stamp];
    const legends = [];
    if (point && (point.status === 'available' || point.status === 'partial')) {
      for (const metric of source.metrics) {
        const n = point.values[metric.key];
        legends.push({
          title: metric.label + ' ',
          value: n == null ? '—' : Number(n.toFixed(3)) + metric.unit,
        });
      }
      if (point.sourceAt != null)
        legends.push({
          title: 'UTC ',
          value: new Date(point.sourceAt)
            .toISOString()
            .slice(5, 19)
            .replace('T', ' '),
        });
    } else {
      const reason =
        point?.reason?.replaceAll('_', ' ') ??
        point?.status ??
        (!series
          ? 'Loading…'
          : series === 'unconfigured'
            ? 'No matching archive'
            : series === 'unavailable'
              ? 'Archive unavailable'
              : 'No closed candle');
      legends.push({ title: '', value: reason });
    }
    const title = data?.title || '';
    const maxLength = Math.max(
      12,
      Math.floor((bounding.width - 24) / 6) - name.length - 3,
    );
    const suffix = title.lastIndexOf(' · ');
    const tail =
      suffix >= 0 && title.length - suffix <= 8
        ? title.slice(suffix)
        : title.slice(-8);
    const caption =
      title.length > maxLength
        ? title.slice(0, maxLength - tail.length - 1).trimEnd() + '…' + tail
        : title;
    return {
      name,
      calcParamsText: caption ? ' · ' + caption : '',
      legends,
      features: [],
    };
  };
}
