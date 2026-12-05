import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { RuntimeStrategyView } from '@tradejs/types';
import { RuntimeStrategyCard } from '../RuntimeStrategyCard';

jest.mock('#shared/ActionConfirmation', () => ({
  useActionConfirmation: () => jest.fn(),
}));

jest.mock('@chakra-ui/react', () => {
  const React = require('react');
  const passthrough = ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Button = ({
    children,
    onClick,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
  }) => <button onClick={onClick}>{children}</button>;
  const MenuItem = ({
    children,
    onClick,
  }: {
    children?: React.ReactNode;
    onClick?: () => void;
  }) => (
    <button role="menuitem" onClick={onClick}>
      {children}
    </button>
  );

  return {
    Badge: passthrough,
    Box: passthrough,
    Button,
    CloseButton: Button,
    Drawer: {
      Root: ({
        children,
        open,
      }: {
        children?: React.ReactNode;
        open: boolean;
      }) => (open ? <div role="dialog">{children}</div> : null),
      Backdrop: passthrough,
      Positioner: passthrough,
      Content: passthrough,
      Header: passthrough,
      Title: passthrough,
      CloseTrigger: passthrough,
      Body: passthrough,
    },
    Flex: passthrough,
    Menu: {
      Root: passthrough,
      Trigger: passthrough,
      Positioner: passthrough,
      Content: passthrough,
      Item: MenuItem,
    },
    Portal: passthrough,
    SimpleGrid: passthrough,
    Stat: {
      Root: passthrough,
      Label: passthrough,
      ValueText: passthrough,
    },
    Table: {
      Root: ({
        children,
        'aria-label': label,
      }: React.ComponentProps<'table'>) => (
        <table aria-label={label}>{children}</table>
      ),
      Header: 'thead',
      Body: 'tbody',
      Row: 'tr',
      ColumnHeader: ({ children }: React.ComponentProps<'th'>) => (
        <th>{children}</th>
      ),
      Cell: ({ children }: React.ComponentProps<'td'>) => <td>{children}</td>,
    },
    Text: passthrough,
  };
});

jest.mock('@tradejs/core/backtest', () => ({
  getFormatted: () => ({ formatted: '0', level: 'neutral' }),
}));

