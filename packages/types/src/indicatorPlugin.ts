import type { Candle, Indicator } from './trade';
import type { IndicatorSnapshot } from './strategyContext';

export interface IndicatorPluginComputeParams {
  candle: Candle;
  btcCandle?: Candle;
  data: Candle[];
  btcData: Candle[];
  baseResult: Partial<IndicatorSnapshot>;
}

export interface IndicatorPluginFigureRenderer {
  key: string;
  title?: string;
  type?: 'line' | 'bar';
  color?: string;
  lineWidth?: number;
  dashed?: boolean;
  constant?: number;
}

export interface IndicatorPluginRenderer {
  /** Resolve the plotted fields at candle close from a project-owned input. */
  provider?: IndicatorProviderSource;
  indicatorName?: string;
  shortName?: string;
  paneId?: string;
  minHeight?: number;
  figures: IndicatorPluginFigureRenderer[];
}

export interface IndicatorProviderSource {
  dataset: string;
  titleParams: readonly string[];
  sourceTime?: string;
  metrics: readonly { key: string; label: string; unit: string }[];
}

export interface IndicatorProviderSeries {
  title: string;
  points: Record<
    number,
    {
      status: import('./dataProviders').DataStatus;
      reason?: string;
      values: Record<string, number | null>;
      sourceAt?: number;
    }
  >;
}

/** Shared by lines of the same candle-only calculation. State belongs to one controller. */
export interface IndicatorPluginStream {
  /** Stable, versioned ID for restoring a bounded checkpoint. */
  id: string;
  create: (checkpoint?: string) => {
    next: (candle: Candle) => Readonly<Record<string, number | null>>;
    checkpoint: () => string;
  };
}

export interface IndicatorPluginEntry {
  /** Defaults to the chart switch for compatibility with existing plugins. */
  aiEnabled?: boolean;
  /** When supplied, the controller advances this stream once for all its lines. */
  stream?: IndicatorPluginStream;
  aiFeatures?: readonly import('./aiFeatures').AiFeatureDefinition[];
  indicator: Indicator;
  historyKey?: string;
  compute?: (params: IndicatorPluginComputeParams) => number | null | undefined;
  renderer?: IndicatorPluginRenderer;
}

export interface IndicatorPluginDefinition {
  indicatorEntries: IndicatorPluginEntry[];
}
