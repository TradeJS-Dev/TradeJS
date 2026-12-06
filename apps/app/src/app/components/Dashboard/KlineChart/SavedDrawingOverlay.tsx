import { useEffect, useRef } from 'react';
import type { Chart, OverlayCreate } from 'klinecharts';
import {
  drawingAppearance,
  drawingTools,
  registerDrawings,
  type Drawing,
} from './drawingTools';

export const SavedDrawingOverlay = ({
  chart,
  drawing,
  selected,
  onSelect,
  onMoveStart,
  onMoveEnd,
}: {
  chart: Chart;
  drawing: Drawing;
  selected: boolean;
  onSelect: (id: string) => void;
  onMoveStart: () => void;
  onMoveEnd: NonNullable<OverlayCreate['onPressedMoveEnd']>;
}) => {
  const { id, kind, points, locked = false } = drawing;
  const mounted = useRef(false);

  useEffect(() => {
    registerDrawings();
    const select = () => onSelect(id);
    const options: OverlayCreate = {
      id,
      groupId: 'manual-chart-drawings',
      name: drawingTools[kind].overlay,
      points: points.map((point) => ({ ...point })),
      ...drawingAppearance(selected, locked),
      needDefaultXAxisFigure: kind === 'vertical',
      needDefaultYAxisFigure: kind === 'level',
      onClick: select,
      onPressedMoveStart: () => {
        onMoveStart();
        select();
      },
      onPressedMoveEnd: onMoveEnd,
      onRightClick: (event) => {
        event.preventDefault?.();
        select();
      },
    };
    if (mounted.current) chart.overrideOverlay(options);
    else mounted.current = Boolean(chart.createOverlay(options));
  }, [
    chart,
    id,
    kind,
    locked,
    onMoveEnd,
    onMoveStart,
    onSelect,
    points,
    selected,
  ]);

  useEffect(
    () => () => {
      chart.removeOverlay({ id });
      mounted.current = false;
    },
    [chart, id],
  );

  return null;
};
