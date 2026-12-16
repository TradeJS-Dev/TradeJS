import {
  BuildStrategySignalDraft,
  BuildStrategySignalParams,
  Connector,
  Direction,
  KlineChartData,
  Signal,
  StrategyDecision,
  StrategyAPI,
  StrategyAPIExitParams,
  StrategyAPIEntryParams,
  StrategyAPIProtectParams,
  StrategyEntrySignalContext,
  StrategyEntryOrderPlan,
  StrategyEntryRuntimeOptions,
  StrategyIndicatorsState,
  StrategyIndicatorsContext,
  StrategyDecisionPriceContext,
  IndicatorsHistorySnapshot,
  StrategyLastTradeControllerParams,
  StrategyRuntimeAiOptions,
  StrategyRuntimeMlOptions,
  StrategySharedReplayStateGetter,
  BaseStrategyContextSnapshot,
  BaseGateFeatureConfirmation,
  BaseGateFeatureConflict,
  BaseGateFeatureEntryLocation,
  BaseGateFeatureScoreKey,
  StrategySignalPriceParams,
} from '@tradejs/types';
import { calculateRiskRatio, getDirectionalTpSlPrices } from './market';
import {
  createStateBackedLastTradeController,
  createStrategyStateControllerFactory,
  resolveLastTradeControllerParams,
} from './state';
import { IdGenerator, uuid } from '../uuid';
import { createClosedCandlesReader } from './closedCandles';

type AiRuntimeConfigLike = {
  AI_ENABLED?: boolean;
  AI_MODE?: StrategyRuntimeAiOptions['mode'];
  MIN_AI_QUALITY?: number;
  AI_REPLAY_ANALYSES?: StrategyRuntimeAiOptions['replayAnalyses'];
};

type MlRuntimeConfigLike = {
  ML_ENABLED?: boolean;
  ML_THRESHOLD?: number;
};

const COMPACT_MTF_CANDLE_LIMIT = 3;

type RecordLike = Record<string, unknown>;

const isRecordLike = (value: unknown): value is RecordLike =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const asFiniteNumberOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

const asStringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim().length > 0 ? value : null;

const SIGNAL_STRUCTURE_ZONES = [
  'srZones',
  'liquidityZones',
  'liquidityTails',
  'structureZones',
] as const satisfies readonly (keyof BaseStrategyContextSnapshot['structure'])[];

const SIGNAL_TAIL_ZONES = [
  'activeCount',
  'nearestBuyPressure',
  'nearestSellPressure',
  'activeRetestDirection',
] as const satisfies readonly (keyof NonNullable<
  BaseStrategyContextSnapshot['structure']['liquidityTails']
>)[];

const cloneSignalPayloadDataProperties = (
  value: unknown,
  seen = new WeakMap<object, unknown>(),
  materialize?: readonly string[],
): unknown => {
  if (Array.isArray(value)) {
    return value.map((item) => cloneSignalPayloadDataProperties(item, seen));
  }

  if (!value || typeof value !== 'object') {
    return value;
  }

  const objectValue = value as Record<string, unknown>;
  const cached = seen.get(objectValue);
  if (cached) {
    return cached;
  }

  const clone: Record<string, unknown> = {};
  seen.set(objectValue, clone);

  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(objectValue),
  )) {
    if (!descriptor.enumerable) continue;
    if (
      !('value' in descriptor) &&
      !(descriptor.get && materialize?.includes(key))
    )
      continue;
    const tailZones =
      materialize === SIGNAL_STRUCTURE_ZONES && key === 'liquidityTails';
    clone[key] = cloneSignalPayloadDataProperties(
      'value' in descriptor ? descriptor.value : objectValue[key],
      seen,
      tailZones ? SIGNAL_TAIL_ZONES : undefined,
    );
  }

  return clone;
};

const copyEnumerableDataPropertiesExcept = (
  value: Record<string, unknown>,
  excludedKeys: ReadonlySet<string>,
): Record<string, unknown> => {
  const clone: Record<string, unknown> = {};

  for (const [key, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(value),
  )) {
    if (
      excludedKeys.has(key) ||
      !descriptor.enumerable ||
      !('value' in descriptor)
    ) {
      continue;
    }

    clone[key] = descriptor.value;
  }

  return clone;
};

const cloneCompactArrayTail = (
  value: unknown,
  limit = COMPACT_MTF_CANDLE_LIMIT,
): BaseStrategyContextSnapshot['mtf']['candles']['m15'] =>
  (Array.isArray(value)
    ? cloneSignalPayloadDataProperties(value.slice(-limit))
    : []) as BaseStrategyContextSnapshot['mtf']['candles']['m15'];

const cloneCompactMtfContext = (
  baseContext: BaseStrategyContextSnapshot,
): BaseStrategyContextSnapshot['mtf'] | undefined => {
  const descriptor = Object.getOwnPropertyDescriptor(baseContext, 'mtf');
  const mtf =
    descriptor && 'get' in descriptor && typeof descriptor.get === 'function'
      ? descriptor.get.call(baseContext)
      : descriptor && 'value' in descriptor
        ? descriptor.value
        : undefined;

  if (!isRecordLike(mtf)) {
    return undefined;
  }

  const candles = isRecordLike(mtf.candles) ? mtf.candles : {};
  const benchmarkCandles = isRecordLike(mtf.benchmarkCandles)
    ? mtf.benchmarkCandles
    : {};

  return {
    compact: true,
    candles: {
      m15: cloneCompactArrayTail(candles.m15),
      h1: cloneCompactArrayTail(candles.h1),
      h4: cloneCompactArrayTail(candles.h4),
      d1: cloneCompactArrayTail(candles.d1),
    },
    benchmarkCandles: {
      m15: cloneCompactArrayTail(benchmarkCandles.m15),
      h1: cloneCompactArrayTail(benchmarkCandles.h1),
      h4: cloneCompactArrayTail(benchmarkCandles.h4),
      d1: cloneCompactArrayTail(benchmarkCandles.d1),
    },
    ...(isRecordLike(mtf.summary)
      ? { summary: cloneSignalPayloadDataProperties(mtf.summary) as any }
      : {}),
  };
};

const toRankBucket = (
  value: number | null,
): 'low' | 'normal' | 'high' | 'extreme' | 'unknown' => {
  if (value == null) return 'unknown';
  if (value >= 95) return 'extreme';
  if (value >= 80) return 'high';
  if (value <= 20) return 'low';
  return 'normal';
};

const toVenueSpreadSeverity = (
  value: number | null,
): 'normal' | 'elevated' | 'wide' | 'unknown' => {
  if (value == null) return 'unknown';
  const abs = Math.abs(value);
  if (abs >= 2) return 'wide';
  if (abs >= 1) return 'elevated';
  return 'normal';
};

const toDirectionalAlignment = ({
  direction,
  bullValue,
  bearValue,
  value,
}: {
  direction: Direction | null;
  bullValue: string;
  bearValue: string;
  value: string | null;
}): boolean | null => {
  if (!direction || !value) return null;
  return direction === 'LONG' ? value === bullValue : value === bearValue;
};

