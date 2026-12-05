'use client';

import { useActionConfirmation } from '#shared/ActionConfirmation';
import { useMemo, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Button,
  CloseButton,
  Drawer,
  Flex,
  Menu,
  Portal,
  SimpleGrid,
  Stat,
  Table,
  Text,
} from '@chakra-ui/react';
import { getFormatted } from '@tradejs/core/backtest';
import type { RuntimeStrategyView, TestThresholdsKey } from '@tradejs/types';
import {
  formatDateTime,
  formatUsdt,
  OrdersDrawerPanel,
} from '#components/Shared/OrdersDrawer';
import { RuntimeStrategyChart } from './RuntimeStrategyChart';
import { RuntimeStrategyDetailsDrawer } from './RuntimeStrategyDetailsDrawer';
import { RuntimeStrategyConfigDrawer } from './RuntimeStrategyConfigDrawer';
import { RuntimeStrategyRevisionsDrawer } from './RuntimeStrategyRevisionsDrawer';
import { RuntimeStrategyStatsDrawer } from './RuntimeStrategyStatsDrawer';
import {
  buildRuntimeStrategyCardViewModel,
  getColorByLevel,
  RUNTIME_ORDER_ROW_HEIGHT,
} from './RuntimeStrategyCard.presenter';
import { toaster } from '#ui';

const DEPLOYMENT_PRESENTATIONS = [
  { colorPalette: 'blue' },
  { colorPalette: 'purple' },
  { colorPalette: 'pink' },
  { colorPalette: 'cyan' },
] as const;

const getDeploymentPresentation = (deploymentId: string) => {
  const hash = [...deploymentId].reduce(
    (value, character) => (value * 31 + character.charCodeAt(0)) >>> 0,
    0,
  );
  return DEPLOYMENT_PRESENTATIONS[hash % DEPLOYMENT_PRESENTATIONS.length];
};

const StatItem = ({
  stat,
  id,
  title,
}: {
  stat: RuntimeStrategyView['stat'];
  id: TestThresholdsKey;
  title: string;
}) => {
  const { formatted, level } = getFormatted(stat, id);

  return (
    <Stat.Root size="md">
      <Stat.Label>{title}</Stat.Label>
      <Stat.ValueText color={getColorByLevel(level)}>
        {formatted}
      </Stat.ValueText>
    </Stat.Root>
  );
};

