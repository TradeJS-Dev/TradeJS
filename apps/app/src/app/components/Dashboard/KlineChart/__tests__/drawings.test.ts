import {
  drawingError,
  loadChartDrawings,
  measureMove,
  positionRatio,
} from '../drawingTools';

it('measures price change and candle distance in either direction', () => {
  expect(measureMove(100, 120, -5)).toBe('20.00% · 5 bars');
  expect(measureMove(100, 80, 3)).toBe('-20.00% · 3 bars');
  expect(measureMove(0, 80, 3)).toBe('— · 3 bars');
});

it('calculates risk/reward for long and short positions and rejects invalid geometry', () => {
  expect(positionRatio(100, 95, 110)).toBe('2.00R');
  expect(positionRatio(100, 105, 90)).toBe('2.00R');
  expect(positionRatio(100, 105, 110)).toBe(
    'Stop and target must bracket entry',
  );
});

it('ignores damaged stored drawings and loads drawings per market', () => {
  const drawing = {
    id: 'saved',
    kind: 'level',
    points: [{ timestamp: 12, value: 100 }],
  };
  localStorage.setItem(
    'market-a',
    JSON.stringify([
      drawing,
      { ...drawing, points: [] },
      { ...drawing, kind: 'toString' },
      { ...drawing, locked: 'false' },
    ]),
  );
  localStorage.setItem('market-b', 'broken json');
  expect(loadChartDrawings('market-a')).toEqual([drawing]);
  expect(loadChartDrawings('market-b')).toEqual([]);
});

it('checks edits against the replay cutoff and position geometry', () => {
  const entry = { timestamp: 10, value: 100 };
  const stop = { timestamp: 11, value: 90 };
  const target = { timestamp: 12, value: 110 };
  expect(drawingError('position', [entry, stop, target], 12)).toBeUndefined();
  expect(drawingError('position', [entry, stop, target], 11)).toMatch(/replay/);
  expect(drawingError('position', [entry, entry])).toMatch(/stop price/);
  expect(drawingError('position', [entry, stop, stop])).toMatch(/other side/);
});
