import { M15 } from './features';

// In bars, shortest first. Each duration divides a UTC day.
export const horizons = [1, 2, 4, 8, 16, 32, 96];
const fraction = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];
const wick = [0.025, 0.05, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.7];
const relative = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 5];

export const contextCuts = {
  bodyStrength: fraction,
  closeLocationInRange: fraction,
  upperWickPct: wick,
  lowerWickPct: wick,
  rangePosition20: fraction,
  volumeRel20: relative,
  turnoverRel20: relative,
  effortVsResult: [25, 50, 100, 200, 300, 500, 800, 1500, 3000],
};
export const contextSpec = {
  version: 'BaseContext-M15/v1',
  availability:
    'At bar close. Window of 20 consecutive bars including the signal bar. No partial windows.',
  missing:
    'Skip a row for both hits and peers of a family when any required input is null. Flat ranges and zero divisors are null.',
  direction:
    'Midpoint 0.5 for closeLocationInRange and rangePosition20. Otherwise zero. Reverse for fade.',
  fields: {
    bodyStrength: 'regime.momentum.bodyStrength (fraction)',
    closeLocationInRange: 'regime.momentum.closeLocationInRange (fraction)',
    upperWickPct: 'structure.candleQuality.upperWickPct (fraction)',
    lowerWickPct: 'structure.candleQuality.lowerWickPct (fraction)',
    rangePosition20: 'structure.localRange.rangePosition20 (fraction)',
    volumeRel20: 'participation.volume.volumeRel20 (ratio to mean)',
    turnoverRel20: 'participation.volume.turnoverRel20 (ratio to mean)',
    effortVsResult:
      'participation.volume.effortVsResult (volumeRel20 / absolute fractional close return)',
  },
  cuts: contextCuts,
};

export const contextFamilies = [
  {
    name: 'candle-fade',
    mode: 'fade',
    fields: ['closeLocationInRange', 'bodyStrength', 'turnoverRel20'],
  },
  {
    name: 'candle-trend',
    mode: 'trend',
    fields: ['closeLocationInRange', 'volumeRel20', 'volatilityBps'],
  },
  {
    name: 'range20-fade',
    mode: 'fade',
    fields: ['rangePosition20', 'effortVsResult', 'ret4hBps'],
  },
  {
    name: 'range20-trend',
    mode: 'trend',
    fields: ['rangePosition20', 'bodyStrength', 'turnoverRel20'],
  },
  {
    name: 'upper-rejection',
    mode: 'fade',
    fields: ['ret15mBps', 'upperWickPct', 'turnoverRel20'],
  },
  {
    name: 'lower-rejection',
    mode: 'fade',
    fields: ['ret15mBps', 'lowerWickPct', 'volumeRel20'],
  },
  {
    name: 'effort-fade',
    mode: 'fade',
    fields: ['relative1hBps', 'effortVsResult', 'volatilityBps'],
  },
  {
    name: 'flow-trend',
    mode: 'trend',
    fields: ['ret1hBps', 'volumeRel20', 'rangePosition20'],
  },
  {
    name: 'impulse-fade',
    mode: 'fade',
    fields: ['ret4hBps', 'closeLocationInRange', 'turnoverRel20'],
  },
  {
    name: 'day-trend',
    mode: 'trend',
    fields: ['ret24hBps', 'bodyStrength', 'rangePosition20'],
  },
] as const;

// Match buildBaseContextSnapshot in core. Only the label columns may read forward.
export const contextSql = `
 (high-low) AS spread,
 abs(close-open)/nullIf(spread,0) AS bodyStrength,
 (close-low)/nullIf(spread,0) AS closeLocationInRange,
 (high-greatest(open,close))/nullIf(spread,0) AS upperWickPct,
 (least(open,close)-low)/nullIf(spread,0) AS lowerWickPct,
 lag(close,1) OVER w AS prevClose,
 lag(openTime,19) OVER w=openTime-${19 * M15} AND count() OVER recent=20 AS complete20,
 min(low) OVER recent AS low20, max(high) OVER recent AS high20,
 if(complete20,(close-low20)/nullIf(high20-low20,0),NULL) AS rangePosition20,
 if(complete20 AND count(volume) OVER recent=20,volume/nullIf(avg(volume) OVER recent,0),NULL) AS volumeRel20,
 if(complete20 AND count(turnover) OVER recent=20,turnover/nullIf(avg(turnover) OVER recent,0),NULL) AS turnoverRel20,
 volumeRel20/nullIf(abs((close-prevClose)/nullIf(abs(prevClose),0)),0) AS effortVsResult`;
export const recentWindow =
  'recent AS (PARTITION BY symbol ORDER BY openTime ROWS BETWEEN 19 PRECEDING AND CURRENT ROW)';