export const RuntimeStrategyCard = ({
  strategy,
  provider,
  startTimestamp,
  endTimestamp,
  onUpdated,
}: {
  strategy: RuntimeStrategyView;
  provider: string;
  startTimestamp: number;
  endTimestamp: number;
  onUpdated: () => Promise<void> | void;
}) => {
  const confirmAction = useActionConfirmation();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const actionsButton = useRef<HTMLButtonElement>(null);
  const [ordersScope, setOrdersScope] = useState<{
    sourceStrategy?: string;
  } | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const [revisionsOpen, setRevisionsOpen] = useState(false);
  const [controlSaving, setControlSaving] = useState(false);
  const viewModel = useMemo(
    () => buildRuntimeStrategyCardViewModel(strategy),
    [strategy],
  );
  const { lastTrade, runtimeOrders } = viewModel;
  const sourceStrategies = strategy.sourceStrategies ?? [];
  const selectedSource = ordersScope?.sourceStrategy;
  const deploymentPresentation = getDeploymentPresentation(
    strategy.deploymentId,
  );
  const strategyInstanceLabel = `${strategy.strategyName}, ${strategy.deploymentLabel}`;
  const getActionsButton = () => actionsButton.current;
  const setControlState = async (controlState: 'active' | 'entries_paused') => {
    setControlSaving(true);
    try {
      const response = await confirmAction(
        `/api/user/runtime-deployments/${encodeURIComponent(strategy.deploymentId)}/strategies/${encodeURIComponent(strategy.strategyName)}/control`,
        {
          method: 'PATCH',
          title:
            controlState === 'entries_paused'
              ? 'Pause new entries'
              : 'Resume strategy',
          body: { controlState },
        },
      );
      if (!response) return;
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) throw new Error(payload.error || 'Update failed');
      toaster.success({
        title:
          controlState === 'entries_paused'
            ? 'New entries paused'
            : 'Strategy resumed',
      });
      await onUpdated();
    } catch (error) {
      toaster.error({
        title: 'Could not update strategy state',
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setControlSaving(false);
    }
  };

  return (
    <Box
      p={2}
      mb={4}
      maxW="1400px"
      borderRadius="md"
      shadow="sm"
      borderWidth="1px"
      borderColor={strategy.connected ? 'gray.800' : 'orange.900'}
      overflowX="auto"
    >
      <Flex gap={2} p={4} mb={3} alignItems="baseline" whiteSpace="nowrap">
        <Flex gap={2} alignItems="baseline" flexShrink={0}>
          <Text fontSize="lg" fontWeight="bold" color="gray.200">
            {strategy.strategyName}
          </Text>
          <Badge
            colorPalette={deploymentPresentation.colorPalette}
            variant="subtle"
          >
            {strategy.deploymentLabel}
          </Badge>
        </Flex>
        <Badge
          colorPalette={strategy.enabled ? 'teal' : 'gray'}
          variant="subtle"
          fontFamily="mono"
          letterSpacing="0"
        >
          {strategy.controlState === 'entries_paused'
            ? 'entries paused'
            : strategy.enabled
              ? 'enabled'
              : 'disabled'}
        </Badge>
        <Badge colorPalette="blue" variant="outline">
          {strategy.universe}
        </Badge>
        <Badge colorPalette="cyan" variant="outline">
          TF: {strategy.interval}m
        </Badge>
        <Flex gap="1" alignItems="baseline" flexShrink={0}>
          <Text fontSize="sm" fontWeight="bold" color="fg.muted">
            connector:
          </Text>
          <Text fontSize="lg" fontWeight="bold" color="gray.200">
            {provider}
          </Text>
        </Flex>

        <Flex gap="1" alignItems="baseline" flexShrink={0}>
          <Text fontSize="sm" fontWeight="bold" color="fg.muted">
            trades:
          </Text>
          <Text fontSize="lg" fontWeight="bold" color="gray.200">
            {strategy.summary.totalTrades}
          </Text>
        </Flex>

        <Flex gap="1" alignItems="baseline" flexShrink={0}>
          <Text fontSize="sm" fontWeight="bold" color="fg.muted">
            active:
          </Text>
          <Text
            fontSize="lg"
            fontWeight="bold"
            color={
              strategy.summary.activeTrades > 0 ? 'orange.300' : 'gray.200'
            }
          >
            {strategy.summary.activeTrades}
          </Text>
        </Flex>

        <Flex
          ml="auto"
          gap={3}
          alignItems="baseline"
          justifyContent="flex-end"
          minW={0}
          flex={1}
        >
          <Text fontSize="sm" color="fg.subtle" truncate>
            {lastTrade
              ? `last trade: ${lastTrade.symbol} ${formatDateTime(lastTrade.entryTimestamp)}`
              : strategy.connected
                ? 'connected, no runtime trades yet'
                : 'runtime trades only'}
          </Text>

          <Menu.Root positioning={{ placement: 'bottom-end' }}>
            <Menu.Trigger asChild>
              <Button
                ref={actionsButton}
                size="sm"
                variant="outline"
                flexShrink={0}
              >
                Actions
              </Button>
            </Menu.Trigger>
            <Portal>
              <Menu.Positioner>
                <Menu.Content minW="160px">
                  <Menu.Item
                    value="details"
                    onClick={() => setDetailsOpen(true)}
                  >
                    Details
                  </Menu.Item>
                  <Menu.Item value="config" onClick={() => setConfigOpen(true)}>
                    View config
                  </Menu.Item>
                  <Menu.Item
                    value="control"
                    disabled={controlSaving}
                    onClick={() =>
                      void setControlState(
                        strategy.controlState === 'entries_paused'
                          ? 'active'
                          : 'entries_paused',
                      )
                    }
                  >
                    {strategy.controlState === 'entries_paused'
                      ? 'Resume entries'
                      : 'Pause new entries'}
                  </Menu.Item>
                  <Menu.Item value="orders" onClick={() => setOrdersScope({})}>
                    Orders
                  </Menu.Item>
                  {sourceStrategies.length > 0 && (
                    <Menu.Item
                      value="source"
                      onClick={() => setSourceOpen(true)}
                    >
                      Source
                    </Menu.Item>
                  )}
                  <Menu.Item value="stat" onClick={() => setStatsOpen(true)}>
                    Stat
                  </Menu.Item>
                  <Menu.Item
                    value="revisions"
                    onClick={() => setRevisionsOpen(true)}
                  >
                    Revisions
                  </Menu.Item>
                </Menu.Content>
              </Menu.Positioner>
            </Portal>
          </Menu.Root>
        </Flex>
      </Flex>

      <OrdersDrawerPanel
        title={`${strategyInstanceLabel} orders${selectedSource ? ` · ${selectedSource}` : ''}`}
        open={ordersScope !== null}
        orders={
          selectedSource
            ? runtimeOrders.filter(
                (order) => order.sourceStrategy === selectedSource,
              )
            : runtimeOrders
        }
        rowHeight={RUNTIME_ORDER_ROW_HEIGHT}
        finalFocusEl={getActionsButton}
        onOpenChange={(open) => {
          if (!open) setOrdersScope(null);
        }}
      />

      <RuntimeStrategyDetailsDrawer
        open={detailsOpen}
        strategyName={strategy.strategyName}
        deploymentId={strategy.deploymentId}
        deploymentLabel={strategy.deploymentLabel}
        onOpenChange={setDetailsOpen}
      />

      <RuntimeStrategyConfigDrawer
        open={configOpen}
        strategy={strategy}
        provider={provider}
        onOpenChange={setConfigOpen}
      />

      <RuntimeStrategyStatsDrawer
        strategy={strategy}
        provider={provider}
        open={statsOpen}
        onOpenChange={setStatsOpen}
        viewModel={viewModel}
      />

      <RuntimeStrategyRevisionsDrawer
        open={revisionsOpen}
        strategy={strategy}
        onOpenChange={setRevisionsOpen}
      />

      <Drawer.Root
        size={{ base: 'full', md: 'lg' }}
        open={sourceOpen}
        onOpenChange={({ open }) => setSourceOpen(open)}
        finalFocusEl={getActionsButton}
        lazyMount
        unmountOnExit
      >
        <Portal>
          <Drawer.Backdrop />
          <Drawer.Positioner>
            <Drawer.Content bg="bg.subtle">
              <Drawer.Header>
                <Drawer.Title>
                  {strategyInstanceLabel} source strategies
                </Drawer.Title>
                <Drawer.CloseTrigger asChild>
                  <CloseButton size="sm" aria-label="Close source strategies" />
                </Drawer.CloseTrigger>
              </Drawer.Header>
              <Drawer.Body overflow="auto">
                <Table.Root size="sm" aria-label="Source strategies">
                  <Table.Header>
                    <Table.Row>
                      <Table.ColumnHeader>Source strategy</Table.ColumnHeader>
                      <Table.ColumnHeader textAlign="end">
                        Trades
                      </Table.ColumnHeader>
                      <Table.ColumnHeader textAlign="end">
                        Active
                      </Table.ColumnHeader>
                      <Table.ColumnHeader textAlign="end">
                        Realized P&L
                      </Table.ColumnHeader>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {sourceStrategies.map(
                      ({ name, trades, active, closedPnl }) => (
                        <Table.Row key={name}>
                          <Table.Cell>
                            <Button
                              size="xs"
                              variant="plain"
                              px={0}
                              color="teal.fg"
                              onClick={() => {
                                setSourceOpen(false);
                                setOrdersScope({ sourceStrategy: name });
                              }}
                            >
                              {name}
                            </Button>
                          </Table.Cell>
                          <Table.Cell textAlign="end">{trades}</Table.Cell>
                          <Table.Cell textAlign="end">{active}</Table.Cell>
                          <Table.Cell textAlign="end" whiteSpace="nowrap">
                            {formatUsdt(closedPnl, { signed: true })}
                          </Table.Cell>
                        </Table.Row>
                      ),
                    )}
                  </Table.Body>
                </Table.Root>
              </Drawer.Body>
            </Drawer.Content>
          </Drawer.Positioner>
        </Portal>
      </Drawer.Root>

      <RuntimeStrategyChart
        orderLog={strategy.orderLog}
        revisionChanges={strategy.revisionChanges}
        stat={strategy.stat}
        startTimestamp={startTimestamp}
        endTimestamp={endTimestamp}
      />

      <SimpleGrid columns={{ base: 4, md: 8 }} p={4}>
        <StatItem stat={strategy.stat} id="netProfit" title="P&L" />
        <StatItem stat={strategy.stat} id="minAmount" title="Min Amount" />
        <StatItem stat={strategy.stat} id="maxDrawdown" title="Drawdown" />
        <StatItem stat={strategy.stat} id="orders" title="Orders" />
        <StatItem stat={strategy.stat} id="winRate" title="Win Rate" />
        <StatItem
          stat={strategy.stat}
          id="riskRewardRatio"
          title="Risk Ratio"
        />
        <StatItem
          stat={strategy.stat}
          id="maxConsecutiveWins"
          title="Max Gross Streak"
        />
        <StatItem
          stat={strategy.stat}
          id="maxConsecutiveLosses"
          title="Max Loss Streak"
        />
      </SimpleGrid>
    </Box>
  );
};