jest.mock('#components/Shared/OrdersDrawer', () => ({
  formatDateTime: () => 'date',
  formatUsdt: (value: number) => `${value} USDT`,
  OrdersDrawerPanel: ({
    open,
    orders,
    onOpenChange,
  }: {
    open: boolean;
    orders: { title: string; id: string }[];
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div role="dialog">
        {orders.map(({ id, title }) => (
          <div key={id}>{title}</div>
        ))}
        <button onClick={() => onOpenChange(false)}>Close orders</button>
      </div>
    ) : null,
}));

jest.mock('../RuntimeStrategyCard.presenter', () => ({
  buildRuntimeStrategyCardViewModel: (strategy: RuntimeStrategyView) => ({
    lastTrade: null,
    runtimeOrders: strategy.orders.map(
      ({ orderId, symbol, sourceStrategy }) => ({
        id: orderId,
        title: symbol,
        sourceStrategy,
      }),
    ),
  }),
  getColorByLevel: () => 'gray.300',
  RUNTIME_ORDER_ROW_HEIGHT: 100,
}));

jest.mock('../RuntimeStrategyChart', () => ({
  RuntimeStrategyChart: () => null,
}));

jest.mock('../RuntimeStrategyDetailsDrawer', () => ({
  RuntimeStrategyDetailsDrawer: ({ open }: { open: boolean }) =>
    open ? <div>Details drawer open</div> : null,
}));

jest.mock('../RuntimeStrategyConfigDrawer', () => ({
  RuntimeStrategyConfigDrawer: () => null,
}));

jest.mock('../RuntimeStrategyStatsDrawer', () => ({
  RuntimeStrategyStatsDrawer: () => null,
}));

jest.mock('../RuntimeStrategyRevisionsDrawer', () => ({
  RuntimeStrategyRevisionsDrawer: ({ open }: { open: boolean }) =>
    open ? <div>Revisions drawer open</div> : null,
}));

jest.mock('#ui', () => ({
  toaster: { error: jest.fn(), success: jest.fn() },
}));

const strategy = {
  strategyName: 'DoubleTap',
  strategyModule: '@tradejs/strategy-double-tap-forward',
  strategyPackage: '@tradejs/strategy-double-tap-forward',
  strategyPackageVersion: '3.2.1',
  strategyRevision: 'sr1:3333333333333333',
  generation: 'candidate',
  deploymentId: 'production',
  deploymentLabel: 'Forward',
  accountLabel: 'Bybit forward',
  controlState: 'active',
  enabled: true,
  connected: true,
  universe: 'crypto',
  interval: 15,
  config: { MAX_LOSS_VALUE: 1 },
  summary: { totalTrades: 5, activeTrades: 2 },
  stat: {},
  orderLog: [],
  orders: [],
  revisionChanges: [],
} as unknown as RuntimeStrategyView;

describe('RuntimeStrategyCard', () => {
  it('keeps the header compact with deployment identity and no config details', () => {
    render(
      <RuntimeStrategyCard
        strategy={strategy}
        provider="bybit"
        startTimestamp={100}
        endTimestamp={200}
        onUpdated={jest.fn()}
      />,
    );

    expect(screen.getByText('Forward')).toBeTruthy();
    expect(screen.queryByText('account: Bybit forward')).toBeNull();
    expect(screen.queryByText('version: 3.2.1')).toBeNull();
    expect(screen.queryByText('generation: candidate')).toBeNull();
    expect(screen.queryByText('max loss: 1')).toBeNull();
    expect(
      screen.queryByRole('table', { name: 'Source strategies' }),
    ).toBeNull();
  });

  it('shows source strategy totals in a drawer and opens only that strategy’s orders', () => {
    const portfolio = {
      ...strategy,
      sourceStrategies: [
        { name: 'DoubleTap', trades: 1, active: 1, closedPnl: 0 },
        { name: 'TradingPatterns', trades: 1, active: 0, closedPnl: 3 },
      ],
      orders: [
        {
          orderId: 'double-tap',
          symbol: 'ETHUSDT',
          sourceStrategy: 'DoubleTap',
        },
        {
          orderId: 'patterns',
          symbol: 'BTCUSDT',
          sourceStrategy: 'TradingPatterns',
        },
      ],
    } as RuntimeStrategyView;
    render(
      <RuntimeStrategyCard
        strategy={portfolio}
        provider="bybit"
        startTimestamp={100}
        endTimestamp={200}
        onUpdated={jest.fn()}
      />,
    );

    expect(
      screen.queryByRole('table', { name: 'Source strategies' }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Source' }));
    const table = within(screen.getByRole('dialog')).getByRole('table', {
      name: 'Source strategies',
    });
    expect(within(table).getByText('3 USDT')).toBeTruthy();
    fireEvent.click(
      within(table).getByRole('button', { name: 'TradingPatterns' }),
    );
    expect(
      screen.queryByRole('table', { name: 'Source strategies' }),
    ).toBeNull();
    expect(screen.getByText('BTCUSDT')).toBeTruthy();
    expect(screen.queryByText('ETHUSDT')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Close orders' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Orders' }));
    expect(screen.getByText('BTCUSDT')).toBeTruthy();
    expect(screen.getByText('ETHUSDT')).toBeTruthy();
  });

  it('keeps Revisions last in Actions and opens its drawer', () => {
    render(
      <RuntimeStrategyCard
        strategy={strategy}
        provider="bybit"
        startTimestamp={100}
        endTimestamp={200}
        onUpdated={jest.fn()}
      />,
    );

    const menuItems = screen.getAllByRole('menuitem');
    expect(menuItems.map((item) => item.textContent)).toEqual([
      'Details',
      'View config',
      'Pause new entries',
      'Orders',
      'Stat',
      'Revisions',
    ]);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Details' }));
    expect(screen.getByText('Details drawer open')).toBeTruthy();

    fireEvent.click(menuItems.at(-1)!);
    expect(screen.getByText('Revisions drawer open')).toBeTruthy();
  });
});
