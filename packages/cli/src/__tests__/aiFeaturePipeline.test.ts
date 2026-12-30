import type { AiFeatureDefinition, AiPayload, Signal } from '@tradejs/types';
import { projectAiFeatures } from '@tradejs/core/aiFeatures';
import { registerIndicatorEntries } from '@tradejs/core/indicators';
import {
  buildStrategySignal,
  createStrategyIndicatorsState,
  releaseStrategyIndicatorsReplayCache,
} from '@tradejs/core/strategies';
import { searchAiPockets, type AiPocketSearchRow } from '../lib/aiPocketSearch';
import { collectAiPocketFeatureSnapshot } from '../lib/aiPocketSearch/features';
import { extractSignalFromAiDatasetRow } from '../lib/aiTrainDataset';
import {
  buildAiPayload as buildAiPayloadByStrategy,
  runAiPromptLocal,
} from '@tradejs/node/ai';
import {
  registerStrategyEntries,
  resetStrategyRegistryCache,
} from '@tradejs/node/registry';
const mockManifest = {
  mockReturnValue(manifest: {
    name: string;
    aiFeatures: AiFeatureDefinition[];
  }) {
    resetStrategyRegistryCache();
    registerStrategyEntries([
      {
        manifest,
        defaults: {},
        parseConfig: () => ({}),
        createCore: jest.fn(),
      },
    ]);
  },
};
const d: AiFeatureDefinition = {
  id: 'fixture.geometry',
  version: 1,
  path: 'additionalIndicators.deep.geometry.swings',
  source: 'signal',
  reduction: 'max',
  role: 'input',
  scope: 'setup',
  stationary: true,
  unit: 'ATR',
  description: 'Confirmed swings',
};
const signal = (): Signal => ({
  signalId: 's',
  strategy: 'Fixture',
  symbol: 'SOLUSDT',
  interval: '15',
  direction: 'LONG',
  timestamp: 1000,
  prices: {
    currentPrice: 10,
    stopLossPrice: 9,
    takeProfitPrice: 12,
    riskRatio: 2,
  },
  indicators: {},
  figures: {},
  additionalIndicators: {
    deep: { geometry: { swings: [99, 1, 2, 3, 4, 5, 6] } },
  },
});
beforeEach(() =>
  mockManifest.mockReturnValue({ name: 'Fixture', aiFeatures: [d] }),
);
it('preserves gate, feature coverage and rule ranking across eager and sparse consumers', async () => {
  const candle = (i: number, base: number) => {
    const timestamp = 1700000000000 + i * 900000;
    const close = base + Math.sin(i / 7) + i / 100;
    return {
      timestamp,
      dt: new Date(timestamp).toISOString(),
      open: close,
      close,
      high: close + 1,
      low: close - 1,
      volume: i + 1,
      turnover: close * (i + 1),
    };
  };
  const collect = async (
    env: 'BACKTEST' | 'PARITY' | 'CRON',
    eager = false,
  ) => {
    const data = Array.from({ length: 240 }, (_, i) => candle(i, 100));
    const btcData = data.map((_, i) => candle(i, 20000));
    const key = 'fixture-gate-' + env;
    const controller = createStrategyIndicatorsState({
      env,
      data,
      btcData,
      sharedReplayKey: env === 'PARITY' ? key : undefined,
    });
    const rows: AiPocketSearchRow[] = [];
    const decisions = [];
    const extract = (payload: AiPayload) =>
      collectAiPocketFeatureSnapshot({
        payload,
        featurePolicy: 'causal-stationary',
        featureProfile: 'all',
      });
    try {
      for (let i = 240; i < 360; i++) {
        const coin = candle(i, 100);
        const btc = candle(i, 20000);
        data.push(coin);
        btcData.push(btc);
        controller.setCurrentBar(coin, btc);
        if (eager) controller.next(coin, btc);
        else controller.onBar();
        const fast = controller.latestNumbers('maFast', 2);
        if (i % 3) {
          decisions.push({ skip: true, fast });
          continue;
        }
        const strong = rows.length % 4 < 2;
        const missing = rows.length % 8 === 7;
        const entry = buildStrategySignal({
          ...signal(),
          signalId: String(i),
          timestamp: coin.timestamp,
          direction: i % 2 ? 'SHORT' : 'LONG',
          indicators: controller.snapshot({ compact: true, limit: 3 }) ?? {},
          additionalIndicators: {
            approvalAllowedNow: strong,
            deterministicQuality: strong ? 5 : 2,
            targetContext: { volumeRel20: coin.volume / 200 },
            ...(!missing && {
              deep: {
                geometry: { swings: [strong ? 9 : 2, 1, 1, 1, 1, 1, 1] },
              },
            }),
          },
        });
        const payload = buildAiPayloadByStrategy(entry);
        const profit = strong ? 4 : -2;
        const restored = extractSignalFromAiDatasetRow({
          signalId: entry.signalId,
          strategyName: entry.strategy,
          symbol: entry.symbol,
          direction: entry.direction,
          timestamp: entry.timestamp,
          profit,
          payload: JSON.parse(JSON.stringify(payload)),
        });
        const reconstructed = buildAiPayloadByStrategy(restored);
        const snapshot = extract(reconstructed);
        expect(snapshot).toStrictEqual(extract(payload));
        // A shared omission would otherwise pass both the round-trip and mode comparisons.
        for (const zone of [
          'srZones',
          'liquidityZones',
          'liquidityTails',
          'structureZones',
        ]) {
          expect(reconstructed.additionalIndicators).toHaveProperty(
            'baseContext.structure.' + zone,
          );
          expect(
            Object.keys(snapshot.features).some((key) =>
              key.startsWith(
                'additionalIndicators.baseContext.structure.' + zone + '.',
              ),
            ),
          ).toBe(true);
        }
        expect(
          snapshot.features['additionalIndicators.targetContext.volumeRel20'],
        ).toBe(coin.volume / 200);
        expect(reconstructed.featureSnapshot?.values['fixture.geometry']).toBe(
          missing ? null : strong ? 9 : 2,
        );
        expect(snapshot.features['registered.fixture.geometry']).toBe(
          missing ? undefined : strong ? 9 : 2,
        );
        const gate = await runAiPromptLocal(restored);
        expect(gate).toEqual(await runAiPromptLocal(entry));
        expect(gate.direction).toBe(strong ? entry.direction : null);
        decisions.push({ fast, gate, indicators: entry.indicators });
        rows.push({
          profit,
          profitableTrade: strong,
          aiApproved: gate.direction === entry.direction,
          quality: gate.quality ?? null,
          timestamp: coin.timestamp,
          ...snapshot,
        });
      }
    } finally {
      releaseStrategyIndicatorsReplayCache(key);
    }
    const search = searchAiPockets(rows, {
      minSupport: 3,
      maxDepth: 1,
      maxAtomicPredicates: 64,
      maxCombinations: 200,
      top: 25,
    });
    return { rows, decisions, search };
  };
  const reference = await collect('BACKTEST', true);
  expect(reference.rows).toHaveLength(40);
  expect(
    reference.search.positivePockets.some((p) =>
      p.predicates.some(
        (rule) => rule.featureKey === 'registered.fixture.geometry',
      ),
    ),
  ).toBe(true);
  for (const env of ['BACKTEST', 'CRON', 'PARITY'] as const) {
    expect(await collect(env)).toEqual(reference);
  }
});
it('keeps the active profile and gate decision through serialized exports', async () => {
  resetStrategyRegistryCache();
  registerStrategyEntries([
    {
      manifest: {
        name: 'Fixture',
        aiAdapter: {
          postProcessLocalAnalysis: () => ({ direction: null, quality: 2 }),
        },
        policyProfiles: [
          {
            id: 'crypto',
            aiAdapter: {
              postProcessLocalAnalysis: () => ({
                direction: 'LONG',
                quality: 5,
              }),
            },
          },
        ],
      },
      defaults: {},
      parseConfig: () => ({}),
      createCore: jest.fn(),
    },
  ]);
  const original = { ...signal(), policyProfileId: 'crypto' };
  const payload = buildAiPayloadByStrategy(original);
  const restored = extractSignalFromAiDatasetRow({
    signalId: original.signalId,
    strategyName: original.strategy,
    symbol: original.symbol,
    direction: original.direction,
    timestamp: original.timestamp,
    profit: -1,
    payload: JSON.parse(JSON.stringify(payload)),
  });
  const expected = await runAiPromptLocal(original);
  expect(expected).toMatchObject({ direction: 'LONG', quality: 5 });
  expect(await runAiPromptLocal(restored)).toEqual(expected);
  expect(restored.policyProfileId).toBe('crypto');
  expect(buildAiPayloadByStrategy(signal()).signal).not.toHaveProperty(
    'policyProfileId',
  );
});
it('uses a hidden chart line in the local gate, frozen dataset and stationary feature search', async () => {
  resetStrategyRegistryCache();
  const scope = process.env.PROJECT_CWD || process.cwd();
  const path = 'additionalIndicators.baseContext.pluginIndicators.fixtureLevel';
  const feature: AiFeatureDefinition = {
    id: 'fixture.levelToClose',
    version: 1,
    source: 'signal',
    path,
    divideBy: 'additionalIndicators.baseContext.candle.close',
    role: 'input',
    scope: 'target',
    stationary: true,
    unit: 'ratio',
    description: 'Level / closed price',
  };
  registerIndicatorEntries(
    [
      {
        indicator: {
          id: 'fixtureLevel',
          label: 'Level',
          periods: [1],
          enabled: false,
        },
        aiEnabled: true,
        aiFeatures: [feature],
        compute: ({ candle }) => (candle.volume === 0 ? null : candle.high),
      },
      {
        indicator: { id: 'off', label: 'Off', periods: [1], enabled: false },
        aiFeatures: [{ ...feature, id: 'fixture.off' }],
        compute: () => 1,
      },
    ],
    'fixture',
    scope,
  );
  registerStrategyEntries([
    {
      manifest: {
        name: 'Fixture',
        aiAdapter: {
          postProcessLocalAnalysis: ({ payload }) =>
            payload.featureSnapshot?.values[feature.id] === 1.25
              ? { direction: 'LONG', quality: 5 }
              : { direction: null, quality: 1 },
        },
      },
      defaults: {},
      parseConfig: () => ({}),
      createCore: jest.fn(),
    },
  ]);
  const data = Array.from({ length: 110 }, (_, i) => ({
    timestamp: 1700000000000 + i * 900000,
    dt: 'test',
    open: 100,
    close: 100,
    low: 98,
    high: 125,
    volume: 2,
    turnover: 200,
  }));
  const state = createStrategyIndicatorsState({
    env: 'CRON',
    pluginRegistryScope: scope,
    data,
    btcData: data,
  });
  const entry = () =>
    buildStrategySignal({
      ...signal(),
      timestamp: data[data.length - 1].timestamp,
      indicators: state.snapshot({ compact: true }),
    });
  const original = entry();
  const payload = buildAiPayloadByStrategy(original);
  expect(payload.featureSnapshot?.values).toEqual({ [feature.id]: 1.25 });
  expect(await runAiPromptLocal(original)).toMatchObject({
    direction: 'LONG',
    quality: 5,
  });
  const restored = extractSignalFromAiDatasetRow({
    signalId: original.signalId,
    strategyName: original.strategy,
    symbol: original.symbol,
    direction: 'LONG',
    timestamp: original.timestamp,
    profit: 1,
    payload: JSON.parse(JSON.stringify(payload)),
  });
  const replay = buildAiPayloadByStrategy(restored);
  expect(replay.featureSnapshot).toEqual(payload.featureSnapshot);
  expect(await runAiPromptLocal(restored)).toEqual(
    await runAiPromptLocal(original),
  );
  for (const featureProfile of ['all', 'compact'] as const) {
    const { features } = collectAiPocketFeatureSnapshot({
      payload: replay,
      featureProfile,
      featurePolicy: 'causal-stationary',
    });
    expect(features['registered.fixture.levelToClose']).toBe(1.25);
    expect(features[path]).toBeUndefined();
  }
  const last = data[data.length - 1];
  data.push({ ...last, timestamp: last.timestamp + 900000, volume: 0 });
  const missing = entry();
  expect(
    buildAiPayloadByStrategy(missing).featureSnapshot?.values[feature.id],
  ).toBeNull();
  expect(await runAiPromptLocal(missing)).toMatchObject({
    direction: null,
    quality: 1,
  });
  expect(
    buildAiPayloadByStrategy(original).featureSnapshot?.values[feature.id],
  ).toBe(1.25);
});
it('preserves untrimmed registered features through export and native dataset reconstruction', () => {
  const s = signal();
  const payload = buildAiPayloadByStrategy(s);
  expect(payload.featureSnapshot?.values['fixture.geometry']).toBe(99);
  const replaySignal = extractSignalFromAiDatasetRow({
    signalId: 's',
    strategyName: 'Fixture',
    symbol: s.symbol,
    direction: 'LONG',
    timestamp: 1000,
    profit: 10,
    payload,
  });
  const replay = buildAiPayloadByStrategy(replaySignal);
  expect(replay.featureSnapshot).toEqual(payload.featureSnapshot);
  expect(
    collectAiPocketFeatureSnapshot({
      payload: replay,
      featureProfile: 'compact',
      featurePolicy: 'causal-stationary',
    }).features['registered.fixture.geometry'],
  ).toBe(99);
  mockManifest.mockReturnValue({
    name: 'Fixture',
    aiFeatures: [{ ...d, version: 2 }],
  });
  expect(() => buildAiPayloadByStrategy(replaySignal)).toThrow(
    'definition changed',
  );
});
it('exports quality and outcomes for audit but never discovers them as input predicates', () => {
  const definitions: AiFeatureDefinition[] = [
    d,
    {
      ...d,
      id: 'fixture.coverage',
      role: 'data-quality',
      path: 'hours',
      reduction: undefined,
    },
    {
      ...d,
      id: 'fixture.label',
      role: 'outcome',
      path: 'tradeResult.netProfit',
      reduction: undefined,
    },
  ];
  const payload = buildAiPayloadByStrategy(signal());
  payload.featureSnapshot = projectAiFeatures(definitions, {
    signal: { ...signal(), hours: 720, tradeResult: { netProfit: 12 } },
    payload,
  });
  const excluded: string[] = [];
  const result = collectAiPocketFeatureSnapshot({
    payload,
    onFeatureExcluded: (e) => excluded.push(e.path),
  });
  expect(result.features['registered.fixture.geometry']).toBe(99);
  expect(result.features).not.toHaveProperty('registered.fixture.coverage');
  expect(result.features).not.toHaveProperty('registered.fixture.label');
  expect(excluded).toEqual(
    expect.arrayContaining([
      'registered.fixture.coverage',
      'registered.fixture.label',
    ]),
  );
});
it('reports why legacy arrays and compact branches are not discoverable', () => {
  const excluded: string[] = [];
  const payload: AiPayload = {
    ...buildAiPayloadByStrategy(signal()),
    additionalIndicators: {
      baseContext: { structure: { pivots: { barsSinceSwingHigh: 5 } } },
      values: [1, 2],
    },
  };
  collectAiPocketFeatureSnapshot({
    payload,
    featureProfile: 'compact',
    onFeatureExcluded: (e) => excluded.push(e.classification),
  });
  expect(excluded).toEqual(
    expect.arrayContaining(['compact-profile', 'unprojected-array']),
  );
});
it('normalizes BTC and ETH through the same market projection without changing BTC values', () => {
  const s = signal();
  s.additionalIndicators = {
    baseContext: {
      relative: {
        targetVsBtc: {
          source: 'aligned_ohlcv',
          alphaVsBtc1h: 2,
          correlationToBtc20: 0.5,
        },
        targetVsEth: {
          source: 'aligned_ohlcv',
          alphaVsEth1h: 3,
          correlationToEth20: 0.7,
        },
      },
    },
  };
  expect(buildAiPayloadByStrategy(s).additionalIndicators).toMatchObject({
    marketContext: {
      relative: {
        targetVsBtc: { alphaVsBtc1h: 2, correlationToBtc20: 0.5 },
        targetVsEth: { alphaVsEth1h: 3, correlationToEth20: 0.7 },
      },
    },
  });
});
it.each(['nested', 'standalone'])(
  'does not leak %s profile metadata through legacy flattening',
  (placement) => {
    const payload = buildAiPayloadByStrategy(signal());
    payload.additionalIndicators = {
      baseContext: {
        tickerProfile: {
          hours: 720,
          btcAlignedHours: 700,
          windowStart: 1,
          validUntil: 2,
          dailyVolatilityPct: 5,
        },
      },
    };
    if (placement === 'standalone') {
      payload.additionalIndicators = {
        tickerProfile: { hours: 720, asOf: 1, dailyVolatilityPct: 5 },
      };
    }
    const result = collectAiPocketFeatureSnapshot({
      payload,
      featurePolicy: 'causal-stationary',
    });
    expect(
      Object.keys(result.features).filter((p) => p.includes('tickerProfile')),
    ).toEqual([]);
  },
);