const toMtfAlignmentForDirection = ({
  direction,
  mtfAlignment,
}: {
  direction: Direction | null;
  mtfAlignment: string | null;
}): 'aligned' | 'against' | 'mixed' | 'neutral' | 'unknown' => {
  if (!direction || !mtfAlignment || mtfAlignment === 'unknown') {
    return 'unknown';
  }
  if (mtfAlignment === 'mixed') return 'mixed';
  if (mtfAlignment === 'neutral') return 'neutral';
  if (direction === 'LONG') {
    return mtfAlignment === 'aligned_bull'
      ? 'aligned'
      : mtfAlignment === 'aligned_bear'
        ? 'against'
        : 'unknown';
  }
  return mtfAlignment === 'aligned_bear'
    ? 'aligned'
    : mtfAlignment === 'aligned_bull'
      ? 'against'
      : 'unknown';
};

const toRelativeStrengthBucket = ({
  direction,
  value,
}: {
  direction: Direction | null;
  value: number | null;
}):
  | 'strong_against'
  | 'mild_against'
  | 'neutral'
  | 'mild_with'
  | 'strong_with'
  | 'unknown' => {
  if (!direction || value == null) return 'unknown';
  const signed = direction === 'LONG' ? value : -value;
  if (signed <= -3) return 'strong_against';
  if (signed < -1) return 'mild_against';
  if (signed >= 3) return 'strong_with';
  if (signed > 1) return 'mild_with';
  return 'neutral';
};

const toPressureBias = (value: number | null) =>
  value == null
    ? 'unknown'
    : value >= 0.55
      ? 'bull'
      : value <= 0.45
        ? 'bear'
        : 'neutral';

const toBiasAligned = ({
  direction,
  bias,
}: {
  direction: Direction | null;
  bias: 'bull' | 'bear' | 'neutral' | 'unknown';
}) =>
  direction == null || bias === 'unknown' || bias === 'neutral'
    ? null
    : direction === 'LONG'
      ? bias === 'bull'
      : bias === 'bear';

const clampScore = (value: number): number =>
  Math.max(0, Math.min(100, Math.round(value)));

const scoreEvidence = (
  evidence: Array<boolean | null | undefined>,
): number | null => {
  const known = evidence.filter((item) => typeof item === 'boolean');
  if (known.length === 0) return null;

  const positives = known.filter(Boolean).length;
  const negatives = known.length - positives;
  return clampScore(50 + positives * 12 - negatives * 15);
};

const averageScores = (scores: Array<number | null | undefined>) => {
  const known = scores.filter(
    (score): score is number =>
      typeof score === 'number' && Number.isFinite(score),
  );
  if (known.length === 0) return null;
  return clampScore(
    known.reduce((sum, score) => sum + score, 0) / known.length,
  );
};

const pushWhen = <T>(items: T[], condition: boolean, item: T) => {
  if (condition) {
    items.push(item);
  }
};

const HYPERLIQUID_WHALE_GATE_MIN_NOTIONAL_USD = 50_000;

