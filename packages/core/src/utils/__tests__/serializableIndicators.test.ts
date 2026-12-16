import {
  createSerializableBollinger,
  createSerializableRsi,
  createSerializableSma,
} from '../serializableIndicators';
import {
  createSerializableSpreadSmoother,
  createSpreadSmoother,
} from '../spread';

const series = Array.from({ length: 743 }, (_, i) =>
  i % 37 === 1 ? 1e9 : 0.000123 + ((i * 37) % 211) / 19,
);

describe('rolling indicators', () => {
  it('handles a zero-length window without retaining a spread', () => {
    const spread = createSerializableSpreadSmoother(0);
    expect(
      spread.next({ binancePrice: 1, coinbasePrice: 2, fallbackSpread: 0.25 }),
    ).toBe(0.25);
    expect(spread.snapshot()).toEqual({
      binanceWindow: [],
      coinbaseWindow: [],
      binanceSum: 0,
      coinbaseSum: 0,
    });
  });
  it.each([1, 3, 20, 200])(
    'retains the original arithmetic and checkpoint order for period %i',
    (period) => {
      let average = createSerializableSma(period);
      let bands = createSerializableBollinger(period, 2.25);
      const window: number[] = [];
      let sum = 0;
      let squares = 0;
      for (const [i, value] of series.entries()) {
        window.push(value);
        sum += value;
        squares += value * value;
        if (window.length > period) {
          const removed = window.shift()!;
          sum -= removed;
          squares -= removed * removed;
        }
        const middle = sum / period;
        const deviation = Math.sqrt(
          Math.max(squares / period - middle * middle, 0),
        );
        const upper = middle + 2.25 * deviation;
        const lower = middle - 2.25 * deviation;
        expect(average.nextValue(value)).toBe(
          window.length === period ? middle : undefined,
        );
        expect(bands.nextValue(value)).toEqual(
          window.length === period
            ? { middle, upper, lower, pb: (value - lower) / (upper - lower) }
            : undefined,
        );
        if ([0, period - 1, period, period * 2 + 3, 541, 742].includes(i)) {
          const state = { period, values: [...window], sum };
          const snapshot = average.snapshot();
          const bandState = bands.snapshot();
          expect(snapshot).toStrictEqual(state);
          expect(bandState).toStrictEqual({
            period,
            stdDev: 2.25,
            sma: state,
            sd: { ...state, sumSquares: squares },
          });
          average = createSerializableSma(period, snapshot);
          bands = createSerializableBollinger(period, 2.25, bandState);
          snapshot.values.fill(-1);
          bandState.sd.values.fill(-1);
          bandState.sma.values.fill(-1);
        }
      }
    },
  );

  it('preserves the two-decimal RSI with sparse reads, flat bars and restores', () => {
    const prices = [...Array(20).fill(100), ...series];
    let lazy = createSerializableRsi(14);
    const eager = createSerializableRsi(14);
    for (const [i, price] of prices.entries()) {
      const expected = eager.nextValue(price);
      lazy.advance(price);
      if (i === 14) expect(lazy.read()).toBe(99.01);
      if (i < 16 || i % 79 === 0 || i === prices.length - 1) {
        expect(lazy.read()).toBe(expected);
        expect(lazy.read()).toBe(expected);
        expect(lazy.snapshot()).toStrictEqual(eager.snapshot());
      }
      if (i === 8 || i === 120)
        lazy = createSerializableRsi(14, lazy.snapshot());
    }
  });

  it('keeps reference prices aligned through missing samples and spread restarts', () => {
    let spread = createSerializableSpreadSmoother();
    const plain = createSpreadSmoother();
    const a: number[] = [];
    const b: number[] = [];
    let sumA = 0;
    let sumB = 0;
    for (const [i, value] of series.entries()) {
      const input = {
        binancePrice: i % 13 ? value : null,
        coinbasePrice: i % 7 ? value * 1.00001 : null,
        fallbackSpread: 0.1,
      };
      if (input.binancePrice != null && input.coinbasePrice != null) {
        a.push(input.binancePrice);
        b.push(input.coinbasePrice);
        sumA += input.binancePrice;
        sumB += input.coinbasePrice;
        if (a.length > 50) {
          sumA -= a.shift()!;
          sumB -= b.shift()!;
        }
      }
      const mean = sumA / a.length;
      const expected = mean > 0 ? (sumB / b.length - mean) / mean : 0.1;
      expect(spread.next(input)).toBe(expected);
      expect(plain.next(input)).toBe(expected);
      if (i % 101 === 0) {
        const state = spread.snapshot();
        expect(state).toStrictEqual({
          binanceWindow: a,
          coinbaseWindow: b,
          binanceSum: sumA,
          coinbaseSum: sumB,
        });
        spread = createSerializableSpreadSmoother(50, state);
        state.binanceWindow.fill(0);
        state.coinbaseWindow.fill(0);
      }
    }
  });
});
