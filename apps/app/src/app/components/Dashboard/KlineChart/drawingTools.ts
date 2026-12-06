import {
  FiActivity,
  FiAlignLeft,
  FiArrowUpRight,
  FiMinus,
  FiSquare,
  FiTarget,
} from 'react-icons/fi';
import { TbLine, TbMinusVertical, TbSlashes } from 'react-icons/tb';
import {
  registerOverlay,
  type OverlayCreate,
  type OverlayFigure,
  type Point,
} from 'klinecharts';
import { neutral, teal } from '#app/theme/palette';

const endpoints = [
  'Select the first point on the chart.',
  'Select the second point on the chart.',
];
export const drawingTools = {
  level: {
    name: 'Price level',
    overlay: 'horizontalStraightLine',
    Icon: FiMinus,
    steps: ['Select a price on the chart.'],
  },
  trend: {
    name: 'Trend line',
    overlay: 'segment',
    Icon: TbLine,
    steps: endpoints,
  },
  ray: {
    name: 'Ray',
    overlay: 'rayLine',
    Icon: FiArrowUpRight,
    steps: [
      'Select the start of the ray.',
      'Select a point in the direction of the ray.',
    ],
  },
  vertical: {
    name: 'Vertical line',
    overlay: 'verticalStraightLine',
    Icon: TbMinusVertical,
    steps: ['Select a candle on the chart.'],
  },
  rectangle: {
    name: 'Rectangle',
    overlay: 'dashboard-drawing-rectangle',
    Icon: FiSquare,
    steps: ['Select one corner.', 'Select the opposite corner.'],
  },
  channel: {
    name: 'Parallel channel',
    overlay: 'parallelStraightLine',
    Icon: TbSlashes,
    steps: [...endpoints, 'Select a point on the parallel boundary.'],
  },
  fibonacci: {
    name: 'Fibonacci retracement',
    overlay: 'fibonacciLine',
    Icon: FiAlignLeft,
    steps: endpoints,
  },
  measure: {
    name: 'Measure',
    overlay: 'dashboard-drawing-measure',
    Icon: FiActivity,
    steps: endpoints,
  },
  position: {
    name: 'Risk / reward',
    overlay: 'dashboard-drawing-position',
    Icon: FiTarget,
    steps: [
      'Select entry on the chart.',
      'Select stop on the chart.',
      'Select target on the chart.',
    ],
  },
};
export type DrawingKind = keyof typeof drawingTools;
export type DrawingPoint = Pick<Point, 'timestamp' | 'value'>;
export interface Drawing {
  id: string;
  kind: DrawingKind;
  points: DrawingPoint[];
  locked?: boolean;
}

export const isDrawingPoint = (value: unknown): value is DrawingPoint =>
  Boolean(
    value &&
      typeof value === 'object' &&
      'timestamp' in value &&
      typeof value.timestamp === 'number' &&
      Number.isFinite(value.timestamp) &&
      'value' in value &&
      typeof value.value === 'number' &&
      Number.isFinite(value.value),
  );

const isDrawing = (value: unknown): value is Drawing => {
  if (
    !value ||
    typeof value !== 'object' ||
    !('id' in value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    !('kind' in value) ||
    typeof value.kind !== 'string' ||
    !Object.hasOwn(drawingTools, value.kind) ||
    ('locked' in value && typeof value.locked !== 'boolean') ||
    !('points' in value) ||
    !Array.isArray(value.points)
  )
    return false;
  return (
    value.points.length ===
      drawingTools[value.kind as DrawingKind].steps.length &&
    value.points.every(isDrawingPoint)
  );
};

export const loadChartDrawings = (key: string): Drawing[] => {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isDrawing) : [];
  } catch {
    return [];
  }
};

export const measureMove = (start: number, end: number, bars: number) => {
  const change =
    start === 0 ? '—' : `${(((end - start) / start) * 100).toFixed(2)}%`;
  return `${change} · ${Math.abs(bars)} bars`;
};

