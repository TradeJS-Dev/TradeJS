import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  Flex,
  IconButton,
  Menu,
  Portal,
  Separator,
  Text,
} from '@chakra-ui/react';
import {
  FiCheck,
  FiLayers,
  FiLock,
  FiMousePointer,
  FiTrash2,
  FiUnlock,
  FiX,
} from 'react-icons/fi';
import type { Chart, OverlayCreate } from 'klinecharts';
import {
  drawingError,
  drawingTools,
  isDrawingPoint,
  loadChartDrawings,
  type Drawing,
  type DrawingKind,
  type DrawingPoint,
} from './drawingTools';
import { SavedDrawingOverlay } from './SavedDrawingOverlay';
import { useDrawingDragRelease } from './useDrawingDragRelease';
import { useDrawingPlacement } from './useDrawingPlacement';

const toolGroups: DrawingKind[][] = [
  ['trend', 'ray', 'level', 'vertical'],
  ['rectangle', 'channel', 'fibonacci'],
  ['measure', 'position'],
];

export const ChartDrawings = ({
  chart,
  storageKey,
  cutoff,
  ready,
}: {
  chart: Chart;
  storageKey: string;
  cutoff?: number;
  ready: boolean;
}) => {
  const [drawings, setDrawings] = useState(() => loadChartDrawings(storageKey));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [editError, setEditError] = useState<string>();
  const current = useRef(drawings);
  const toolbar = useRef<HTMLDivElement>(null);

  const save = useCallback(
    (next: Drawing[]) => {
      current.current = next;
      setDrawings(next);
      try {
        localStorage.setItem(storageKey, JSON.stringify(next));
        setStorageError(false);
      } catch {
        setStorageError(true);
      }
    },
    [storageKey],
  );

  const select = useCallback((id: string | null) => {
    setSelectedId(id);
    setEditError(undefined);
  }, []);

  const create = useCallback(
    (kind: DrawingKind, points: DrawingPoint[]) => {
      const id = `drawing-${Math.max(0, ...current.current.map((drawing) => Number(drawing.id.split('-')[1]) || 0)) + 1}`;
      save([...current.current, { id, kind, points }]);
      select(id);
    },
    [save, select],
  );

  const { pending, begin, hint } = useDrawingPlacement(
    chart,
    ready,
    cutoff,
    create,
  );
  const visible = ready
    ? drawings.filter(
        ({ points }) =>
          cutoff === undefined ||
          points.every(({ timestamp }) => timestamp <= cutoff),
      )
    : [];
  const selected = visible.find(({ id }) => id === selectedId);
  const remove = useCallback(() => {
    if (!selected || selected.locked) return;
    save(current.current.filter(({ id }) => id !== selected.id));
    select(null);
  }, [save, select, selected]);

  const startDrag = useDrawingDragRelease(chart);
  const moveEnd = useCallback<NonNullable<OverlayCreate['onPressedMoveEnd']>>(
    ({ overlay }) => {
      const drawing = current.current.find(({ id }) => id === overlay.id);
      if (!drawing || drawing.locked) return;
      const next = overlay.points
        .filter(isDrawingPoint)
        .map(({ timestamp, value }) => ({ timestamp, value }));
      const error =
        next.length === drawing.points.length &&
        next.length === overlay.points.length
          ? drawingError(drawing.kind, next, cutoff)
          : 'Choose a point on the chart.';
      if (error) {
        chart.overrideOverlay({
          id: drawing.id,
          points: drawing.points.map((point) => ({ ...point })),
        });
        setEditError(error);
        return;
      }
      if (
        next.every(
          (point, index) =>
            point.timestamp === drawing.points[index].timestamp &&
            point.value === drawing.points[index].value,
        )
      )
        return;
      save(
        current.current.map((item) =>
          item === drawing ? { ...drawing, points: next } : item,
        ),
      );
      setEditError(undefined);
    },
    [chart, cutoff, save],
  );

  useEffect(() => {
    const pane = chart.getDom('candle_pane', 'main');
    if (!pane) return;
    const tabIndex = pane.getAttribute('tabindex');
    pane.tabIndex = -1;
    const focusPane = () => {
      pane.focus({ preventScroll: true });
      select(null);
    };
    pane.addEventListener('pointerdown', focusPane, true);
    return () => {
      pane.removeEventListener('pointerdown', focusPane, true);
      if (tabIndex === null) pane.removeAttribute('tabindex');
      else pane.setAttribute('tabindex', tabIndex);
    };
  }, [chart, select]);

  useEffect(() => {
    const pane = chart.getDom('candle_pane', 'main');
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        !(target instanceof HTMLElement) ||
        (!toolbar.current?.contains(target) && !pane?.contains(target)) ||
        target.closest('input, textarea, select, [contenteditable="true"]')
      )
        return;
      if (event.key === 'Escape') {
        begin(null);
        select(null);
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (!selected || selected.locked || pending) return;
        event.preventDefault();
        remove();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [begin, chart, pending, remove, select, selected]);

  return (
    <Flex
      ref={toolbar}
      as="section"
      aria-label="Chart drawings"
      direction="column"
      flexShrink={0}
      py={1.5}
      px={1}
      gap={0.5}
      align="center"
      position="relative"
      borderRightWidth="1px"
      borderColor="border"
      bg="bg.panel"
    >
      {visible.map((drawing) => (
        <SavedDrawingOverlay
          key={drawing.id}
          chart={chart}
          drawing={drawing}
          selected={drawing.id === selectedId}
          onSelect={select}
          onMoveStart={startDrag}
          onMoveEnd={moveEnd}
        />
      ))}
      <IconButton
        size="xs"
        variant={pending ? 'ghost' : 'subtle'}
        colorPalette={pending ? 'gray' : 'teal'}
        aria-label="Select drawing"
        title="Select drawing"
        aria-pressed={!pending}
        onClick={() => {
          begin(null);
          select(null);
        }}
      >
        <FiMousePointer />
      </IconButton>
      {toolGroups.map((group) => (
        <Fragment key={group[0]}>
          <Separator w={5} my={0.5} />
          {group.map((kind) => {
            const { name, Icon } = drawingTools[kind];
            return (
              <IconButton
                key={kind}
                size="xs"
                variant={pending === kind ? 'subtle' : 'ghost'}
                colorPalette={pending === kind ? 'teal' : 'gray'}
                aria-label={name}
                title={name}
                aria-pressed={pending === kind}
                disabled={!ready}
                onClick={() => {
                  select(null);
                  begin(kind);
                }}
              >
                <Icon />
              </IconButton>
            );
          })}
        </Fragment>
      ))}
      <Separator w={5} my={0.5} />
      <Menu.Root
        positioning={{ placement: 'right-start' }}
        onSelect={({ value }) => {
          begin(null);
          select(value);
        }}
      >
        <Menu.Trigger asChild>
          <IconButton
            size="xs"
            variant="ghost"
            aria-label="Drawing list"
            title="Drawing list"
            disabled={!visible.length}
          >
            <FiLayers />
          </IconButton>
        </Menu.Trigger>
        <Portal>
          <Menu.Positioner>
            <Menu.Content maxH="min(60dvh, 20rem)" overflowY="auto">
              <Menu.ItemGroup>
                <Menu.ItemGroupLabel>
                  Drawings ({visible.length})
                </Menu.ItemGroupLabel>
                {visible.toReversed().map((drawing) => {
                  const { name, Icon } = drawingTools[drawing.kind];
                  return (
                    <Menu.Item key={drawing.id} value={drawing.id}>
                      <Icon />
                      <Text flex="1">
                        {name} · {drawing.id.replace(/^drawing-/, '')}
                      </Text>
                      {drawing.kind === 'level' && (
                        <Text
                          color="fg.muted"
                          fontVariantNumeric="tabular-nums"
                        >
                          {drawing.points[0].value.toLocaleString(undefined, {
                            maximumSignificantDigits: 9,
                          })}
                        </Text>
                      )}
                      {drawing.locked && <FiLock aria-label="Locked" />}
                      {drawing.id === selectedId && (
                        <FiCheck aria-label="Selected" />
                      )}
                    </Menu.Item>
                  );
                })}
              </Menu.ItemGroup>
            </Menu.Content>
          </Menu.Positioner>
        </Portal>
      </Menu.Root>
      {(hint || selected) && (
        <Flex
          role="group"
          aria-label={pending ? 'Drawing placement' : 'Selected drawing'}
          align="center"
          gap={1}
          position="absolute"
          left="calc(100% + 8px)"
          top={2}
          zIndex={2}
          w="max-content"
          maxW="calc(100vw - 4.5rem)"
          px={1}
          py={1}
          bg="bg.panel"
          borderWidth="1px"
          borderColor="border"
          borderRadius="md"
          shadow="sm"
        >
          {pending ? (
            <>
              <Flex direction="column" role="status" px={1.5} fontSize="xs">
                <Text fontWeight="medium">{drawingTools[pending].name}</Text>
                <Text color="fg.muted">{hint}</Text>
              </Flex>
              <IconButton
                size="xs"
                variant="ghost"
                aria-label="Cancel drawing"
                title="Cancel drawing (Esc)"
                onClick={() => begin(null)}
              >
                <FiX />
              </IconButton>
            </>
          ) : (
            selected && (
              <>
                <Text fontSize="xs" fontWeight="medium" px={1.5}>
                  {drawingTools[selected.kind].name}
                </Text>
                <Separator orientation="vertical" h={4} />
                <IconButton
                  size="xs"
                  variant={selected.locked ? 'subtle' : 'ghost'}
                  colorPalette={selected.locked ? 'teal' : 'gray'}
                  aria-label={
                    selected.locked ? 'Unlock drawing' : 'Lock drawing'
                  }
                  title={selected.locked ? 'Unlock drawing' : 'Lock drawing'}
                  onClick={() =>
                    save(
                      current.current.map((item) =>
                        item.id === selected.id
                          ? { ...item, locked: !item.locked }
                          : item,
                      ),
                    )
                  }
                >
                  {selected.locked ? <FiLock /> : <FiUnlock />}
                </IconButton>
                <IconButton
                  size="xs"
                  variant="ghost"
                  aria-label="Delete drawing"
                  title={
                    selected.locked
                      ? 'Unlock to delete'
                      : 'Delete drawing (Del)'
                  }
                  disabled={selected.locked}
                  onClick={remove}
                >
                  <FiTrash2 />
                </IconButton>
              </>
            )
          )}
        </Flex>
      )}
      {(storageError || editError) && (
        <Text
          role="status"
          fontSize="xs"
          position="absolute"
          left="calc(100% + 8px)"
          top={14}
          zIndex={2}
          pointerEvents="none"
          w="max-content"
          maxW="min(65vw, 18rem)"
          px={2}
          py={1}
          bg="bg.panel"
          borderWidth="1px"
          borderRadius="sm"
        >
          {storageError
            ? 'Could not save drawings in this browser.'
            : editError}
        </Text>
      )}
    </Flex>
  );
};
