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

export interface IndicatorPluginEntry {
  aiFeatures?: readonly import('./aiFeatures').AiFeatureDefinition[];
  indicator: Indicator;
  historyKey?: string;
  compute?: (params: IndicatorPluginComputeParams) => number | null | undefined;
  renderer?: IndicatorPluginRenderer;
}

export interface IndicatorPluginDefinition {
  indicatorEntries: IndicatorPluginEntry[];
}
