import { useCallback, useEffect, useRef } from 'react';
import type { Chart } from 'klinecharts';

// KLineCharts dispatches a release to the widget under the pointer. If the
// pointer leaves the chart it never finishes the edit and the next pan can
// move the old drawing. Deliver that release to the pane that owns the drag.
export const useDrawingDragRelease = (chart: Chart) => {
  const pressed = useRef(false);
  useEffect(() => {
    const pane = chart.getDom('candle_pane', 'main');
    if (!pane) return;
    const finish = (event: MouseEvent | TouchEvent) => {
      if (!pressed.current) return;
      pressed.current = false;
      const touch =
        'changedTouches' in event ? event.changedTouches[0] : undefined;
      const pointer = event instanceof MouseEvent ? event : touch;
      if (!pointer) return;
      const rect = pane.getBoundingClientRect();
      if (
        pointer.clientX >= rect.left &&
        pointer.clientX < rect.right &&
        pointer.clientY >= rect.top &&
        pointer.clientY < rect.bottom
      )
        return;
      const release = {
        bubbles: true,
        clientX: Math.min(
          rect.right - 1,
          Math.max(rect.left + 1, pointer.clientX),
        ),
        clientY: Math.min(
          rect.bottom - 1,
          Math.max(rect.top + 1, pointer.clientY),
        ),
      };
      if (touch) {
        const lastTouch = new Touch({
          ...release,
          identifier: touch.identifier,
          target: pane,
        });
        pane.dispatchEvent(
          new TouchEvent('touchend', {
            bubbles: true,
            changedTouches: [lastTouch],
          }),
        );
      } else {
        pane.dispatchEvent(new MouseEvent('mouseup', release));
      }
    };
    window.addEventListener('mouseup', finish, true);
    window.addEventListener('touchend', finish, true);
    return () => {
      pressed.current = false;
      window.removeEventListener('mouseup', finish, true);
      window.removeEventListener('touchend', finish, true);
    };
  }, [chart]);
  return useCallback(() => {
    pressed.current = true;
  }, []);
};