it('round-trips a monthly profile and makes groups available to pocket search', () => {
  const s = signal();
  s.additionalIndicators = {
    ...s.additionalIndicators,
    baseContext: {
      tickerProfile: {
        symbol: 'SOLUSDT',
        asOf: 0,
        validUntil: 10000,
        windowStart: -10000,
        hours: 720,
        returnHours: 720,
        btcAlignedHours: 720,
        ethAlignedHours: 720,
        turnoverSource: 'quote',
        dailyTurnoverUSDT: 1000000,
        dailyVolatilityPct: 4,
        correlationBTC: 0.8,
        correlationETH: 0.7,
        moneyGroup: 'high',
        volatilityGroup: 'middle',
        btcCorrelationGroup: 'strong',
        ethCorrelationGroup: 'strong',
        definition: 'hourly-30d-monthly-terciles/v1',
        provider: 'bybit',
        universeId: 'fixture',
        snapshotId: 'fixture-hash',
      },
    },
  };
  const payload = buildAiPayloadByStrategy(s);
  // An adapter may omit the verbose profile while retaining the frozen projection.
  payload.additionalIndicators = {};
  const reconstructed = extractSignalFromAiDatasetRow({
    signalId: 's',
    strategyName: 'Fixture',
    symbol: s.symbol,
    direction: 'LONG',
    timestamp: 1000,
    profit: 10,
    payload,
  });
  const replay = buildAiPayloadByStrategy(reconstructed);
  expect(replay.featureSnapshot).toEqual(payload.featureSnapshot);
  const features = collectAiPocketFeatureSnapshot({
    payload: replay,
    featurePolicy: 'causal-stationary',
  }).features;
  expect(features['registered.ticker.moneyGroup']).toBe('high');
  expect(features).not.toHaveProperty('registered.ticker.hours');
  expect(features).not.toHaveProperty('registered.ticker.asOf');
});

