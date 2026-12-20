import type { AiPayload } from '@tradejs/types';
import {
  buildAiPocketMarkdownReport,
  classifyAiPocketCoverageFeaturePath,
  classifyAiPocketFeaturePath,
  collectAiPocketFeatureSnapshot,
  collectAiPocketFeatures,
  searchAiPockets,
  type AiPocketSearchRow,
} from '../lib/aiPocketSearch';
import {
  readAiPocketSearchCliOption,
  resolveAiPocketCadenceProfile,
  sealAiPocketTestPartition,
  splitAiPocketCoverageRowsByTimestamp,
  splitAiPocketResearchRowsByTimestamp,
} from '../lib/aiPocketSearchCli';
import { resolveAiPocketSearchCommandOptions } from '../lib/aiPocketSearch/commandOptions';
import { runAiPocketSearchResearch } from '../lib/aiPocketSearch/research';

describe('aiPocketSearch', () => {
  it('validates the exclusion expression before dataset preparation', () => {
    const resolve = (excludeFeaturePattern?: string) =>
      resolveAiPocketSearchCommandOptions({
        argv: [],
        flags: { excludeFeaturePattern },
      });
    expect(resolve().excludeFeaturePattern).toBeUndefined();
    expect(resolve('').excludeFeaturePattern).toBeUndefined();
    expect(resolve('marketBreadths').excludeFeaturePattern?.source).toBe(
      'marketBreadths',
    );
    expect(() => resolve('[')).toThrow('--excludeFeaturePattern');
  });

  it('excludes provenance paths before ranking and preserves allowed target setup features', () => {
    const target = 'additionalIndicators.targetContext.volumeRel20';
    const forbidden =
      'additionalIndicators.baseContext.relative.marketBreadths.top100.unchanged';
    const excluded: string[] = [];
    const options = resolveAiPocketSearchCommandOptions({
      argv: [],
      flags: {
        excludeFeaturePattern: 'marketBreadths|^derived\\.stopDistanceBps$',
      },
    });
    const rows: AiPocketSearchRow[] = Array.from({ length: 8 }, (_, index) => {
      const profitable = index < 4;
      const payload = {
        signal: {
          direction: 'LONG',
          prices: { currentPrice: 100, stopLossPrice: 98 },
        },
        additionalIndicators: {
          targetContext: { volumeRel20: profitable ? 2 : 0.5 },
          baseContext: {
            relative: {
              marketBreadths: { top100: { unchanged: profitable ? 20 : 1 } },
            },
          },
          profit: 123,
          tradeResult: { netProfit: 123 },
        },
      } as unknown as AiPayload;
      const defaults = {
        payload,
        featureProfile: 'all' as const,
        featurePolicy: 'causal-stationary' as const,
      };
      const baseline = collectAiPocketFeatureSnapshot(defaults);
      expect(
        collectAiPocketFeatureSnapshot({
          ...defaults,
          excludeFeaturePattern: undefined,
        }),
      ).toEqual(baseline);
      expect(baseline.features[forbidden]).toBeDefined();
      const snapshot = collectAiPocketFeatureSnapshot({
        ...defaults,
        excludeFeaturePattern: options.excludeFeaturePattern,
        onFeatureExcluded: ({ path, classification }) => {
          if (classification === 'operator-excluded') excluded.push(path);
        },
      });
      expect(snapshot.features[target]).toBe(profitable ? 2 : 0.5);
      expect(snapshot.features[forbidden]).toBeUndefined();
      expect(snapshot.features['derived.stopDistanceBps']).toBeUndefined();
      expect(
        Object.keys(snapshot.features).some((key) =>
          /profit|tradeResult/i.test(key),
        ),
      ).toBe(false);
      return {
        profit: profitable ? 4 : -2,
        profitableTrade: profitable,
        aiApproved: false,
        quality: 2,
        timestamp: index,
        features: snapshot.features,
      };
    });
    const result = searchAiPockets(rows, {
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 1,
      maxCombinations: 20,
    });
    expect(result.predicates.length).toBeGreaterThan(0);
    expect(
      result.predicates.every((predicate) => predicate.featureKey === target),
    ).toBe(true);
    expect(result.stats.atomicPredicatesUsed).toBe(1);
    expect(excluded).toContain(
      'additionalIndicators.baseContext.relative.marketBreadths',
    );
  });

  it('applies exclusion to derived paths without weakening outcome filtering in all mode', () => {
    const payload = {
      signal: {
        direction: 'LONG',
        prices: { currentPrice: 100, stopLossPrice: 98 },
      },
      additionalIndicators: {
        targetContext: { volumeRel20: 2 },
        outcome: { volumeRel20: 3 },
        profit: 4,
      },
    } as unknown as AiPayload;
    const events: string[] = [];
    const expression = /^derived\./g;
    const snapshot = collectAiPocketFeatureSnapshot({
      payload,
      featurePolicy: 'all',
      excludeFeaturePattern: expression,
      onFeatureExcluded: ({ path, classification }) => {
        if (classification === 'operator-excluded') events.push(path);
      },
    });
    expect(
      snapshot.features['additionalIndicators.targetContext.volumeRel20'],
    ).toBe(2);
    expect(
      Object.keys(snapshot.features).some((key) =>
        /^(derived\.)|outcome|profit/i.test(key),
      ),
    ).toBe(false);
    expect(events).toContain('derived.directIndicatorSupportCount');
    expect(events).toContain('derived.stopDistanceBps');
    expect(
      collectAiPocketFeatureSnapshot({
        payload,
        featurePolicy: 'all',
        excludeFeaturePattern: expression,
      }),
    ).toEqual(snapshot);
    expect(expression.lastIndex).toBe(0);
  });

  it('normalizes command options without leaking argv parsing into the workflow', () => {
    const argv = [
      'node',
      'ai-pocket-search',
      '--minProfitFactor=1.35',
      '-m',
      '12',
      '-V',
      '0.2',
      '-T',
      '0.1',
      '-U',
      '0.3',
    ];

    const options = resolveAiPocketSearchCommandOptions({
      argv,
      flags: {
        recent: 50,
        qualityThresholds: '3,4,5',
        scope: 'approved',
        objective: 'auto',
        minSupport: 12,
        minProfitFactor: 1,
        validationSplit: 1,
        testSplit: 1,
        sealTest: true,
        maxEventCountShare: 1,
      },
    });

    expect(options).toEqual(
      expect.objectContaining({
        recent: 50,
        qualityThresholds: [3, 4, 5],
        scope: 'approved',
        objective: 'filter-gate',
        explicitMinSupport: 12,
        minProfitFactor: 1.35,
        validationSplit: 0.2,
        testSplit: 0.1,
        sealTest: true,
        maxEventCountShare: 0.3,
        explicitMaxEventCountShare: true,
      }),
    );
  });

  it('keeps dataset partition and search behavior behind the research boundary', () => {
    const options = resolveAiPocketSearchCommandOptions({
      argv: ['node', 'ai-pocket-search', '-m', '1', '-V', '0.25', '-T', '0.25'],
      flags: {
        recent: 0,
        qualityThresholds: '4',
        scope: 'all',
        maxDepth: 1,
        minSupport: 1,
        minProfitFactor: 0,
        minWinRate: 0,
        minTotalProfit: 0,
        maxAtomicPredicates: 10,
        maxCombinations: 20,
        validationSplit: 0.25,
        testSplit: 0.25,
        sealTest: true,
        maxBatch: 0,
        maxEventCountShare: 1,
        maxSymbolCountShare: 1,
        objective: 'standalone',
        dedupeEquivalentSelections: true,
        top: 10,
        featurePolicy: 'all',
        coverageMode: 'full',
        cadenceMode: 'fixed',
      },
    });
    const rows: AiPocketSearchRow[] = Array.from({ length: 8 }, (_, index) => ({
      profit: index % 2 === 0 ? 5 : -2,
      profitableTrade: index % 2 === 0,
      aiApproved: index % 2 === 0,
      quality: index % 2 === 0 ? 5 : 2,
      timestamp: index,
      features: { alternating: index % 2 === 0 },
      exitTimestamp: index,
    }));
    const progress: string[] = [];

    const result = runAiPocketSearchResearch({
      rows,
      options,
      onProgress: ({ label, progress: event }) => {
        progress.push(`${label}:${event.phase}`);
      },
    });

    expect(result).toEqual(
      expect.objectContaining({
        scopeRows: rows.slice(0, 6),
        trainRows: rows.slice(0, 4),
        validationRows: rows.slice(4, 6),
        testRows: [],
        sealedTest: {
          sealed: true,
          rows: 2,
          events: 2,
          startTimestamp: 6,
          endTimestamp: 7,
        },
        coverageSearches: [],
      }),
    );
    expect(result.currentGateSummary.approved).toBe(3);
    expect(progress).toContain('full:combinations');
  });

  it('adapts discovery thresholds for sparse independent events', () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const trainRows = Array.from({ length: 40 }, (_, index) => ({
      timestamp: index * 5 * dayMs,
    }));
    const validationRows = Array.from({ length: 10 }, (_, index) => ({
      timestamp: (200 + index * 5) * dayMs,
    }));

    const profile = resolveAiPocketCadenceProfile({
      trainRows,
      validationRows,
    });

    expect(profile).toEqual(
      expect.objectContaining({
        mode: 'auto',
        lowCadence: true,
        adaptiveThresholds: true,
        trainEvents: 40,
        validationEvents: 10,
        minSupport: 4,
        minEvents: 3,
        minValidationSupport: 3,
        minValidationEvents: 3,
        maxEventCountShare: 1 / 3,
      }),
    );
    expect(profile.trainEventsPerDay).toBeCloseTo(40 / 195);
  });

  it('keeps fixed and explicit cadence thresholds unchanged', () => {
    const rows = Array.from({ length: 40 }, (_, timestamp) => ({ timestamp }));

    const fixed = resolveAiPocketCadenceProfile({
      trainRows: rows,
      validationRows: rows.slice(0, 10),
      mode: 'fixed',
    });
    const explicit = resolveAiPocketCadenceProfile({
      trainRows: rows,
      validationRows: rows.slice(0, 10),
      minSupport: 12,
      minEvents: 9,
      minValidationSupport: 4,
      minValidationEvents: 4,
      maxEventCountShare: 0.2,
      explicitMaxEventCountShare: true,
    });

    expect(fixed).toEqual(
      expect.objectContaining({
        adaptiveThresholds: false,
        minSupport: 20,
        minEvents: 10,
        minValidationSupport: 3,
        minValidationEvents: 2,
        maxEventCountShare: 0.25,
      }),
    );
    expect(explicit).toEqual(
      expect.objectContaining({
        adaptiveThresholds: false,
        minSupport: 12,
        minEvents: 9,
        minValidationSupport: 4,
        minValidationEvents: 4,
        maxEventCountShare: 0.2,
      }),
    );
  });

  it('preserves fractional research thresholds passed through the CLI parser', () => {
    const argv = [
      'node',
      'ai-pocket-search',
      '--minProfitFactor=1.35',
      '-V',
      '0.2',
    ];

    expect(
      Number(
        readAiPocketSearchCliOption({
          argv,
          longName: 'minProfitFactor',
          shortName: 'F',
        }),
      ),
    ).toBe(1.35);
    expect(
      Number(
        readAiPocketSearchCliOption({
          argv,
          longName: 'validationSplit',
          shortName: 'V',
        }),
      ),
    ).toBe(0.2);
  });

  it('keeps timestamp groups intact across train, tuning, and untouched test', () => {
    const rows = [
      { id: 'a1', timestamp: 1 },
      { id: 'a2', timestamp: 1 },
      { id: 'b', timestamp: 2 },
      { id: 'c', timestamp: 3 },
      { id: 'd', timestamp: 4 },
      { id: 'e', timestamp: 5 },
    ];

    const split = splitAiPocketResearchRowsByTimestamp(
      rows.map((r) => ({ ...r, exitTimestamp: r.timestamp })),
      0.2,
      0.2,
    );

    expect(split.trainRows.map((row) => row.id)).toEqual([
      'a1',
      'a2',
      'b',
      'c',
    ]);
    expect(split.validationRows.map((row) => row.id)).toEqual(['d']);
    expect(split.testRows.map((row) => row.id)).toEqual(['e']);
  });

  it('seals the test partition from discovery while retaining immutable bounds', () => {
    const split = {
      trainRows: [{ id: 'train', timestamp: 1 }],
      validationRows: [{ id: 'tuning', timestamp: 2 }],
      testRows: [
        { id: 'test-a', timestamp: 3 },
        { id: 'test-b', timestamp: 3 },
        { id: 'test-c', timestamp: 4 },
      ],
    };

    expect(sealAiPocketTestPartition(split, true)).toEqual({
      discoveryRows: [split.trainRows[0], split.validationRows[0]],
      searchTestRows: [],
      evidence: {
        sealed: true,
        rows: 3,
        events: 2,
        startTimestamp: 3,
        endTimestamp: 4,
      },
    });
    expect(sealAiPocketTestPartition(split, false)).toEqual({
      discoveryRows: [
        split.trainRows[0],
        split.validationRows[0],
        ...split.testRows,
      ],
      searchTestRows: split.testRows,
      evidence: {
        sealed: false,
        rows: 3,
        events: 2,
        startTimestamp: 3,
        endTimestamp: 4,
      },
    });
  });

  it('collects causal payload fields and derived directional indicator support', () => {
    const payload = {
      signal: {
        symbol: 'BTCUSDT',
        signalId: 's1',
        interval: '60',
        direction: 'LONG',
        timestamp: 1000,
        strategy: 'LiquidityZones',
        prices: {
          currentPrice: 100,
          takeProfitPrice: 110,
          stopLossPrice: 95,
        },
      },
      figures: {},
      indicators: {
        legacy: {
          maFast: 91,
        },
      },
      additionalIndicators: {
        baseContext: {
          candle: {
            close: 100,
          },
          prevCandle: {
            close: 99,
          },
          raw: {
            price: {
              current: 100,
            },
            trend: {
              maFast: 95,
              maSlow: 90,
            },
            momentum: {
              macd: {
                histogram: 1.2,
                slope: 0.1,
              },
            },
            participation: {
              obv: {
                slope: 5,
              },
            },
          },
          derivatives: {
            referenceContexts: {
              BTCUSDT: {
                fundingRate: 0.01,
              },
            },
            summary: {
              pressure: 'neutral',
            },
          },
          liquidityZonesContext: {
            approvalAllowedNow: true,
            deterministicQuality: 5,
            maxAllowedQuality: 5,
            q4ContinuationRecoveryAllowed: true,
          },
          tradeResult: {
            profit: 500,
          },
        },
        marketContext: {
          relative: {
            benchmark: {
              trend: 'bull',
            },
          },
        },
      },
    } satisfies AiPayload;

    const features = collectAiPocketFeatures({
      payload,
      gateContext: {
        approvalAllowedNow: true,
        quality: 5,
      },
      featureProfile: 'compact',
    });

    expect(features['signal.direction']).toBe('LONG');
    expect(features['indicators.legacy.maFast']).toBeUndefined();
    expect(
      features['additionalIndicators.marketContext.relative.benchmark.trend'],
    ).toBeUndefined();
    expect(features['additionalIndicators.baseContext.candle.close']).toBe(
      undefined,
    );
    expect(
      features[
        'additionalIndicators.baseContext.derivatives.referenceContexts.BTCUSDT.fundingRate'
      ],
    ).toBeUndefined();
    expect(
      features['additionalIndicators.baseContext.derivatives.summary.pressure'],
    ).toBe('neutral');
    expect(
      features['additionalIndicators.baseContext.tradeResult.profit'],
    ).toBeUndefined();
    expect(features['gate.quality']).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.liquidityZonesContext.approvalAllowedNow'
      ],
    ).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.liquidityZonesContext.maxAllowedQuality'
      ],
    ).toBeUndefined();
    expect(features['derived.maFastAligned']).toBe(true);
    expect(features['derived.maSlowAligned']).toBe(true);
    expect(features['derived.macdHistogramAligned']).toBe(true);
    expect(features['derived.obvSlopeAligned']).toBe(true);
    expect(features['derived.directIndicatorSupportCount']).toBe(6);
    expect(features['derived.stopDistanceBps']).toBe(500);
    expect(features['derived.takeProfitDistanceBps']).toBe(1000);

    const broadFeatures = collectAiPocketFeatures({
      payload,
    });
    expect(broadFeatures['indicators.legacy.maFast']).toBe(91);
    expect(
      broadFeatures[
        'additionalIndicators.marketContext.relative.benchmark.trend'
      ],
    ).toBe('bull');
    expect(broadFeatures['additionalIndicators.baseContext.candle.close']).toBe(
      100,
    );
  });

  it('keeps only causal stationary evidence under the research feature policy', () => {
    const payload = {
      signal: {
        symbol: 'ETHUSDT',
        signalId: 'stationary-policy',
        interval: '15',
        direction: 'SHORT',
        timestamp: 123456,
        strategy: 'DoubleTap',
        prices: {
          currentPrice: 3500,
          takeProfitPrice: 3400,
          stopLossPrice: 3550,
        },
      },
      figures: {},
      indicators: {},
      additionalIndicators: {
        baseContext: {
          raw: {
            price: { current: 3500 },
            trend: { ma5: 3490 },
          },
          regime: { trend: 'down' },
          relative: { targetVsEth: { ratioReturn24h: -0.03 } },
          derivatives: {
            referenceContexts: {
              ETHUSDT: {
                intervals: {
                  '15m': {
                    points: 176,
                    asOfTs: 123456,
                    fundingRateChangePct: 0.1,
                  },
                },
              },
            },
          },
          doubleTapGateFeatures: {
            setupScore: 4,
            approvalPocket: 'q4',
            geometry: {
              patternHeightPct: 2.5,
              approvalHint: true,
            },
            path: {
              tapSpacingBars: 18,
            },
          },
        },
      },
    } satisfies AiPayload;

    const exclusions: Array<{ path: string; classification: string }> = [];
    const features = collectAiPocketFeatures({
      payload,
      featurePolicy: 'causal-stationary',
      onFeatureExcluded: (event) => exclusions.push(event),
    });

    expect(features['signal.direction']).toBe('SHORT');
    expect(features['signal.symbol']).toBeUndefined();
    expect(features['signal.interval']).toBeUndefined();
    expect(features['additionalIndicators.baseContext.raw.price.current']).toBe(
      undefined,
    );
    expect(features['additionalIndicators.baseContext.raw.trend.ma5']).toBe(
      undefined,
    );
    expect(
      features[
        'additionalIndicators.baseContext.derivatives.referenceContexts.ETHUSDT.intervals.15m.points'
      ],
    ).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.derivatives.referenceContexts.ETHUSDT.intervals.15m.asOfTs'
      ],
    ).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.derivatives.referenceContexts.ETHUSDT.intervals.15m.fundingRateChangePct'
      ],
    ).toBe(0.1);
    expect(
      features[
        'additionalIndicators.baseContext.relative.targetVsEth.ratioReturn24h'
      ],
    ).toBe(-0.03);
    expect(features['additionalIndicators.baseContext.regime.trend']).toBe(
      'down',
    );
    expect(
      features[
        'additionalIndicators.baseContext.doubleTapGateFeatures.setupScore'
      ],
    ).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.doubleTapGateFeatures.geometry.patternHeightPct'
      ],
    ).toBe(2.5);
    expect(
      features[
        'additionalIndicators.baseContext.doubleTapGateFeatures.path.tapSpacingBars'
      ],
    ).toBe(18);
    expect(
      features[
        'additionalIndicators.baseContext.doubleTapGateFeatures.approvalPocket'
      ],
    ).toBeUndefined();
    expect(
      features[
        'additionalIndicators.baseContext.doubleTapGateFeatures.geometry.approvalHint'
      ],
    ).toBeUndefined();
    expect(classifyAiPocketFeaturePath('context.points')).toBe('data-quality');
    expect(classifyAiPocketFeaturePath('context.raw.price.current')).toBe(
      'raw-nonstationary',
    );
    expect(classifyAiPocketFeaturePath('context.derivatives.liqLong')).toBe(
      'raw-nonstationary',
    );
    expect(classifyAiPocketFeaturePath('context.derivatives.liqTotal')).toBe(
      'raw-nonstationary',
    );
    expect(
      classifyAiPocketFeaturePath(
        'additionalIndicators.baseContext.structure.srZones.nearestResistance.level',
      ),
    ).toBe('raw-nonstationary');
    expect(classifyAiPocketFeaturePath('context.tradeFlow.available')).toBe(
      'data-quality',
    );
    expect(classifyAiPocketFeaturePath('context.takerBuyBaseVolume')).toBe(
      'raw-nonstationary',
    );
    expect(
      classifyAiPocketFeaturePath(
        'additionalIndicators.baseContext.doubleTapGateFeatures.geometry.patternHeightPct',
      ),
    ).toBe('eligible');
    expect(
      classifyAiPocketFeaturePath(
        'additionalIndicators.baseContext.doubleTapGateFeatures.approvalPocket',
      ),
    ).toBe('derived-policy');
    expect(
      classifyAiPocketFeaturePath(
        'additionalIndicators.baseContext.doubleTapGateFeatures.geometry.approvalHint',
      ),
    ).toBe('derived-policy');
    expect(exclusions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: expect.stringContaining('points'),
          classification: 'data-quality',
        }),
        expect.objectContaining({
          path: expect.stringContaining('doubleTapGateFeatures'),
          classification: 'derived-policy',
        }),
      ]),
    );
  });

  it('treats missing external context as coverage metadata, not market state', () => {
    const missingPayload = {
      signal: {
        symbol: 'ETHUSDT',
        signalId: 'missing-context',
        interval: '15',
        direction: 'LONG',
        timestamp: 1,
        strategy: 'TrendShift',
      },
      figures: {},
      indicators: {},
      additionalIndicators: {
        baseContext: {
          derivatives: {
            intervals: {},
            summary: {
              pressure: 'neutral',
              riskFlags: ['missing_derivatives'],
            },
          },
          relative: {},
        },
        trendShiftContext: {
          derivativesPressure: 'neutral',
        },
      },
    } as AiPayload;

    const missing = collectAiPocketFeatureSnapshot({
      payload: missingPayload,
      featurePolicy: 'causal-stationary',
    });

    expect(missing.featureCoverage).toEqual({
      cmc: false,
      coinalyze: false,
    });
    expect(
      missing.features[
        'additionalIndicators.baseContext.derivatives.summary.pressure'
      ],
    ).toBeUndefined();
    expect(
      missing.features[
        'additionalIndicators.trendShiftContext.derivativesPressure'
      ],
    ).toBeUndefined();

    const referenceOnlyPayload = {
      ...missingPayload,
      additionalIndicators: {
        baseContext: {
          derivatives: {
            intervals: {},
            summary: {
              pressure: 'neutral',
              riskFlags: ['missing_derivatives'],
            },
            referenceContexts: {
              ETHUSDT: {
                intervals: {
                  '1h': {
                    stale: false,
                    fundingRateChangePct: 0.1,
                  },
                },
                summary: { riskFlags: [] },
              },
            },
          },
          relative: {},
        },
      },
    } as AiPayload;
    const referenceOnly = collectAiPocketFeatureSnapshot({
      payload: referenceOnlyPayload,
      featurePolicy: 'causal-stationary',
    });

    expect(referenceOnly.featureCoverage.coinalyze).toBe(true);
    expect(
      referenceOnly.features[
        'additionalIndicators.baseContext.derivatives.summary.pressure'
      ],
    ).toBeUndefined();
    expect(
      referenceOnly.features[
        'additionalIndicators.baseContext.derivatives.referenceContexts.ETHUSDT.intervals.1h.fundingRateChangePct'
      ],
    ).toBe(0.1);

    const availablePayload = {
      ...missingPayload,
      additionalIndicators: {
        baseContext: {
          derivatives: {
            intervals: {
              '1h': {
                stale: false,
                points: 120,
                oiChangePct1h: 0.25,
              },
            },
            summary: {
              pressure: 'neutral',
              riskFlags: [],
            },
          },
          relative: {
            cmcGlobal: {
              source: 'coinmarketcap_global',
              stale: false,
              btcDominanceChange24hPct: 0.4,
            },
          },
        },
      },
    } as AiPayload;
    const available = collectAiPocketFeatureSnapshot({
      payload: availablePayload,
      featurePolicy: 'causal-stationary',
    });

    expect(available.featureCoverage).toEqual({
      cmc: true,
      coinalyze: true,
    });
    expect(
      available.features[
        'additionalIndicators.baseContext.derivatives.intervals.1h.oiChangePct1h'
      ],
    ).toBe(0.25);
    expect(
      available.features[
        'additionalIndicators.baseContext.derivatives.intervals.1h.points'
      ],
    ).toBeUndefined();
    expect(
      classifyAiPocketCoverageFeaturePath(
        'additionalIndicators.baseContext.relative.cmcGlobal.btcDominanceChange24hPct',
      ),
    ).toBe('cmc');
    expect(
      classifyAiPocketCoverageFeaturePath(
        'additionalIndicators.baseContext.derivatives.intervals.1h.oiChangePct1h',
      ),
    ).toBe('coinalyze');
    expect(
      classifyAiPocketCoverageFeaturePath(
        'additionalIndicators.trendShiftContext.shortAsiaLowCmcBreadthRisk',
      ),
    ).toBe('cmc');
  });

  it('splits partial provider history inside its own coverage cohort', () => {
    const derivativesFeature =
      'additionalIndicators.baseContext.derivatives.intervals.1h.oiChangePct1h';
    const rows: AiPocketSearchRow[] = Array.from({ length: 60 }, (_, index) => {
      const covered = index >= 51;
      const coveredIndex = index - 51;
      const positive = covered && coveredIndex < 6;
      const features: AiPocketSearchRow['features'] = {};
      if (covered) {
        features[derivativesFeature] = positive ? 2 : -2;
      }
      return {
        profit: positive ? 10 : -5,
        profitableTrade: positive,
        aiApproved: false,
        quality: 2,
        timestamp: index,
        featureCoverage: {
          cmc: false,
          coinalyze: covered,
        },
        features,
      };
    });
    const globalSplit = splitAiPocketResearchRowsByTimestamp(rows, 0.25);
    const cohortSplit = splitAiPocketCoverageRowsByTimestamp(
      rows,
      'coinalyze',
      0.25,
    );

    expect(globalSplit.trainRows).toHaveLength(45);
    expect(
      globalSplit.trainRows.some(
        (row) => row.featureCoverage?.coinalyze === true,
      ),
    ).toBe(false);
    expect(cohortSplit.trainRows).toHaveLength(7);
    expect(cohortSplit.validationRows).toHaveLength(2);

    const globalSearch = searchAiPockets(globalSplit.trainRows, {
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      requiredFeatureFamilies: ['coinalyze'],
    });
    const cohortSearch = searchAiPockets(cohortSplit.trainRows, {
      validationRows: cohortSplit.validationRows,
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      requiredFeatureFamilies: ['coinalyze'],
    });

    expect(globalSearch.predicates).toHaveLength(0);
    expect(cohortSearch.predicates.length).toBeGreaterThan(0);
    expect(cohortSearch.positivePockets.length).toBeGreaterThan(0);
    expect(
      cohortSearch.positivePockets.every((pocket) =>
        pocket.predicates.some(
          (predicate) => predicate.featureKey === derivativesFeature,
        ),
      ),
    ).toBe(true);
  });

  it('keeps external-provider predicates out of the full-history search', () => {
    const rows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: false,
        quality: 2,
        timestamp: 1,
        features: {
          'additionalIndicators.baseContext.regime.trend': 'up',
          'additionalIndicators.baseContext.derivatives.summary.pressure':
            'short_flush',
        },
      },
      {
        profit: 8,
        profitableTrade: true,
        aiApproved: false,
        quality: 2,
        timestamp: 2,
        features: {
          'additionalIndicators.baseContext.regime.trend': 'up',
          'additionalIndicators.baseContext.derivatives.summary.pressure':
            'short_flush',
        },
      },
      {
        profit: -5,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 3,
        features: {
          'additionalIndicators.baseContext.regime.trend': 'down',
          'additionalIndicators.baseContext.derivatives.summary.pressure':
            'neutral',
        },
      },
    ];

    const result = searchAiPockets(rows, {
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      excludedFeatureFamilies: ['cmc', 'coinalyze'],
    });

    expect(result.stats.excludedFeatureFamilies).toEqual(['cmc', 'coinalyze']);
    expect(
      result.predicates.every(
        (predicate) =>
          classifyAiPocketCoverageFeaturePath(predicate.featureKey) == null,
      ),
    ).toBe(true);
  });

  it('summarizes independent events and rejects concentrated timestamp batches', () => {
    const rows: AiPocketSearchRow[] = [
      ...[1, 2, 3, 4].map((profit, index) => ({
        profit,
        profitableTrade: true,
        aiApproved: false,
        quality: 2,
        timestamp: 100,
        symbol: `S${index}`,
        features: { batch: true },
      })),
      {
        profit: -2,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 200,
        symbol: 'X',
        features: { batch: false },
      },
    ];

    const unrestricted = searchAiPockets(rows, {
      minSupport: 4,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    });
    const eventGuarded = searchAiPockets(rows, {
      minSupport: 4,
      minEvents: 2,
      maxBatch: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    });

    expect(unrestricted.positivePockets[0].summary).toEqual(
      expect.objectContaining({
        support: 4,
        events: 1,
        maxBatch: 4,
        eventBalancedProfit: 2.5,
      }),
    );
    expect(eventGuarded.positivePockets).toHaveLength(0);
  });

  it('scores add-to-gate pockets against q4+ and blocks risk regressions', () => {
    const baselineRows: AiPocketSearchRow[] = [
      {
        signalId: 'base-win',
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 4,
        timestamp: 1,
        features: {},
      },
      {
        signalId: 'base-loss',
        profit: -2,
        profitableTrade: false,
        aiApproved: true,
        quality: 4,
        timestamp: 2,
        features: {},
      },
    ];
    const candidateRows: AiPocketSearchRow[] = [
      {
        profit: 8,
        profitableTrade: true,
        aiApproved: false,
        quality: 2,
        timestamp: 3,
        features: { recovery: true },
      },
      {
        profit: -5,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 4,
        features: { recovery: true },
      },
      {
        profit: -1,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 5,
        features: { recovery: false },
      },
    ];
    const options = {
      objective: 'add-to-gate' as const,
      baselineRows,
      minSupport: 2,
      minProfitFactor: 1,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    };

    const guarded = searchAiPockets(candidateRows, options);
    const exploratory = searchAiPockets(candidateRows, {
      ...options,
      allowRiskRegression: true,
    });

    expect(guarded.objective).toBe('add-to-gate');
    expect(guarded.objectiveBaseline).toEqual(
      expect.objectContaining({ totalProfit: 8, profitFactor: 5 }),
    );
    expect(guarded.positivePockets).toHaveLength(0);
    expect(exploratory.positivePockets[0]).toEqual(
      expect.objectContaining({
        condition: 'recovery == true',
        summary: expect.objectContaining({ totalProfit: 3 }),
        objectiveSummary: expect.objectContaining({ totalProfit: 11 }),
      }),
    );
  });

  it('finds profitable bounded numeric ranges', () => {
    const rows: AiPocketSearchRow[] = Array.from({ length: 10 }, (_, value) => {
      const profit = value >= 3 && value <= 6 ? 10 : -10;
      return {
        profit,
        profitableTrade: profit > 0,
        aiApproved: false,
        quality: 2,
        timestamp: value,
        features: { value },
      };
    });

    const result = searchAiPockets(rows, {
      minSupport: 4,
      minProfitFactor: 1.1,
      maxDepth: 2,
      maxAtomicPredicates: 20,
      maxCombinations: 200,
      dedupeEquivalentSelections: false,
      top: 20,
    });

    expect(
      result.positivePockets.some(
        (pocket) =>
          pocket.predicates.length === 2 &&
          pocket.predicates.every(
            (predicate) => predicate.featureKey === 'value',
          ) &&
          pocket.predicates.some((predicate) => predicate.op === '>=') &&
          pocket.predicates.some((predicate) => predicate.op === '<=') &&
          pocket.summary.totalProfit === 40,
      ),
    ).toBe(true);
  });

  it('finds profitable and losing pockets across predicate combinations', () => {
    const rows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        direction: 'SHORT',
        timestamp: 0,
        symbol: 'A',
        features: { a: true, b: 'x', n: 5 },
      },
      {
        profit: 8,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        direction: 'SHORT',
        timestamp: 1,
        symbol: 'B',
        features: { a: true, b: 'x', n: 4 },
      },
      {
        profit: -2,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        direction: 'SHORT',
        timestamp: 2,
        symbol: 'C',
        features: { a: true, b: 'y', n: 1 },
      },
      {
        profit: -6,
        profitableTrade: false,
        aiApproved: false,
        quality: 1,
        direction: 'LONG',
        timestamp: 3,
        symbol: 'D',
        features: { a: false, b: 'x', n: 5 },
      },
      {
        profit: -5,
        profitableTrade: false,
        aiApproved: false,
        quality: 1,
        direction: 'LONG',
        timestamp: 4,
        symbol: 'E',
        features: { a: false, b: 'y', n: 0 },
      },
      {
        profit: 3,
        profitableTrade: true,
        aiApproved: true,
        quality: 4,
        direction: 'SHORT',
        timestamp: 5,
        symbol: 'F',
        features: { a: true, b: 'x', n: 6 },
      },
    ];

    const result = searchAiPockets(rows, {
      minSupport: 2,
      minProfitFactor: 1.1,
      maxDepth: 2,
      maxAtomicPredicates: 20,
      maxCombinations: 200,
      dedupeEquivalentSelections: false,
      top: 10,
    });

    expect(
      result.positivePockets.some(
        (pocket) =>
          pocket.condition.includes('a == true') &&
          pocket.condition.includes('b == "x"') &&
          pocket.summary.totalProfit === 21,
      ),
    ).toBe(true);
    expect(
      result.negativePockets.some(
        (pocket) =>
          pocket.condition.includes('a == false') &&
          pocket.summary.totalProfit === -11,
      ),
    ).toBe(true);
    expect(result.predicates[0]).not.toHaveProperty('atomSummary');
    expect(result.positivePockets[0].predicates[0]).not.toHaveProperty('mask');
  });

  it('deduplicates equivalent row-selection pockets', () => {
    const rows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 0,
        features: { a: true, aliasA: true },
      },
      {
        profit: 8,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 1,
        features: { a: true, aliasA: true },
      },
      {
        profit: -4,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 2,
        features: { a: false, aliasA: false },
      },
      {
        profit: -3,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 3,
        features: { a: false, aliasA: false },
      },
    ];

    const deduped = searchAiPockets(rows, {
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      top: 10,
    });
    const notDeduped = searchAiPockets(rows, {
      minSupport: 2,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      dedupeEquivalentSelections: false,
      top: 10,
    });

    expect(deduped.positivePockets).toHaveLength(1);
    expect(notDeduped.positivePockets.length).toBeGreaterThan(
      deduped.positivePockets.length,
    );
    expect(deduped.stats.duplicatePocketsSkipped).toBeGreaterThan(0);
  });

  it('evaluates pocket candidates on validation rows', () => {
    const trainRows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 0,
        features: { a: true },
      },
      {
        profit: 8,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 1,
        features: { a: true },
      },
      {
        profit: -3,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 2,
        features: { a: false },
      },
    ];
    const validationRows: AiPocketSearchRow[] = [
      {
        profit: -5,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 3,
        features: { a: true },
      },
      {
        profit: 2,
        profitableTrade: true,
        aiApproved: true,
        quality: 4,
        timestamp: 4,
        features: { a: false },
      },
    ];
    const testRows: AiPocketSearchRow[] = [
      {
        profit: 3,
        profitableTrade: true,
        aiApproved: false,
        quality: 2,
        timestamp: 5,
        features: { a: true },
      },
    ];

    const result = searchAiPockets(trainRows, {
      validationRows,
      testRows,
      minSupport: 2,
      minValidationSupport: 1,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      top: 10,
    });
    const validationGuarded = searchAiPockets(trainRows, {
      validationRows,
      testRows,
      minSupport: 2,
      minValidationSupport: 1,
      requireValidationEligibility: true,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
      top: 10,
    });

    expect(result.validationBaseline?.support).toBe(2);
    expect(result.stats.validationRows).toBe(2);
    expect(result.stats.testRows).toBe(1);
    expect(result.positivePockets[0].validationSummary).toEqual(
      expect.objectContaining({
        support: 1,
        totalProfit: -5,
      }),
    );
    expect(result.positivePockets[0].testSummary).toEqual(
      expect.objectContaining({ support: 1, totalProfit: 3 }),
    );
    expect(validationGuarded.positivePockets).toHaveLength(0);
  });

  it('emits search progress updates', () => {
    const rows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 0,
        features: { a: true, b: 'x', c: 1 },
      },
      {
        profit: -2,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 1,
        features: { a: true, b: 'y', c: 2 },
      },
      {
        profit: 4,
        profitableTrade: true,
        aiApproved: true,
        quality: 4,
        timestamp: 2,
        features: { a: false, b: 'x', c: 3 },
      },
      {
        profit: -3,
        profitableTrade: false,
        aiApproved: false,
        quality: 1,
        timestamp: 3,
        features: { a: false, b: 'y', c: 4 },
      },
    ];
    const progress: Array<{
      phase: string;
      current: number;
      total: number;
      done: boolean;
    }> = [];

    const result = searchAiPockets(rows, {
      minSupport: 1,
      maxDepth: 2,
      maxAtomicPredicates: 12,
      maxCombinations: 100,
      progressInterval: 1,
      onProgress: (event) => {
        progress.push({
          phase: event.phase,
          current: event.current,
          total: event.total,
          done: event.done,
        });
      },
    });

    expect(result.stats.estimatedCombinations).toBeGreaterThan(0);
    expect(progress.length).toBeGreaterThan(0);
    expect(new Set(progress.map((event) => event.phase))).toEqual(
      new Set(['features', 'predicates', 'masks', 'combinations']),
    );
    expect(progress.at(-1)).toEqual(
      expect.objectContaining({
        done: true,
      }),
    );
    expect(progress.at(-1)!.current).toBeLessThanOrEqual(
      progress.at(-1)!.total,
    );
  });

  it('marks small pockets as research-only and requires an untouched test', () => {
    const rows: AiPocketSearchRow[] = Array.from({ length: 12 }, (_, index) => {
      const selected = index < 8;
      return {
        profit: selected ? 5 : -2,
        profitableTrade: selected,
        aiApproved: selected,
        quality: selected ? 5 : 2,
        timestamp: index,
        features: { sparseSignal: selected },
      };
    });

    const result = searchAiPockets(rows, {
      minSupport: 3,
      minEvents: 3,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    });

    expect(result.positivePockets[0]).toEqual(
      expect.objectContaining({
        readiness: 'research-only',
        readinessReasons: ['train events 8 < 25', 'untouched test missing'],
      }),
    );
  });

  it('requires 25 train and test events for production-candidate status', () => {
    const buildRows = (timestampOffset: number): AiPocketSearchRow[] =>
      Array.from({ length: 50 }, (_, index) => {
        const selected = index < 25;
        return {
          profit: selected ? 5 : -2,
          profitableTrade: selected,
          aiApproved: selected,
          quality: selected ? 5 : 2,
          timestamp: timestampOffset + index,
          features: { stableSignal: selected },
        };
      });
    const trainRows = buildRows(0);
    const testRows = buildRows(100);

    const result = searchAiPockets(trainRows, {
      testRows,
      minSupport: 25,
      minEvents: 25,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    });
    const pocket = result.positivePockets.find((candidate) =>
      candidate.condition.includes('stableSignal == true'),
    );

    expect(pocket).toEqual(
      expect.objectContaining({
        readiness: 'production-candidate',
        readinessReasons: [],
        summary: expect.objectContaining({ events: 25 }),
        testSummary: expect.objectContaining({ events: 25 }),
      }),
    );
  });

  it('builds a markdown report with run, baseline, and pocket sections', () => {
    const rows: AiPocketSearchRow[] = [
      {
        profit: 10,
        profitableTrade: true,
        aiApproved: true,
        quality: 5,
        timestamp: 0,
        symbol: 'A',
        features: { a: true, b: 'x' },
      },
      {
        profit: -3,
        profitableTrade: false,
        aiApproved: false,
        quality: 2,
        timestamp: 1,
        symbol: 'B',
        features: { a: false, b: 'y' },
      },
    ];
    const search = searchAiPockets(rows, {
      minSupport: 1,
      maxDepth: 1,
      maxAtomicPredicates: 10,
      maxCombinations: 20,
    });

    const markdown = buildAiPocketMarkdownReport({
      generatedAt: 0,
      run: {
        strategy: 'Example',
        filePaths: ['data/ai/export/example.jsonl'],
        sourceRows: 2,
        selectedRows: 2,
        evaluatedRows: 2,
        scope: 'all',
        direction: null,
        scopeRows: 2,
        trainRows: 2,
        validationRows: 0,
        testRows: 0,
        scanned: 2,
        dateSkipped: 0,
        failed: 0,
        recent: 0,
        skip: 0,
        since: null,
        until: null,
        period: null,
        minQuality: 4,
        qualityThresholds: [4],
        includeSymbol: false,
        includeGateContext: false,
        coverageMode: 'auto',
        validationSplit: 0,
        testSplit: 0,
        minValidationSupport: 0,
        reportPath: 'data/ai/output/report.md',
        search: {
          maxDepth: 1,
          minSupport: 1,
          minProfitFactor: 1,
          minWinRate: 0,
          minTotalProfit: 0,
          maxAtomicPredicates: 10,
          maxCombinations: 20,
          top: 10,
        },
      },
      currentGate: {
        qualityThresholds: [
          {
            threshold: 4,
            label: 'q4+',
            summary: {
              approved: 1,
              avgApprovedTradesPerDay: 1,
              avgProfitApprovedPerDay: 10,
              approvedRisk: {
                winRate: 1,
                profitFactor: null,
                totalProfit: 10,
                maxDrawdown: 0,
              },
            },
          } as any,
        ],
      },
      pocketSearch: search,
      coverageSearches: [
        {
          family: 'cmc',
          coverage: {
            family: 'cmc',
            rows: 1,
            rowRatio: 0.5,
            events: 1,
            eventRatio: 0.5,
            minTimestamp: 0,
            maxTimestamp: 0,
          },
          scopeRows: 1,
          trainRows: 1,
          validationRows: 0,
          testRows: 0,
          search,
        },
      ],
      errors: [],
    });

    expect(markdown).toContain('# AI Pocket Search Report');
    expect(markdown).toContain('| strategy | Example |');
    expect(markdown).toContain('## Current Gate qN+ Baseline');
    expect(markdown).toContain('## Top Positive Pockets');
    expect(markdown).toContain('## Coverage Cohort: CMC');
    expect(markdown).toContain('| coverage_row_ratio | 50.0% |');
    expect(markdown).toContain('| cadence_mode | fixed |');
    expect(markdown).toContain('Readiness reasons');
    expect(markdown).toContain('data/ai/output/report.md');
  });
});
