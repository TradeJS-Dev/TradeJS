/** @jest-environment node */
import { RestClientV5 } from 'bybit-api';
import { delay } from '@tradejs/core/async';
import { prepareBybitLeverage, withBybitOrderLock } from '../leverage';

jest.mock('@tradejs/core/async', () => ({ delay: jest.fn() }));

const fixture = () => {
  let leverage = '10';
  const position = {
    symbol: 'BTCUSDT',
    positionIdx: 0,
    side: 'Buy',
    size: '0',
    positionValue: '0',
    riskId: 1,
  };
  const tiers = [
    { id: 1, symbol: 'BTCUSDT', riskLimitValue: '1000', maxLeverage: '100' },
    { id: 2, symbol: 'BTCUSDT', riskLimitValue: '10000', maxLeverage: '10' },
  ];
  const filter = { minLeverage: '1', maxLeverage: '100', leverageStep: '0.01' };
  const setting = { symbol: position.symbol, positionIdx: 0, leverage: '20' };
  const api = {
    getFuturesLeverage: jest.fn(async () => ({
      retCode: 0,
      result: { category: 'linear', list: [setting] },
    })),
    getInstrumentsInfo: jest.fn(async () => ({
      retCode: 0,
      result: {
        list: [
          {
            symbol: 'BTCUSDT',
            priceFilter: { tickSize: '0.1' },
            lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001' },
            leverageFilter: filter,
          },
        ],
      },
    })),
    getPositionInfo: jest.fn(async () => ({
      retCode: 0,
      result: { list: [{ ...position, leverage }], nextPageCursor: '' },
    })),
    getActiveOrders: jest.fn(async () => ({
      retCode: 0,
      result: {
        list: [] as {
          symbol: string;
          reduceOnly: boolean;
          side: string;
          leavesQty: string;
          price: string;
        }[],
        nextPageCursor: '',
      },
    })),
    getRiskLimit: jest.fn(async () => ({
      retCode: 0,
      result: { list: tiers, nextPageCursor: '' },
    })),
    setLeverage: jest.fn(async ({ buyLeverage }: { buyLeverage: string }) => {
      leverage = buyLeverage;
      return { retCode: 0 };
    }),
  };
  const client = Object.assign(
    new RestClientV5({ syncTimeBeforePrivateRequests: false }),
    api,
  );
  const onCheck = jest.fn();
  const prepare = (requested = 20, qty = 1) =>
    prepareBybitLeverage({
      client,
      marketClient: client,
      symbol: 'BTCUSDT',
      requested,
      direction: 'LONG',
      qty,
      price: 100,
      onCheck,
    });
  return { api, prepare, filter, position, tiers, onCheck, setting };
};

const splitPages = (
  { api, position }: ReturnType<typeof fixture>,
  { first = '20', second = '10', size = '0', retCode = 0 } = {},
) => {
  api.setLeverage.mockImplementationOnce(async () => {
    for (let i = 0; i < 3; i += 1) {
      api.getPositionInfo
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [{ ...position, size: '0', leverage: first }],
            nextPageCursor: 'next',
          },
        })
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [
              { ...position, size: i === 1 ? size : '0', leverage: second },
            ],
            nextPageCursor: '',
          },
        });
    }
    return { retCode };
  });
};