it('refuses to reconstruct new features from a legacy trimmed export', () => {
  const payload = buildAiPayloadByStrategy(signal());
  delete payload.featureSnapshot;
  const replay = extractSignalFromAiDatasetRow({
    signalId: 's',
    strategyName: 'Fixture',
    symbol: 'SOLUSDT',
    direction: 'LONG',
    timestamp: 1000,
    profit: 10,
    payload,
  });
  expect(() => buildAiPayloadByStrategy(replay)).toThrow(
    'no frozen AI features',
  );
  mockManifest.mockReturnValue({ name: 'Fixture', aiFeatures: [] });
  expect(() => buildAiPayloadByStrategy(replay)).not.toThrow();
});

it('round-trips pre-entry portfolio inputs and excludes observation metadata from pockets', () => {
  const s = signal();
  s.additionalIndicators = {
    portfolioContext: {
      schema: 'tradejs-portfolio-context/v1',
      asOf: 1000,
      policyId: 'fixture',
      positionCount: 2,
      pendingEntryCount: 1,
      longCount: 1,
      shortCount: 1,
      grossUnrealizedPnlR: -0.5,
      openStopRiskR: 2,
      largestPositionShare: 0.6,
      pricesComplete: true,
      unknownOwnershipCount: 0,
    },
  };
  const payload = buildAiPayloadByStrategy(s);
  expect(payload.featureSnapshot?.values['portfolio.positionCount']).toBe(2);
  payload.additionalIndicators = {};
  const reconstructed = extractSignalFromAiDatasetRow({
    signalId: 's',
    strategyName: 'Fixture',
    symbol: s.symbol,
    direction: 'LONG',
    timestamp: 1000,
    profit: 10,
    payload,
  });
  const replay = buildAiPayloadByStrategy(reconstructed);
  expect(replay.featureSnapshot).toEqual(payload.featureSnapshot);
  const { features } = collectAiPocketFeatureSnapshot({
    payload: replay,
    featurePolicy: 'causal-stationary',
  });
  expect(features['registered.portfolio.grossUnrealizedPnlR']).toBe(-0.5);
  expect(features['registered.portfolio.pendingEntryCount']).toBe(1);
  expect(features['registered.portfolio.asOf']).toBeUndefined();
  expect(features['registered.portfolio.policyId']).toBeUndefined();
  expect(
    features['registered.portfolio.unknownOwnershipCount'],
  ).toBeUndefined();
});