export const buildBaseContextGateFeatures = ({
  baseContext,
  direction,
  prices,
}: {
  baseContext: BaseStrategyContextSnapshot;
  direction: Direction | null;
  prices?: StrategySignalPriceParams | null;
}): NonNullable<BaseStrategyContextSnapshot['gateFeatures']> => {
  const mtfSummary = baseContext.mtf?.summary;
  const mtfAlignmentForDirection = toMtfAlignmentForDirection({
    direction,
    mtfAlignment: mtfSummary?.mtfAlignment ?? null,
  });
  const volatility = baseContext.regime?.volatility;
  const volatilityPercentiles = volatility?.percentiles;
  const localRange = baseContext.structure?.localRange;
  const liquidity = baseContext.structure?.liquidity;
  const volume = baseContext.participation?.volume;
  const delta = baseContext.participation?.delta;
  const tradeFlow = baseContext.participation?.tradeFlow;
  const hyperliquidWhales = baseContext.participation?.hyperliquidWhales;
  const volumeStructure = baseContext.participation?.volumeStructure;
  const relative = baseContext.relative?.benchmark;
  const marketBreadth = baseContext.relative?.marketBreadth;
  const cmcGlobal = baseContext.relative?.cmcGlobal;
  const cmcReferenceAssets = baseContext.relative?.cmcReferenceAssets;
  const cmcExchangeLiquidity = baseContext.relative?.cmcExchangeLiquidity;
  const cmcFearGreed = baseContext.relative?.cmcFearGreed;
  const cmcIndexes = baseContext.relative?.cmcIndexes;
  const targetVsBtc = baseContext.relative?.targetVsBtc;
  const targetVsEth = baseContext.relative?.targetVsEth;
  const btcAltRegime = baseContext.relative?.btcAltRegime;
  const referenceTradeFlow = baseContext.relative?.referenceTradeFlow;
  const execution = baseContext.relative?.execution;
  const primaryReferenceSymbol = referenceTradeFlow?.primaryReferenceSymbol;
  const primaryReferenceTradeFlow =
    primaryReferenceSymbol != null
      ? referenceTradeFlow?.tradeFlowBySymbol?.[primaryReferenceSymbol]
      : undefined;
  const atrPctRankBucket = toRankBucket(
    asFiniteNumberOrNull(volatilityPercentiles?.atrPctRank100),
  );
  const bbWidthRankBucket = toRankBucket(
    asFiniteNumberOrNull(volatilityPercentiles?.bbWidthRank100),
  );
  const atrPctZScore = asFiniteNumberOrNull(volatility?.atrPctZScore);
  const breakoutState = localRange?.breakoutState ?? 'unknown';
  const rangePosition20 = asFiniteNumberOrNull(localRange?.rangePosition20);
  const breakoutWithDirection = toDirectionalAlignment({
    direction,
    bullValue: 'above_high_level',
    bearValue: 'below_low_level',
    value: breakoutState,
  });
  const failedBreakoutForDirection = toDirectionalAlignment({
    direction,
    bullValue: 'failed_low_breakout',
    bearValue: 'failed_high_breakout',
    value: breakoutState,
  });
  const liquiditySweepForDirection =
    !liquidity || direction == null
      ? null
      : direction === 'LONG'
        ? liquidity?.sweepState === 'swept_low'
        : liquidity?.sweepState === 'swept_high';
  const nearPointOfControl =
    baseContext.participation?.priceVolumeProfile?.nearPointOfControl ?? null;
  const volumeRel20 = asFiniteNumberOrNull(volume?.volumeRel20);
  const buyPressurePct = asFiniteNumberOrNull(delta?.buyPressurePct);
  const tradeFlowBuyPressurePct = asFiniteNumberOrNull(
    tradeFlow?.buyPressurePct,
  );
  const referenceTradeFlowBuyPressurePct = asFiniteNumberOrNull(
    primaryReferenceTradeFlow?.buyPressurePct,
  );
  const rawHyperliquidWhaleBuySharePct = asFiniteNumberOrNull(
    hyperliquidWhales?.buySharePct,
  );
  const hyperliquidWhaleCoverageSufficient =
    typeof hyperliquidWhales?.coverageSufficient === 'boolean'
      ? hyperliquidWhales.coverageSufficient
      : null;
  const hyperliquidWhaleBuySharePct =
    hyperliquidWhaleCoverageSufficient === true
      ? rawHyperliquidWhaleBuySharePct
      : null;
  const hyperliquidWhaleNotionalUsd =
    hyperliquidWhaleCoverageSufficient === true
      ? (asFiniteNumberOrNull(hyperliquidWhales?.buyNotionalUsd) ?? 0) +
        (asFiniteNumberOrNull(hyperliquidWhales?.sellNotionalUsd) ?? 0)
      : null;
  const hyperliquidWhaleSufficientActivity =
    hyperliquidWhales == null ||
    hyperliquidWhales.stale ||
    hyperliquidWhaleCoverageSufficient !== true
      ? null
      : (hyperliquidWhaleNotionalUsd ?? 0) >=
        HYPERLIQUID_WHALE_GATE_MIN_NOTIONAL_USD;
  const deltaDivergenceVsPrice = asStringOrNull(delta?.deltaDivergenceVsPrice);
  const deltaBias =
    deltaDivergenceVsPrice === 'bullish' || deltaDivergenceVsPrice === 'bearish'
      ? deltaDivergenceVsPrice === 'bullish'
        ? 'bull'
        : 'bear'
      : toPressureBias(buyPressurePct);
  const tradeFlowBias = tradeFlow?.stale
    ? 'unknown'
    : toPressureBias(tradeFlowBuyPressurePct);
  const referenceTradeFlowBias = primaryReferenceTradeFlow?.stale
    ? 'unknown'
    : toPressureBias(referenceTradeFlowBuyPressurePct);
  const hyperliquidWhaleFlowBias =
    hyperliquidWhaleSufficientActivity !== true
      ? 'unknown'
      : toPressureBias(hyperliquidWhaleBuySharePct);
  const deltaAligned = toBiasAligned({ direction, bias: deltaBias });
  const tradeFlowAligned = toBiasAligned({
    direction,
    bias: tradeFlowBias,
  });
  const referenceTradeFlowAligned = toBiasAligned({
    direction,
    bias: referenceTradeFlowBias,
  });
  const hyperliquidWhaleFlowAligned = toBiasAligned({
    direction,
    bias: hyperliquidWhaleFlowBias,
  });
  const benchmarkTrendAlignment = relative?.trendAlignment ?? 'unknown';
  const relativeStrength1h = asFiniteNumberOrNull(relative?.relativeStrength1h);
  const relativeStrengthBucket = toRelativeStrengthBucket({
    direction,
    value: relativeStrength1h,
  });
  const benchmarkAligned =
    benchmarkTrendAlignment === 'against_benchmark'
      ? false
      : toDirectionalAlignment({
          direction,
          bullValue: 'aligned_bull',
          bearValue: 'aligned_bear',
          value: benchmarkTrendAlignment,
        });
  const totalUpVolumeShare = asFiniteNumberOrNull(
    volumeStructure?.totalUpVolumeShare,
  );
  const totalDownVolumeShare = asFiniteNumberOrNull(
    volumeStructure?.totalDownVolumeShare,
  );
  const directionalVolumeShare =
    direction === 'LONG'
      ? totalUpVolumeShare
      : direction === 'SHORT'
        ? totalDownVolumeShare
        : null;
  const volumeStructureAligned =
    directionalVolumeShare == null ? null : directionalVolumeShare >= 0.5;
  const marketBreadthReturn = asFiniteNumberOrNull(
    marketBreadth?.equalWeightedReturn,
  );
  const marketBreadthAligned =
    direction == null || marketBreadthReturn == null || marketBreadth?.stale
      ? null
      : direction === 'LONG'
        ? marketBreadthReturn >= 0
        : marketBreadthReturn <= 0;
  const cmcAltLiquidityRegime = cmcGlobal?.altLiquidityRegime ?? 'unknown';
  const cmcAltLiquidityStale =
    typeof cmcGlobal?.stale === 'boolean' ? cmcGlobal.stale : null;
  const cmcAltLiquidityAligned =
    direction == null ||
    cmcAltLiquidityStale === true ||
    cmcAltLiquidityRegime === 'unknown' ||
    cmcAltLiquidityRegime === 'neutral'
      ? null
      : direction === 'LONG'
        ? cmcAltLiquidityRegime === 'alt_friendly'
        : cmcAltLiquidityRegime === 'btc_favored' ||
          cmcAltLiquidityRegime === 'risk_off';
  const cmcEthBtcReferenceRegime =
    cmcReferenceAssets?.referenceLiquidityRegime ?? 'unknown';
  const cmcEthBtcStale =
    typeof cmcReferenceAssets?.stale === 'boolean'
      ? cmcReferenceAssets.stale
      : null;
  const cmcEthBtcAligned =
    direction == null ||
    cmcEthBtcStale === true ||
    cmcEthBtcReferenceRegime === 'unknown' ||
    cmcEthBtcReferenceRegime === 'balanced'
      ? null
      : direction === 'LONG'
        ? cmcEthBtcReferenceRegime === 'eth_led'
        : cmcEthBtcReferenceRegime === 'btc_led' ||
          cmcEthBtcReferenceRegime === 'thin';
  const cmcExchangeLiquidityRegime =
    cmcExchangeLiquidity?.liquidityRegime ?? 'unknown';
  const cmcExchangeLiquidityStale =
    typeof cmcExchangeLiquidity?.stale === 'boolean'
      ? cmcExchangeLiquidity.stale
      : null;
  const cmcExchangeLiquidityVolumeChange24hPct = asFiniteNumberOrNull(
    cmcExchangeLiquidity?.totalVolumeChange24hPct,
  );
  const cmcExchangeLiquidityAligned =
    cmcExchangeLiquidityStale === true ||
    cmcExchangeLiquidityRegime === 'unknown'
      ? null
      : cmcExchangeLiquidityRegime === 'expanding' ||
        cmcExchangeLiquidityRegime === 'balanced' ||
        cmcExchangeLiquidityRegime === 'binance_led';
  const cmcFearGreedRegime = cmcFearGreed?.sentimentRegime ?? 'unknown';
  const cmcFearGreedStale =
    typeof cmcFearGreed?.stale === 'boolean' ? cmcFearGreed.stale : null;
  const cmcFearGreedValue = asFiniteNumberOrNull(cmcFearGreed?.value);
  const cmcFearGreedValueChange24h = asFiniteNumberOrNull(
    cmcFearGreed?.valueChange24h,
  );
  const cmcFearGreedAligned =
    direction == null ||
    cmcFearGreedStale === true ||
    cmcFearGreedRegime === 'unknown' ||
    cmcFearGreedRegime === 'neutral' ||
    cmcFearGreedRegime === 'euphoric'
      ? null
      : direction === 'LONG'
        ? cmcFearGreedRegime === 'risk_on'
        : cmcFearGreedRegime === 'risk_off' ||
          cmcFearGreedRegime === 'capitulation';
  const cmcIndexRegime = cmcIndexes?.indexRegime ?? 'unknown';
  const cmcIndexStale =
    typeof cmcIndexes?.stale === 'boolean' ? cmcIndexes.stale : null;
  const cmc20ToCmc100RatioChange24hPct = asFiniteNumberOrNull(
    cmcIndexes?.cmc20ToCmc100RatioChange24hPct,
  );
  const cmcIndexAligned =
    direction == null ||
    cmcIndexStale === true ||
    cmcIndexRegime === 'unknown' ||
    cmcIndexRegime === 'balanced'
      ? null
      : direction === 'LONG'
        ? cmcIndexRegime === 'top20_led' || cmcIndexRegime === 'large_cap_led'
        : cmcIndexRegime === 'risk_off';
  const targetVsBtcRatioReturn24h = asFiniteNumberOrNull(
    targetVsBtc?.ratioReturn24h,
  );
  const targetVsBtcAlpha24h = asFiniteNumberOrNull(targetVsBtc?.alphaVsBtc24h);
  const targetVsBtcDirectionValue =
    targetVsBtcRatioReturn24h ?? targetVsBtcAlpha24h;
  const targetVsBtcAligned =
    direction == null || targetVsBtcDirectionValue == null
      ? null
      : direction === 'LONG'
        ? targetVsBtcDirectionValue >= 0
        : targetVsBtcDirectionValue <= 0;
  const targetVsEthRatioReturn24h = asFiniteNumberOrNull(
    targetVsEth?.ratioReturn24h,
  );
  const targetVsEthAlpha24h = asFiniteNumberOrNull(targetVsEth?.alphaVsEth24h);
  const targetVsEthDirectionValue =
    targetVsEthRatioReturn24h ?? targetVsEthAlpha24h;
  const targetVsEthAligned =
    direction == null || targetVsEthDirectionValue == null
      ? null
      : direction === 'LONG'
        ? targetVsEthDirectionValue >= 0
        : targetVsEthDirectionValue <= 0;
  const btcAltRegimeValue = btcAltRegime?.regime ?? 'unknown';
  const btcAltRegimeStale =
    typeof btcAltRegime?.stale === 'boolean' ? btcAltRegime.stale : null;
  const btcAltRegimeAligned =
    direction == null ||
    btcAltRegimeStale === true ||
    btcAltRegimeValue === 'unknown' ||
    btcAltRegimeValue === 'neutral' ||
    btcAltRegimeValue === 'mixed'
      ? null
      : direction === 'LONG'
        ? btcAltRegimeValue === 'alt_lead' || btcAltRegimeValue === 'risk_on'
        : btcAltRegimeValue === 'btc_lead' || btcAltRegimeValue === 'risk_off';
  const btcVsAltReturn24h = asFiniteNumberOrNull(
    btcAltRegime?.btcVsAltReturn24h,
  );
  const venueSpreadZScore = asFiniteNumberOrNull(execution?.venueSpreadZScore);
  const venueSpreadSeverity = toVenueSpreadSeverity(venueSpreadZScore);
  const higherTimeframeConflict =
    mtfAlignmentForDirection === 'unknown'
      ? null
      : mtfAlignmentForDirection === 'against' ||
        mtfAlignmentForDirection === 'mixed';
  const extremeVolatilityRisk =
    Math.abs(atrPctZScore ?? 0) >= 2 || atrPctRankBucket === 'extreme';
  const benchmarkConflict =
    benchmarkAligned === false || relativeStrengthBucket.endsWith('_against');
  const derivativesSummary = baseContext.derivatives?.summary;
  const derivativesDirectionAligned =
    typeof derivativesSummary?.directionAligned === 'boolean'
      ? derivativesSummary.directionAligned
      : null;
  const derivativesRiskFlags = Array.isArray(derivativesSummary?.riskFlags)
    ? derivativesSummary.riskFlags
    : [];
  const derivativesCrowdedForDirection =
    direction === 'LONG'
      ? derivativesRiskFlags.includes('crowded_long')
      : direction === 'SHORT'
        ? derivativesRiskFlags.includes('crowded_short')
        : false;
  const atr = asFiniteNumberOrNull(baseContext.raw?.volatility?.atr);
  const currentPrice = asFiniteNumberOrNull(prices?.currentPrice);
  const takeProfitPrice = asFiniteNumberOrNull(prices?.takeProfitPrice);
  const stopLossPrice = asFiniteNumberOrNull(prices?.stopLossPrice);
  const stopDistanceAtr =
    direction == null ||
    atr == null ||
    atr <= 0 ||
    currentPrice == null ||
    stopLossPrice == null
      ? null
      : direction === 'LONG'
        ? (currentPrice - stopLossPrice) / atr
        : (stopLossPrice - currentPrice) / atr;
  const tpDistanceAtr =
    direction == null ||
    atr == null ||
    atr <= 0 ||
    currentPrice == null ||
    takeProfitPrice == null
      ? null
      : direction === 'LONG'
        ? (takeProfitPrice - currentPrice) / atr
        : (currentPrice - takeProfitPrice) / atr;
  const entryLocation: BaseGateFeatureEntryLocation =
    breakoutWithDirection === true
      ? direction === 'SHORT'
        ? 'breakdown'
        : 'breakout'
      : rangePosition20 == null
        ? 'unknown'
        : rangePosition20 <= 0.25
          ? 'near_support'
          : rangePosition20 >= 0.75
            ? 'near_resistance'
            : 'mid_range';
  const confirmations: BaseGateFeatureConfirmation[] = [];
  pushWhen(
    confirmations,
    mtfAlignmentForDirection === 'aligned',
    'mtf_aligned',
  );
  pushWhen(confirmations, (volumeRel20 ?? 0) >= 1.5, 'volume_expansion');
  pushWhen(confirmations, deltaAligned === true, 'delta_aligned');
  pushWhen(confirmations, tradeFlowAligned === true, 'trade_flow_aligned');
  pushWhen(
    confirmations,
    hyperliquidWhaleFlowAligned === true,
    'hyperliquid_whales_aligned',
  );
  pushWhen(
    confirmations,
    referenceTradeFlowAligned === true,
    'reference_trade_flow_aligned',
  );
  pushWhen(
    confirmations,
    marketBreadthAligned === true,
    'market_breadth_aligned',
  );
  pushWhen(
    confirmations,
    cmcAltLiquidityAligned === true,
    'cmc_alt_liquidity_aligned',
  );
  pushWhen(confirmations, cmcEthBtcAligned === true, 'cmc_eth_btc_aligned');
  pushWhen(
    confirmations,
    cmcExchangeLiquidityAligned === true,
    'cmc_exchange_liquidity_aligned',
  );
  pushWhen(
    confirmations,
    cmcFearGreedAligned === true,
    'cmc_fear_greed_aligned',
  );
  pushWhen(confirmations, cmcIndexAligned === true, 'cmc_index_aligned');
  pushWhen(confirmations, targetVsBtcAligned === true, 'target_vs_btc_aligned');
  pushWhen(confirmations, targetVsEthAligned === true, 'target_vs_eth_aligned');
  pushWhen(
    confirmations,
    btcAltRegimeAligned === true,
    'btc_alt_regime_aligned',
  );
  pushWhen(confirmations, benchmarkAligned === true, 'benchmark_aligned');
  pushWhen(confirmations, breakoutWithDirection === true, 'breakout_confirmed');
  pushWhen(
    confirmations,
    liquiditySweepForDirection === true,
    'liquidity_sweep_aligned',
  );
  pushWhen(
    confirmations,
    derivativesDirectionAligned === true,
    'derivatives_aligned',
  );
  const conflicts: BaseGateFeatureConflict[] = [];
  pushWhen(conflicts, mtfAlignmentForDirection === 'against', 'mtf_against');
  pushWhen(conflicts, mtfAlignmentForDirection === 'mixed', 'mtf_mixed');
  pushWhen(conflicts, benchmarkAligned === false, 'benchmark_against');
  pushWhen(
    conflicts,
    relativeStrengthBucket.endsWith('_against'),
    'relative_strength_against',
  );
  pushWhen(conflicts, marketBreadthAligned === false, 'market_breadth_against');
  pushWhen(
    conflicts,
    cmcAltLiquidityAligned === false,
    'cmc_alt_liquidity_against',
  );
  pushWhen(conflicts, cmcEthBtcAligned === false, 'cmc_eth_btc_against');
  pushWhen(
    conflicts,
    cmcExchangeLiquidityAligned === false,
    'cmc_exchange_liquidity_against',
  );
  pushWhen(conflicts, cmcFearGreedAligned === false, 'cmc_fear_greed_against');
  pushWhen(conflicts, cmcIndexAligned === false, 'cmc_index_against');
  pushWhen(conflicts, targetVsBtcAligned === false, 'target_vs_btc_against');
  pushWhen(conflicts, targetVsEthAligned === false, 'target_vs_eth_against');
  pushWhen(conflicts, btcAltRegimeAligned === false, 'btc_alt_regime_against');
  pushWhen(conflicts, deltaAligned === false, 'delta_against');
  pushWhen(conflicts, tradeFlowAligned === false, 'trade_flow_against');
  pushWhen(
    conflicts,
    hyperliquidWhaleFlowAligned === false,
    'hyperliquid_whales_against',
  );
  pushWhen(
    conflicts,
    referenceTradeFlowAligned === false,
    'reference_trade_flow_against',
  );
  pushWhen(conflicts, failedBreakoutForDirection === true, 'failed_breakout');
  pushWhen(conflicts, extremeVolatilityRisk, 'extreme_volatility');
  pushWhen(conflicts, venueSpreadSeverity === 'wide', 'wide_spread');
  pushWhen(
    conflicts,
    derivativesDirectionAligned === false,
    'derivatives_against',
  );
  pushWhen(conflicts, derivativesCrowdedForDirection, 'derivatives_crowded');
  const scores: Record<BaseGateFeatureScoreKey, number | null> = {
    structure: scoreEvidence([
      breakoutWithDirection,
      failedBreakoutForDirection == null
        ? null
        : failedBreakoutForDirection === false,
      liquiditySweepForDirection,
      nearPointOfControl,
    ]),
    participation: scoreEvidence([
      volumeRel20 == null ? null : volumeRel20 >= 1.5,
      deltaAligned,
      tradeFlowAligned,
      hyperliquidWhaleFlowAligned,
      referenceTradeFlowAligned,
      volumeStructureAligned,
    ]),
    relative: scoreEvidence([
      benchmarkAligned,
      marketBreadthAligned,
      cmcAltLiquidityAligned,
      cmcEthBtcAligned,
      cmcFearGreedAligned,
      cmcIndexAligned,
      targetVsBtcAligned,
      targetVsEthAligned,
      btcAltRegimeAligned,
      relativeStrengthBucket === 'unknown'
        ? null
        : !relativeStrengthBucket.endsWith('_against'),
    ]),
    mtf: scoreEvidence([
      mtfAlignmentForDirection === 'unknown'
        ? null
        : mtfAlignmentForDirection === 'aligned',
    ]),
    execution: scoreEvidence([
      venueSpreadSeverity === 'unknown' ? null : venueSpreadSeverity !== 'wide',
      cmcExchangeLiquidityAligned,
    ]),
    derivatives: scoreEvidence([derivativesDirectionAligned]),
    totalContext: null,
  };
  scores.totalContext = averageScores([
    scores.structure,
    scores.participation,
    scores.relative,
    scores.mtf,
    scores.execution,
    scores.derivatives,
  ]);
  const liquidityRisk =
    venueSpreadSeverity === 'wide' || cmcExchangeLiquidityAligned === false
      ? 'high'
      : venueSpreadSeverity === 'elevated'
        ? 'medium'
        : venueSpreadSeverity === 'unknown' &&
            cmcExchangeLiquidityAligned == null
          ? 'unknown'
          : 'low';
  const primaryIssue = derivativesCrowdedForDirection
    ? 'crowded_derivatives'
    : higherTimeframeConflict === true
      ? 'mtf_conflict'
      : venueSpreadSeverity === 'wide' || cmcExchangeLiquidityAligned === false
        ? 'bad_execution'
        : extremeVolatilityRisk
          ? 'extreme_volatility'
          : benchmarkConflict ||
              marketBreadthAligned === false ||
              cmcAltLiquidityAligned === false ||
              cmcEthBtcAligned === false ||
              cmcFearGreedAligned === false ||
              cmcIndexAligned === false ||
              targetVsBtcAligned === false ||
              targetVsEthAligned === false ||
              btcAltRegimeAligned === false
            ? 'market_context_against'
            : (scores.participation ?? 100) < 45
              ? 'weak_participation'
              : (scores.structure ?? 100) < 45
                ? 'weak_structure'
                : 'none';
  const approveBias =
    conflicts.length >= 3 ||
    primaryIssue === 'crowded_derivatives' ||
    primaryIssue === 'bad_execution' ||
    primaryIssue === 'mtf_conflict'
      ? 'reject'
      : confirmations.length >= 3 && conflicts.length === 0
        ? 'support'
        : 'neutral';
  return {
    ...(baseContext.news ? { news: baseContext.news.features } : {}),
    setup: {
      rewardToVolatility: tpDistanceAtr,
      stopDistanceAtr,
      tpDistanceAtr,
      entryLocation,
    },
    scores: {
      structure: scores.structure,
      participation: scores.participation,
      execution: scores.execution,
      totalContext: scores.totalContext,
    },
    conflicts: {
      count: conflicts.length,
    },
    risk: {
      liquidityRisk,
    },
    decisionHints: {
      approveBias,
      primaryIssue,
    },
    mtf: {
      higherTimeframeConflict,
    },
    volatility: {
      state: volatility?.state ?? 'unknown',
      atrPctRankBucket,
      bbWidthRankBucket,
    },
    participation: {
      volumeStructureAligned,
    },
    relative: {
      benchmarkConflict,
      marketBreadthReturn,
      marketBreadthStale:
        typeof marketBreadth?.stale === 'boolean' ? marketBreadth.stale : null,
      cmcExchangeLiquidityAligned,
      cmcExchangeLiquidityStale,
      cmcExchangeLiquidityVolumeChange24hPct,
      cmcFearGreedValue,
      cmcFearGreedValueChange24h,
      cmcFearGreedStale,
      cmc20ToCmc100RatioChange24hPct,
      btcAltRegime: btcAltRegimeValue,
      btcAltRegimeStale,
      btcVsAltReturn24h,
    },
  };
};