describe('Bybit leverage preparation', () => {
  beforeEach(() => {
    jest.mocked(delay).mockClear();
  });

  it.each([
    ['100', 20, null],
    ['10', 10, 'instrument_limit'],
    ['5', 5, 'instrument_limit'],
  ] as const)(
    'requests 20x capped by instrument %s',
    async (max, effective, reason) => {
      const { prepare, api, filter } = fixture();
      filter.maxLeverage = max;
      await expect(prepare()).resolves.toMatchObject({
        requested: 20,
        effective,
        reductionReason: reason,
      });
      expect(api.setLeverage).toHaveBeenCalledWith({
        category: 'linear',
        symbol: 'BTCUSDT',
        buyLeverage: String(effective),
        sellLeverage: String(effective),
      });
      expect(api.getFuturesLeverage).not.toHaveBeenCalled();
    },
  );

  it('rounds down to the permitted leverage step', async () => {
    const { prepare, filter } = fixture();
    filter.leverageStep = '0.5';
    await expect(prepare(19.8)).resolves.toMatchObject({
      effective: 19.5,
      reductionReason: 'leverage_step',
    });
  });

  it('accounts for the resulting position and pending entry orders without changing quantity', async () => {
    const { prepare, api, position } = fixture();
    Object.assign(position, { size: '5', positionValue: '500' });
    api.getActiveOrders.mockResolvedValue({
      retCode: 0,
      result: {
        list: [
          {
            symbol: 'BTCUSDT',
            reduceOnly: false,
            side: 'Buy',
            leavesQty: '5',
            price: '100',
          },
          {
            symbol: 'BTCUSDT',
            reduceOnly: true,
            side: 'Sell',
            leavesQty: '100',
            price: '100',
          },
        ],
        nextPageCursor: '',
      },
    });
    await expect(prepare()).resolves.toMatchObject({
      effective: 10,
      reductionReason: 'risk_limit',
    });
  });

  it('respects the current position risk tier even for a small addition', async () => {
    const { prepare, position } = fixture();
    Object.assign(position, { size: '1', positionValue: '100', riskId: 2 });
    await expect(prepare()).resolves.toMatchObject({ effective: 10 });
  });

  it('uses the active risk tier on a later page of positions for the symbol', async () => {
    const { prepare, api, position } = fixture();
    const active = {
      ...position,
      size: '1',
      positionValue: '100',
      leverage: '10',
      riskId: 2,
    };
    api.getPositionInfo
      .mockResolvedValueOnce({
        retCode: 0,
        result: {
          list: [{ ...position, leverage: '10' }],
          nextPageCursor: 'second',
        },
      })
      .mockResolvedValueOnce({
        retCode: 0,
        result: { list: [active], nextPageCursor: '' },
      });
    await expect(prepare()).resolves.toMatchObject({
      effective: 10,
      reductionReason: 'risk_limit',
    });
    expect(api.getPositionInfo).toHaveBeenNthCalledWith(2, {
      category: 'linear',
      symbol: position.symbol,
      cursor: 'second',
    });
  });

  it('fails before changing leverage if position pagination is incomplete', async () => {
    const { prepare, api } = fixture();
    api.getPositionInfo.mockResolvedValue({
      retCode: 0,
      result: { list: [], nextPageCursor: 'same' },
    });
    await expect(prepare()).rejects.toThrow(
      'BYBIT_LEVERAGE_POSITION_INCOMPLETE',
    );
    expect(api.getPositionInfo).toHaveBeenCalledTimes(2);
    expect(api.setLeverage).not.toHaveBeenCalled();
  });

  it('preserves the exchange code when a position query is rejected', async () => {
    const { prepare, api } = fixture();
    api.getPositionInfo.mockResolvedValue({
      retCode: 33004,
      result: { list: [], nextPageCursor: '' },
    });
    await expect(prepare()).rejects.toThrow('BYBIT_LEVERAGE_POSITION_33004');
    expect(api.setLeverage).not.toHaveBeenCalled();
  });

  it('accepts not-modified only when the exchange confirms the desired leverage', async () => {
    const { prepare, api } = fixture();
    api.setLeverage.mockResolvedValue({ retCode: 110043 });
    await expect(prepare(10)).resolves.toMatchObject({ effective: 10 });
    await expect(prepare(20)).rejects.toThrow('BYBIT_LEVERAGE_NOT_CONFIRMED');
  });

  it('does not retry or accept an invalid leverage reading', async () => {
    const { prepare, api, position, onCheck } = fixture();
    api.setLeverage.mockImplementationOnce(async () => {
      api.getPositionInfo.mockResolvedValueOnce({
        retCode: 0,
        result: { list: [{ ...position, leverage: '' }], nextPageCursor: '' },
      });
      return { retCode: 0 };
    });
    await expect(prepare()).rejects.toThrow('BYBIT_LEVERAGE_NOT_CONFIRMED');
    expect(delay).not.toHaveBeenCalled();
    expect(api.getPositionInfo).toHaveBeenCalledTimes(2);
    expect(api.setLeverage).toHaveBeenCalledTimes(1);
    expect(onCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        readings: [{ pageSizes: [1], leverage: [null] }],
      }),
    );
  });

  it('restarts each read at page one and rejects a conflict without independent confirmation', async () => {
    const f = fixture();
    const { prepare, api, position, onCheck } = f;
    splitPages(f);
    api.getFuturesLeverage.mockRejectedValueOnce(new Error('timeout'));
    await expect(prepare()).rejects.toThrow('BYBIT_LEVERAGE_NOT_CONFIRMED');
    expect(api.setLeverage).toHaveBeenCalledTimes(1);
    expect(api.getPositionInfo).toHaveBeenCalledTimes(7);
    const query = { category: 'linear', symbol: position.symbol };
    expect(api.getPositionInfo).toHaveBeenNthCalledWith(6, query);
    expect(api.getPositionInfo).toHaveBeenNthCalledWith(7, {
      ...query,
      cursor: 'next',
    });
    expect(onCheck).toHaveBeenCalledWith(
      expect.objectContaining({
        readings: Array(3).fill({ pageSizes: [1, 1], leverage: [20, 10] }),
        futuresLeverage: { retCode: null, leverage: null },
      }),
    );
  });

  it('confirms the capped setting after a not-modified response', async () => {
    const f = fixture();
    f.filter.maxLeverage = '12.5';
    f.setting.leverage = '12.50';
    splitPages(f, { first: '12.5', retCode: 110043 });
    await expect(f.prepare()).resolves.toMatchObject({
      requested: 20,
      effective: 12.5,
      reductionReason: 'instrument_limit',
    });
    expect(f.api.getFuturesLeverage).toHaveBeenCalledTimes(1);
    expect(f.api.setLeverage).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'open before the update', beforeSize: '1' },
    { name: 'open on the middle read only', size: '1' },
    { name: 'unknown position size', size: '' },
    { name: 'wrong first page', first: '10', second: '20' },
    { name: 'unrecognized second value', second: '5' },
  ])(
    'does not override position data when $name',
    async ({ beforeSize, ...pages }) => {
      const f = fixture();
      f.position.size = beforeSize ?? '0';
      splitPages(f, pages);
      await expect(f.prepare()).rejects.toThrow('BYBIT_LEVERAGE_NOT_CONFIRMED');
      expect(f.api.getFuturesLeverage).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: 'API rejection', retCode: 10001 },
    { name: 'wrong category', category: 'inverse' },
    { name: 'incomplete response', nextPageCursor: 'next' },
    { name: 'wrong instrument', symbol: 'ETHUSDT' },
    { name: 'hedged position', positionIdx: 2 },
    { name: 'no rows', count: 0 },
    { name: 'duplicate rows', count: 2 },
    { name: 'unavailable setting', leverage: '' },
    { name: 'invalid number', leverage: '0x14' },
  ])(
    'blocks a split result with $name in symbol-info',
    async ({
      retCode = 0,
      category = 'linear',
      count = 1,
      nextPageCursor,
      name: _name,
      ...overrides
    }) => {
      const f = fixture();
      splitPages(f);
      f.api.getFuturesLeverage.mockResolvedValueOnce({
        retCode,
        result: {
          category,
          ...(nextPageCursor ? { nextPageCursor } : {}),
          list: Array.from({ length: count }, () => ({
            ...f.setting,
            ...overrides,
          })),
        },
      });
      await expect(f.prepare()).rejects.toThrow('BYBIT_LEVERAGE_NOT_CONFIRMED');
      expect(f.onCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          futuresLeverage: { retCode, leverage: null },
        }),
      );
    },
  );

  it('stops on an exchange error during confirmation without another write or read', async () => {
    const { prepare, api, position } = fixture();
    api.setLeverage.mockImplementationOnce(async () => {
      api.getPositionInfo
        .mockResolvedValueOnce({
          retCode: 0,
          result: {
            list: [{ ...position, leverage: '10' }],
            nextPageCursor: '',
          },
        })
        .mockResolvedValueOnce({
          retCode: 33004,
          result: { list: [], nextPageCursor: '' },
        });
      return { retCode: 0 };
    });
    await expect(prepare()).rejects.toThrow('BYBIT_LEVERAGE_POSITION_33004');
    expect(delay).toHaveBeenCalledTimes(1);
    expect(api.getPositionInfo).toHaveBeenCalledTimes(3);
    expect(api.setLeverage).toHaveBeenCalledTimes(1);
  });

  it('refreshes instrument metadata and risk limits once after a known restriction', async () => {
    const { prepare, api, filter } = fixture();
    api.setLeverage.mockImplementationOnce(async () => {
      filter.maxLeverage = '5';
      return { retCode: 110013 };
    });
    await expect(prepare()).resolves.toMatchObject({ effective: 5 });
    expect(api.getInstrumentsInfo).toHaveBeenCalledTimes(2);
    expect(api.setLeverage).toHaveBeenCalledTimes(2);
  });

  it.each([110036, 110038, 10005, 110044])(
    'does not retry an unsupported mode or account failure %s',
    async (code) => {
      const { prepare, api } = fixture();
      api.setLeverage.mockResolvedValue({ retCode: code });
      await expect(prepare()).rejects.toThrow(`BYBIT_SET_LEVERAGE_${code}`);
      expect(api.setLeverage).toHaveBeenCalledTimes(1);
    },
  );

  it('does not retry a timeout with an unknown outcome', async () => {
    const { prepare, api } = fixture();
    api.setLeverage.mockRejectedValue(new Error('timeout'));
    await expect(prepare()).rejects.toThrow('timeout');
    expect(api.setLeverage).toHaveBeenCalledTimes(1);
  });

  it('bounds retries when risk limits remain incompatible', async () => {
    const { prepare, api } = fixture();
    api.setLeverage.mockResolvedValue({ retCode: 110086 });
    await expect(prepare()).rejects.toThrow('BYBIT_SET_LEVERAGE_110086');
    expect(api.setLeverage).toHaveBeenCalledTimes(2);
  });

  it.each([0, -1, NaN, Infinity])(
    'rejects invalid requested leverage %s',
    async (value) => {
      const { prepare, api } = fixture();
      await expect(prepare(value)).rejects.toThrow(
        'BYBIT_INVALID_REQUESTED_LEVERAGE',
      );
      expect(api.setLeverage).not.toHaveBeenCalled();
    },
  );

  it('blocks missing instrument limits and unknown account state', async () => {
    const { prepare, filter, api } = fixture();
    filter.maxLeverage = '';
    await expect(prepare()).rejects.toThrow('BYBIT_INVALID_MAX_LEVERAGE');
    expect(api.setLeverage).not.toHaveBeenCalled();
  });

  it('blocks portfolio margin and hedge mode rather than changing account mode', async () => {
    const { prepare, api, position } = fixture();
    api.getPositionInfo.mockResolvedValueOnce({
      retCode: 0,
      result: { list: [{ ...position, leverage: '' }], nextPageCursor: '' },
    });
    await expect(prepare()).rejects.toThrow('BYBIT_INVALID_POSITION_LEVERAGE');
    position.positionIdx = 1;
    await expect(prepare()).rejects.toThrow(
      'BYBIT_LEVERAGE_POSITION_MODE_UNSUPPORTED',
    );
    expect(api.setLeverage).not.toHaveBeenCalled();
  });

  it('blocks exposure above every risk tier', async () => {
    const { prepare, api } = fixture();
    await expect(prepare(20, 200)).rejects.toThrow(
      'BYBIT_LEVERAGE_RISK_LIMIT_EXCEEDED',
    );
    expect(api.setLeverage).not.toHaveBeenCalled();
  });
});

describe('Bybit order serialization', () => {
  it('holds the account/symbol queue until submission finishes, releases on errors, and isolates accounts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const first = withBybitOrderLock('alice/BTCUSDT', async () => {
      events.push('first');
      await gate;
      throw new Error('rejected');
    });
    const failed = expect(first).rejects.toThrow('rejected');
    const second = withBybitOrderLock('alice/BTCUSDT', async () => {
      events.push('second');
    });
    await withBybitOrderLock('bob/BTCUSDT', async () => {
      events.push('other-account');
    });
    expect(events).toEqual(['first', 'other-account']);
    release();
    await Promise.all([failed, second]);
    expect(events).toEqual(['first', 'other-account', 'second']);
  });
});
