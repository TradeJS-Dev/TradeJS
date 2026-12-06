import { fireEvent, renderHook } from '@testing-library/react';
import type { Chart } from 'klinecharts';
import { useDrawingDragRelease } from '../useDrawingDragRelease';

it('finishes a drawing drag released outside the pane without capturing later chart pans', () => {
  const pane = document.createElement('div');
  jest
    .spyOn(pane, 'getBoundingClientRect')
    .mockReturnValue(new DOMRect(30, 20, 100, 100));
  const chart = { getDom: () => pane } as unknown as Chart;
  const released = jest.fn();
  pane.addEventListener('mouseup', released);
  const { result } = renderHook(() => useDrawingDragRelease(chart));

  result.current();
  fireEvent.mouseUp(window, { clientX: 0, clientY: 60 });
  expect(released).toHaveBeenCalledWith(
    expect.objectContaining({ clientX: 31, clientY: 60 }),
  );
  fireEvent.mouseUp(window, { clientX: 0, clientY: 60 });
  result.current();
  fireEvent.mouseUp(window, { clientX: 50, clientY: 60 });
  expect(released).toHaveBeenCalledTimes(1);
});