const cloneBaseContextData = (
  baseContext: BaseStrategyContextSnapshot,
  direction: Direction | null,
  prices?: StrategySignalPriceParams | null,
): BaseStrategyContextSnapshot => {
  const clone = cloneSignalPayloadDataProperties(
    baseContext,
  ) as BaseStrategyContextSnapshot;
  clone.regime = cloneSignalPayloadDataProperties(
    baseContext.regime,
  ) as BaseStrategyContextSnapshot['regime'];
  // Capture lazy zones at decision time, in their original key order. Never
  // evaluate arbitrary plugin getters while cloning the signal for AI/replay.
  clone.structure = cloneSignalPayloadDataProperties(
    baseContext.structure,
    undefined,
    SIGNAL_STRUCTURE_ZONES,
  ) as BaseStrategyContextSnapshot['structure'];
  const participation = baseContext.participation;
  if (participation) {
    const participationClone = cloneSignalPayloadDataProperties(
      participation,
    ) as BaseStrategyContextSnapshot['participation'];
    const priceVolumeProfile = participation.priceVolumeProfile;
    const volumeStructure = participation.volumeStructure;
    const delta = participation.delta;
    if (priceVolumeProfile != null) {
      participationClone.priceVolumeProfile = cloneSignalPayloadDataProperties(
        priceVolumeProfile,
      ) as NonNullable<
        BaseStrategyContextSnapshot['participation']['priceVolumeProfile']
      >;
    }
    if (volumeStructure != null) {
      participationClone.volumeStructure = cloneSignalPayloadDataProperties(
        volumeStructure,
      ) as NonNullable<
        BaseStrategyContextSnapshot['participation']['volumeStructure']
      >;
    }
    if (delta != null) {
      participationClone.delta = cloneSignalPayloadDataProperties(
        delta,
      ) as NonNullable<BaseStrategyContextSnapshot['participation']['delta']>;
    }
    clone.participation = participationClone;
  }
  clone.relative = cloneSignalPayloadDataProperties(
    baseContext.relative,
  ) as BaseStrategyContextSnapshot['relative'];
  const compactMtf = cloneCompactMtfContext(baseContext);

  if (compactMtf) {
    clone.mtf = compactMtf;
  }

  clone.gateFeatures = buildBaseContextGateFeatures({
    baseContext: clone,
    direction,
    prices,
  });

  return clone;
};

