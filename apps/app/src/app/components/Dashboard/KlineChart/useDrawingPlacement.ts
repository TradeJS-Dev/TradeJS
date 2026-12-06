import { useCallback, useEffect, useRef, useState } from 'react';
import type { Chart } from 'klinecharts';
import {
  drawingAppearance,
  drawingError,
  drawingTools,
  isDrawingPoint,
  registerDrawings,
  type DrawingKind,
  type DrawingPoint,
} from './drawingTools';

const previewId = 'manual-chart-drawing-preview';

export const useDrawingPlacement = (
  chart: Chart,
  ready: boolean,
  cutoff: number | undefined,
  onCreate: (kind: DrawingKind, points: DrawingPoint[]) => void,
) => {
  const [pending, setPending] = useState<DrawingKind | null>(null);
  const [pointCount, setPointCount] = useState(0);
  const [error, setError] = useState<string>();
  const points = useRef<DrawingPoint[]>([]);

  const begin = useCallback((kind: DrawingKind | null) => {
    points.current = [];
    setPointCount(0);
    setError(undefined);
    setPending((previous) => (previous === kind ? null : kind));
  }, []);

  useEffect(() => {
    if (!pending || !ready) return;
    const pane = chart.getDom('candle_pane', 'main');
    if (!pane) return;
    registerDrawings();
    const tool = drawingTools[pending];
    const previousCursor = pane.style.cursor;
    pane.style.cursor = 'crosshair';
    let hasPreview = false;
    const clearPreview = () => {
      if (hasPreview) chart.removeOverlay({ id: previewId });
      hasPreview = false;
    };
    const readPoint = (event: MouseEvent) => {
      const rect = pane.getBoundingClientRect();
      const result = chart.convertFromPixel([
        { x: event.clientX - rect.left, y: event.clientY - rect.top },
      ]);
      const point = Array.isArray(result) ? result[0] : result;
      if (isDrawingPoint(point))
        return { timestamp: point.timestamp, value: point.value };
    };
    const renderPreview = (point: DrawingPoint) => {
      const preview = [...points.current];
      while (preview.length < tool.steps.length) preview.push(point);
      const extendData =
        pending === 'position' && points.current.length < 2
          ? 'stop'
          : 'complete';
      if (hasPreview)
        chart.overrideOverlay({ id: previewId, points: preview, extendData });
      else
        hasPreview = Boolean(
          chart.createOverlay({
            id: previewId,
            name: tool.overlay,
            points: preview,
            extendData,
            ...drawingAppearance(false, true),
            needDefaultXAxisFigure: false,
            needDefaultYAxisFigure: false,
            onRightClick: (event) => event.preventDefault?.(),
          }),
        );
    };
    const preview = (event: MouseEvent) => {
      const point = readPoint(event);
      if (point) renderPreview(point);
      else clearPreview();
    };
    const addPoint = (event: MouseEvent) => {
      if (event.button !== 0) return;
      const point = readPoint(event);
      if (!point) return;
      const next = [...points.current, point];
      const message = drawingError(pending, next, cutoff);
      setError(message);
      if (message) return;
      if (next.length === tool.steps.length) {
        begin(null);
        onCreate(pending, next);
      } else {
        points.current = next;
        setPointCount(next.length);
        renderPreview(point);
      }
    };
    // Place points over existing drawings without starting a chart pan or an overlay drag.
    const stopDrag = (event: Event) => event.stopPropagation();
    pane.addEventListener('mousedown', stopDrag);
    pane.addEventListener('touchstart', stopDrag, { passive: true });
    pane.addEventListener('click', addPoint);
    pane.addEventListener('pointermove', preview);
    pane.addEventListener('pointerleave', clearPreview);
    return () => {
      pane.removeEventListener('mousedown', stopDrag);
      pane.removeEventListener('touchstart', stopDrag);
      pane.removeEventListener('click', addPoint);
      pane.removeEventListener('pointermove', preview);
      pane.removeEventListener('pointerleave', clearPreview);
      pane.style.cursor = previousCursor;
      clearPreview();
    };
  }, [begin, chart, cutoff, onCreate, pending, ready]);

  return {
    pending,
    begin,
    hint: pending
      ? error ?? drawingTools[pending].steps[pointCount]
      : undefined,
  };
};