it('freezes news features for replay and keeps coverage and evidence out of discovery', () => {
  const s = signal();
  const features = {
    recentType: 'us.cpi' as const,
    upcomingType: null,
    minutesSinceRelease: 30,
    minutesToRelease: null,
    surprise: null,
    reactionBtcPct: 0.8,
    reactionRelativePct: -0.2,
    reactionBreadth: 0.6,
  };
  const base = {
    news: {
      asOf: 123,
      status: 'partial',
      events: [],
      coverage: ['bls'],
      features,
    },
    gateFeatures: { news: features },
  } as NonNullable<NonNullable<Signal['additionalIndicators']>['baseContext']>;
  s.additionalIndicators = { ...s.additionalIndicators, baseContext: base };
  const payload = buildAiPayloadByStrategy(s);
  const reconstructed = extractSignalFromAiDatasetRow({
    signalId: s.signalId,
    strategyName: 'Fixture',
    symbol: s.symbol,
    direction: 'LONG',
    timestamp: s.timestamp,
    profit: 10,
    payload: { ...payload, additionalIndicators: {} },
  });
  const replay = buildAiPayloadByStrategy(reconstructed);
  expect(replay.featureSnapshot).toEqual(payload.featureSnapshot);
  expect(replay.featureSnapshot?.values['news.minutesSinceRelease']).toBe(30);
  const discovered = collectAiPocketFeatureSnapshot({
    payload,
    featureProfile: 'compact',
    featurePolicy: 'causal-stationary',
  }).features;
  expect(discovered['registered.news.reactionRelativePct']).toBe(-0.2);
  expect(discovered['registered.news.recentType']).toBe('us.cpi');
  expect(
    Object.keys(discovered)
      .filter((key) => key.includes('news'))
      .every((key) => key.startsWith('registered.news.')),
  ).toBe(true);
});