const normalizeAdditionalIndicatorsBaseContext = (
  additionalIndicators: BuildStrategySignalParams['additionalIndicators'],
  direction: Direction | null,
  prices?: StrategySignalPriceParams | null,
): BuildStrategySignalParams['additionalIndicators'] => {
  if (
    !additionalIndicators ||
    typeof additionalIndicators !== 'object' ||
    Array.isArray(additionalIndicators)
  ) {
    return additionalIndicators;
  }

  const baseContext = (
    additionalIndicators as { baseContext?: BaseStrategyContextSnapshot }
  ).baseContext;
  if (baseContext == null) {
    return additionalIndicators;
  }

  return {
    ...(additionalIndicators as Record<string, unknown>),
    baseContext: cloneBaseContextData(baseContext, direction, prices),
  } as BuildStrategySignalParams['additionalIndicators'];
};

export const refreshSignalBaseContextGateFeatures = (signal: Signal) => {
  const baseContext = signal.additionalIndicators?.baseContext;
  if (
    !baseContext ||
    typeof baseContext !== 'object' ||
    Array.isArray(baseContext)
  ) {
    return signal;
  }

  signal.additionalIndicators = {
    ...(signal.additionalIndicators ?? {}),
    baseContext: {
      ...(baseContext as BaseStrategyContextSnapshot),
      gateFeatures: buildBaseContextGateFeatures({
        baseContext: baseContext as BaseStrategyContextSnapshot,
        direction: signal.direction,
        prices: signal.prices,
      }),
    },
  };

  return signal;
};

