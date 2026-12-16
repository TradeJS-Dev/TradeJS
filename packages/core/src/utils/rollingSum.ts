/** Keep the hot window circular, but always serialize oldest to newest. */
export type RollingSumState = {
  period: number;
  values: number[];
  sum: number;
};

export const createRollingSum = (
  period: number,
  state?: Partial<RollingSumState>,
) => {
  const values = [...(state?.values ?? [])];
  return {
    period,
    values,
    start: 0,
    sum:
      typeof state?.sum === 'number'
        ? state.sum
        : values.reduce((total, x) => total + x, 0),
  };
};

type RollingSum = ReturnType<typeof createRollingSum>;

export const appendRollingSum = (
  window: RollingSum,
  value: number,
  evict = window.values.length + 1 > window.period,
) => {
  // Keep the add before the subtraction to preserve floating-point results.
  window.sum += value;
  const values = window.values;
  if (!evict) {
    values.push(value);
    return undefined;
  }
  if (!values.length) {
    // A zero-sized window immediately drops the sample.
    window.sum -= value;
    return value;
  }
  const removed = values[window.start] ?? 0;
  window.sum -= removed;
  values[window.start] = value;
  window.start = window.start + 1 === values.length ? 0 : window.start + 1;
  return removed;
};

export const rollingValues = ({ values, start }: RollingSum) =>
  start === 0
    ? values.slice()
    : values.slice(start).concat(values.slice(0, start));