export const positionRatio = (entry: number, stop: number, target: number) =>
  (target - entry) * (stop - entry) < 0
    ? `${(Math.abs(target - entry) / Math.abs(stop - entry)).toFixed(2)}R`
    : 'Stop and target must bracket entry';

export const drawingError = (
  kind: DrawingKind,
  points: DrawingPoint[],
  cutoff?: number,
) => {
  if (
    cutoff !== undefined &&
    points.some(({ timestamp }) => timestamp > cutoff)
  )
    return 'Choose a candle within the replay window.';
  if (kind === 'position') {
    const [entry, stop, target] = points;
    if (stop && stop.value === entry.value)
      return 'Choose a stop price different from the entry.';
    if (
      target &&
      (target.value - entry.value) * (stop.value - entry.value) >= 0
    )
      return 'Place the target on the other side of the entry from the stop.';
  }
};

export const drawingAppearance = (
  selected: boolean,
  lock: boolean,
): Partial<OverlayCreate> => {
  const color = selected ? teal[300] : '#fbbf24';
  return {
    lock,
    needDefaultPointFigure: !lock,
    styles: {
      line: { color, size: selected ? 2 : 1.5 },
      rect: {
        style: 'stroke_fill',
        borderColor: color,
        borderSize: selected ? 2 : 1,
        color: selected ? '#67e0d91c' : '#fbbf2414',
      },
      point: {
        color: neutral[900],
        borderColor: color,
        activeColor: color,
        activeBorderColor: neutral[900],
      },
      text: { backgroundColor: neutral[800], color: neutral[100] },
    },
  };
};

let registered = false;
export const registerDrawings = () => {
  if (registered) return;
  registerOverlay({
    name: drawingTools.rectangle.overlay,
    totalStep: 3,
    createPointFigures: ({ coordinates: [a, b] }) =>
      a && b
        ? {
            type: 'rect',
            attrs: {
              x: Math.min(a.x, b.x),
              y: Math.min(a.y, b.y),
              width: Math.abs(b.x - a.x),
              height: Math.abs(b.y - a.y),
            },
          }
        : [],
  });
  for (const kind of ['measure', 'position'] as const) {
    registerOverlay({
      name: drawingTools[kind].overlay,
      totalStep: drawingTools[kind].steps.length + 1,
      createPointFigures: ({
        overlay,
        coordinates: [first, second, third],
        chart,
      }) => {
        const [start, end, target] = overlay.points;
        if (
          !first ||
          !second ||
          start?.value === undefined ||
          end?.value === undefined
        )
          return [];
        const figures: OverlayFigure[] = [
          {
            type: 'line',
            attrs: { coordinates: [first, second] },
            styles: kind === 'position' ? { color: '#fb7185' } : undefined,
          },
        ];
        let label: string;
        if (kind === 'position') {
          if (
            overlay.extendData === 'stop' ||
            !third ||
            target?.value === undefined
          )
            return figures;
          figures.push({
            type: 'line',
            attrs: { coordinates: [first, third] },
            styles: { color: '#4ade80' },
          });
          label = positionRatio(start.value, end.value, target.value);
        } else {
          const indices = chart.convertFromPixel([
            { x: first.x },
            { x: second.x },
          ]);
          const bars = Array.isArray(indices)
            ? (indices[1]?.dataIndex ?? 0) - (indices[0]?.dataIndex ?? 0)
            : 0;
          label = measureMove(start.value, end.value, bars);
        }
        figures.push({
          type: 'text',
          attrs: {
            x: Math.min(first.x, second.x),
            y: Math.min(first.y, second.y) - 8,
            text: label,
            baseline: 'bottom',
          },
          styles: {
            paddingLeft: 5,
            paddingRight: 5,
            paddingTop: 3,
            paddingBottom: 3,
          },
        });
        return figures;
      },
    });
  }
  registered = true;
};