export const mapAiRuntimeFromConfig = <TConfig extends AiRuntimeConfigLike>(
  config: TConfig,
  overrides: Partial<StrategyRuntimeAiOptions> = {},
): StrategyRuntimeAiOptions => ({
  enabled: Boolean(config.AI_ENABLED ?? true),
  mode: config.AI_MODE ?? 'llm',
  minQuality: Number(config.MIN_AI_QUALITY ?? 4),
  replayAnalyses: config.AI_REPLAY_ANALYSES,
  ...overrides,
});

export const mapMlRuntimeFromConfig = <TConfig extends MlRuntimeConfigLike>(
  config: TConfig,
  overrides: Partial<StrategyRuntimeMlOptions> = {},
): StrategyRuntimeMlOptions => ({
  enabled: Boolean(config.ML_ENABLED ?? true),
  mlThreshold: Number(config.ML_THRESHOLD ?? 0),
  ...overrides,
});

export const buildStrategySignal = ({
  signalId,
  strategy,
  symbol,
  interval,
  direction,
  timestamp,
  prices,
  figures = {},
  indicators = {},
  additionalIndicators,
  isConfigFromBacktest,
}: BuildStrategySignalParams): Signal => {
  const jevEvidence = additionalIndicators?.jevEvidence;
  const strategyAdditionalIndicators =
    jevEvidence != null && additionalIndicators
      ? copyEnumerableDataPropertiesExcept(
          additionalIndicators,
          new Set(['jevEvidence']),
        )
      : additionalIndicators;
  const indicatorsRecord =
    indicators && typeof indicators === 'object' ? indicators : {};
  const baseContext = (
    indicatorsRecord as { baseContext?: BaseStrategyContextSnapshot }
  ).baseContext;
  const normalizedIndicators =
    baseContext == null
      ? indicators
      : copyEnumerableDataPropertiesExcept(
          indicatorsRecord,
          new Set(['baseContext']),
        );
  const mergedAdditionalIndicators =
    baseContext == null
      ? strategyAdditionalIndicators
      : {
          ...strategyAdditionalIndicators,
          baseContext:
            (
              strategyAdditionalIndicators as {
                baseContext?: BaseStrategyContextSnapshot;
              }
            )?.baseContext ?? baseContext,
        };
  const normalizedAdditionalIndicators =
    normalizeAdditionalIndicatorsBaseContext(
      mergedAdditionalIndicators,
      direction,
      prices,
    );

  return {
    signalId,
    strategy,
    symbol,
    interval,
    direction,
    timestamp,
    figures,
    prices,
    indicators: normalizedIndicators,
    additionalIndicators: normalizedAdditionalIndicators,
    ...(jevEvidence != null
      ? { jevEvidence: jevEvidence as Signal['jevEvidence'] }
      : {}),
    isConfigFromBacktest,
  };
};

interface BuildEntrySignalDecisionParams {
  code: string;
  entryContext: StrategyEntrySignalContext;
  figures?: BuildStrategySignalDraft['figures'];
  indicators?: BuildStrategySignalDraft['indicators'];
  additionalIndicators?: BuildStrategySignalDraft['additionalIndicators'];
  signalId?: BuildStrategySignalDraft['signalId'];
  orderPlan: StrategyEntryOrderPlan;
  runtime?: StrategyEntryRuntimeOptions;
  generateId?: IdGenerator;
}

export const buildEntrySignalDecision = <
  TFigures extends
    BuildStrategySignalDraft['figures'] = BuildStrategySignalDraft['figures'],
  TIndicators extends
    BuildStrategySignalDraft['indicators'] = BuildStrategySignalDraft['indicators'],
  TAdditional extends
    BuildStrategySignalDraft['additionalIndicators'] = BuildStrategySignalDraft['additionalIndicators'],
>({
  code,
  entryContext,
  figures,
  indicators,
  additionalIndicators,
  signalId,
  orderPlan,
  runtime,
  generateId = uuid,
}: Omit<
  BuildEntrySignalDecisionParams,
  'figures' | 'indicators' | 'additionalIndicators'
> & {
  figures?: TFigures;
  indicators?: TIndicators;
  additionalIndicators?: TAdditional;
}): StrategyDecision => ({
  kind: 'entry',
  code,
  entryContext,
  signal: buildStrategySignal({
    signalId: signalId ?? generateId(),
    strategy: entryContext.strategy,
    symbol: entryContext.symbol,
    interval: entryContext.interval,
    direction: entryContext.direction,
    timestamp: entryContext.timestamp,
    prices: entryContext.prices,
    figures,
    indicators,
    additionalIndicators,
    isConfigFromBacktest: entryContext.isConfigFromBacktest,
  }),
  orderPlan,
  runtime,
});

interface CreateStrategyAPIParams {
  strategy: Signal['strategy'];
  symbol: Signal['symbol'];
  interval: Signal['interval'];
  env: string;
  connector: Connector;
  cachedData: KlineChartData;
  indicatorsState?: StrategyIndicatorsState;
  isConfigFromBacktest?: Signal['isConfigFromBacktest'];
  sharedReplayKey?: string;
  getSharedReplayState?: StrategySharedReplayStateGetter;
  generateId?: IdGenerator;
  loadDecisionBaseContext?: (params: {
    baseContext: BaseStrategyContextSnapshot | undefined;
    candle: KlineChartData[number];
    symbol: Signal['symbol'];
    interval: Signal['interval'];
  }) => Promise<BaseStrategyContextSnapshot | undefined>;
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const toDefaultEntryCode = (strategy: string, direction: Direction) =>
  `${strategy
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toUpperCase()}_${direction}_ENTRY`;

const toDefaultExitCode = (strategy: string, direction: Direction) =>
  `${strategy
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toUpperCase()}_${direction}_EXIT`;

const toDefaultProtectCode = (strategy: string, direction: Direction) =>
  `${strategy
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toUpperCase()}_${direction}_PROTECT`;

const resolveTakeProfitPrice = ({
  direction,
  takeProfits,
}: {
  direction: Direction;
  takeProfits: StrategyEntryOrderPlan['takeProfits'];
}): number | null => {
  if (!Array.isArray(takeProfits)) {
    throw new Error('strategyApi.entry requires a takeProfits array');
  }
  if (takeProfits.length === 0) return null;

  const prices = takeProfits
    .map((tp) => tp?.price)
    .filter((price): price is number => isFiniteNumber(price));

  if (prices.length === 0) {
    throw new Error('strategyApi.entry requires finite takeProfit prices');
  }

  return direction === 'LONG' ? Math.max(...prices) : Math.min(...prices);
};

export const createStrategyAPI = <
  TIndicators = IndicatorsHistorySnapshot | Record<string, unknown>,
>({
  strategy,
  symbol,
  interval,
  env,
  connector,
  cachedData,
  indicatorsState,
  isConfigFromBacktest,
  sharedReplayKey,
  getSharedReplayState,
  generateId,
  loadDecisionBaseContext,
}: CreateStrategyAPIParams): StrategyAPI<TIndicators> => {
  const isBacktestEnv = env === 'BACKTEST';
  const barCache = {
    timestamp: null as number | null,
    currentPosition: undefined as
      | Promise<Awaited<ReturnType<Connector['getPosition']>>>
      | undefined,
  };
  let currentIndicatorsContextCache:
    | {
        key: string;
        context: StrategyIndicatorsContext<unknown>;
      }
    | undefined;
  let decisionBaseContextCache:
    | {
        key: string;
        context: Promise<BaseStrategyContextSnapshot | undefined>;
      }
    | undefined;
  const getCurrentBarTimestamp = () => {
    const lastCandle = cachedData[cachedData.length - 1];
    return typeof lastCandle?.timestamp === 'number'
      ? lastCandle.timestamp
      : null;
  };
  const getCurrentIndicatorsCacheKey = () => {
    const lastCandle = cachedData[cachedData.length - 1];
    if (!lastCandle) {
      return 'empty';
    }

    return [
      cachedData.length,
      lastCandle.timestamp,
      lastCandle.open,
      lastCandle.high,
      lastCandle.low,
      lastCandle.close,
      lastCandle.volume,
      lastCandle.turnover,
    ].join(':');
  };
  const ensureBarCache = () => {
    if (!isBacktestEnv) {
      return;
    }

    const currentBarTimestamp = getCurrentBarTimestamp();
    if (barCache.timestamp === currentBarTimestamp) {
      return;
    }

    barCache.timestamp = currentBarTimestamp;
    barCache.currentPosition = undefined;
    currentIndicatorsContextCache = undefined;
    decisionBaseContextCache = undefined;
  };
  const getCurrentPosition = () => {
    if (!isBacktestEnv) {
      return connector.getPosition(symbol);
    }

    ensureBarCache();
    if (!barCache.currentPosition) {
      barCache.currentPosition = connector.getPosition(symbol);
    }

    return barCache.currentPosition;
  };
  const createStateController = createStrategyStateControllerFactory({
    env,
    sharedReplayKey,
    getSharedReplayState,
  });
  let lastTradeControllerIndex = 0;
  const getBaseContextFromIndicators = (
    indicators: unknown,
  ): BaseStrategyContextSnapshot | undefined =>
    isRecordLike(indicators) && isRecordLike(indicators.baseContext)
      ? (indicators.baseContext as unknown as BaseStrategyContextSnapshot)
      : undefined;
  const getCurrentIndicatorsContext =
    (): StrategyIndicatorsContext<TIndicators> => {
      ensureBarCache();

      const cacheKey = getCurrentIndicatorsCacheKey();
      if (currentIndicatorsContextCache?.key === cacheKey) {
        return currentIndicatorsContextCache.context as StrategyIndicatorsContext<TIndicators>;
      }

      indicatorsState?.onBar();
      const indicators = indicatorsState?.snapshot() as TIndicators | undefined;
      const baseContext = getBaseContextFromIndicators(indicators);
      const context: StrategyIndicatorsContext<TIndicators> = {
        indicators,
        ...(baseContext ? { baseContext } : {}),
      };
      currentIndicatorsContextCache = {
        key: cacheKey,
        context: context as StrategyIndicatorsContext<unknown>,
      };

      return context;
    };
  const getBaseContext = () => {
    ensureBarCache();
    if (
      currentIndicatorsContextCache &&
      currentIndicatorsContextCache.key === getCurrentIndicatorsCacheKey()
    ) {
      return currentIndicatorsContextCache.context.baseContext;
    }
    if (!indicatorsState?.latestSnapshot) {
      return getCurrentIndicatorsContext().baseContext;
    }
    indicatorsState?.onBar();
    const latestBaseContext = getBaseContextFromIndicators(
      indicatorsState.latestSnapshot(),
    );
    return latestBaseContext ?? getCurrentIndicatorsContext().baseContext;
  };

  const getDecisionBaseContext = () => {
    ensureBarCache();

    const baseContext = getBaseContext();
    if (!loadDecisionBaseContext) {
      return Promise.resolve(baseContext);
    }

    const candle = cachedData[cachedData.length - 1];
    if (!candle) {
      return Promise.resolve(baseContext);
    }

    const cacheKey = getCurrentIndicatorsCacheKey();
    if (decisionBaseContextCache?.key === cacheKey) {
      return decisionBaseContextCache.context;
    }

    const context = loadDecisionBaseContext({
      baseContext,
      candle,
      symbol,
      interval,
    });
    decisionBaseContextCache = { key: cacheKey, context };
    return context;
  };

  const resolveDecisionPriceContext = (): StrategyDecisionPriceContext => {
    const candle = cachedData[cachedData.length - 1];
    if (
      !candle ||
      !isFiniteNumber(candle.timestamp) ||
      !isFiniteNumber(candle.close)
    ) {
      throw new Error(
        'strategyApi.getDecisionPriceContext requires a current closed candle',
      );
    }

    return {
      timestamp: candle.timestamp,
      currentPrice: candle.close,
      candle,
    };
  };
  const getDecisionPriceContext = async () => resolveDecisionPriceContext();
  const getClosedCandles = createClosedCandlesReader({
    connector,
    symbol,
    interval,
    env,
    getDecisionPriceContext: resolveDecisionPriceContext,
  });

  return {
    getClosedCandles,
    skip: (code) => ({ kind: 'skip', code }),
    entry: async ({
      code,
      direction,
      figures,
      indicators,
      additionalIndicators,
      signalId,
      orderPlan,
      runtime,
    }: StrategyAPIEntryParams) => {
      const priceContext = resolveDecisionPriceContext();
      const currentPrice = priceContext.currentPrice;
      const timestamp = priceContext.timestamp;
      const stopLossPrice = orderPlan.stopLossPrice;
      const takeProfitPrice = resolveTakeProfitPrice({
        direction,
        takeProfits: orderPlan.takeProfits,
      });

      if (!isFiniteNumber(stopLossPrice)) {
        throw new Error(
          'strategyApi.entry requires finite orderPlan.stopLossPrice',
        );
      }

      if (
        orderPlan.stopLossDistance != null &&
        (!isFiniteNumber(orderPlan.stopLossDistance) ||
          orderPlan.stopLossDistance <= 0 ||
          orderPlan.positionIntent === 'increase')
      ) {
        throw new Error(
          'strategyApi.entry requires a positive stopLossDistance for an opening order',
        );
      }

      const resolvedCode =
        code ?? toDefaultEntryCode(String(strategy), direction);
      const riskRatio =
        takeProfitPrice == null
          ? 0
          : calculateRiskRatio({
              direction,
              currentPrice,
              takeProfitPrice,
              stopLossPrice,
            });

      return buildEntrySignalDecision({
        code: resolvedCode,
        entryContext: {
          strategy,
          symbol,
          interval,
          direction,
          timestamp,
          prices: {
            currentPrice,
            takeProfitPrice: takeProfitPrice ?? currentPrice,
            stopLossPrice,
            riskRatio,
          },
          isConfigFromBacktest,
        },
        figures,
        indicators,
        additionalIndicators,
        signalId,
        orderPlan,
        runtime,
        generateId,
      }) as Extract<StrategyDecision, { kind: 'entry' }>;
    },
    exit: async ({ code, direction }: StrategyAPIExitParams) => {
      const priceContext = resolveDecisionPriceContext();
      return {
        kind: 'exit',
        code: code ?? toDefaultExitCode(String(strategy), direction),
        closePlan: {
          price: priceContext.currentPrice,
          timestamp: priceContext.timestamp,
          direction,
        },
      } as Extract<StrategyDecision, { kind: 'exit' }>;
    },
    protect: ({ code, protectPlan }: StrategyAPIProtectParams) =>
      ({
        kind: 'protect',
        code:
          code ?? toDefaultProtectCode(String(strategy), protectPlan.direction),
        protectPlan,
      }) as Extract<StrategyDecision, { kind: 'protect' }>,
    getCurrentIndicatorsContext,
    getBaseContext,
    getDecisionBaseContext,
    getDecisionPriceContext,
    getCurrentPosition,
    getDirectionalTpSlPrices: (params) => getDirectionalTpSlPrices(params),
    createLastTradeController: (params?: StrategyLastTradeControllerParams) => {
      const resolvedParams = resolveLastTradeControllerParams({
        env,
        ...params,
      });
      const controllerIndex = lastTradeControllerIndex;
      lastTradeControllerIndex += 1;
      const state = createStateController(
        `__tradejs:last-trade:${controllerIndex}`,
        () => ({ lastTradeTimestamp: null }),
        {
          configKey: JSON.stringify(resolvedParams),
          sharedReplay: env === 'CRON',
        },
      );

      return createStateBackedLastTradeController({
        ...resolvedParams,
        state,
      });
    },
    createStateController,
  };
};
