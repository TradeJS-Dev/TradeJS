import { getClient } from './client';

const SOURCE = 'bybit:/v5/market/instruments-info';
const PAGE_LIMIT = 500;

type BybitClient = NonNullable<Awaited<ReturnType<typeof getClient>>>;

type TradingFilters = Record<string, string>;

export type BybitMarketInstrument = {
  symbol: string;
  listedAt: number;
  symbolType: string;
  marketRegion: string;
  deliveryAt: number | null;
  fundingIntervalMinutes: number | null;
  priceFilter: TradingFilters;
  lotSizeFilter: TradingFilters;
  leverageFilter: TradingFilters;
};

export type BybitMarketSnapshot = {
  version: 1;
  source: typeof SOURCE;
  category: 'linear';
  contractType: 'LinearPerpetual';
  status: 'Trading';
  settleCoin: 'USDT';
  startedAt: number;
  observedAt: number;
  instruments: BybitMarketInstrument[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const positiveInteger = (value: unknown) => {
  const number =
    typeof value === 'string' || typeof value === 'number'
      ? Number(value)
      : NaN;
  return Number.isSafeInteger(number) && number > 0 ? number : null;
};

const readFilters = (value: unknown): TradingFilters => {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && /^\d+(?:\.\d+)?$/.test(entry[1]),
      )
      .sort(([a], [b]) => a.localeCompare(b)),
  );
};

export const loadBybitMarketSnapshot = async (
  readPage: (cursor?: string) => Promise<unknown>,
  now = Date.now,
): Promise<BybitMarketSnapshot> => {
  const startedAt = now();
  const instruments: BybitMarketInstrument[] = [];
  const seenSymbols = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    if (seenCursors.size >= 100)
      throw new Error('Bybit snapshot exceeded page budget');
    const page = await readPage(cursor);
    if (!isRecord(page) || page.retCode !== 0 || !isRecord(page.result)) {
      throw new Error(
        `Bybit snapshot page failed (${isRecord(page) ? page.retCode : 'invalid response'})`,
      );
    }
    const { category, list, nextPageCursor } = page.result;
    if (
      category !== 'linear' ||
      !Array.isArray(list) ||
      !list.length ||
      list.length > PAGE_LIMIT ||
      (list.length === PAGE_LIMIT && nextPageCursor === '') ||
      typeof nextPageCursor !== 'string' ||
      (nextPageCursor && seenCursors.has(nextPageCursor))
    ) {
      throw new Error('Bybit snapshot pagination is incomplete');
    }
    for (const raw of list as unknown[]) {
      if (
        !isRecord(raw) ||
        typeof raw.symbol !== 'string' ||
        !raw.symbol ||
        typeof raw.contractType !== 'string' ||
        typeof raw.status !== 'string' ||
        typeof raw.settleCoin !== 'string' ||
        typeof raw.quoteCoin !== 'string'
      )
        throw new Error('Bybit snapshot contains an incomplete instrument');
      if (seenSymbols.has(raw.symbol))
        throw new Error(`Duplicate Bybit instrument: ${raw.symbol}`);
      seenSymbols.add(raw.symbol);

      if (
        raw.contractType !== 'LinearPerpetual' ||
        raw.status !== 'Trading' ||
        raw.settleCoin !== 'USDT' ||
        raw.quoteCoin !== 'USDT'
      )
        continue;

      const listedAt = positiveInteger(raw.launchTime);
      const priceFilter = readFilters(raw.priceFilter);
      const lotSizeFilter = readFilters(raw.lotSizeFilter);
      if (
        !listedAt ||
        !(Number(priceFilter.tickSize) > 0) ||
        !(Number(lotSizeFilter.qtyStep) > 0) ||
        !(Number(lotSizeFilter.minOrderQty) > 0)
      )
        throw new Error(
          `Bybit snapshot contains incomplete trading rules for ${raw.symbol}`,
        );

      instruments.push({
        symbol: raw.symbol,
        listedAt,
        symbolType: typeof raw.symbolType === 'string' ? raw.symbolType : '',
        marketRegion:
          typeof raw.marketRegion === 'string' ? raw.marketRegion : '',
        deliveryAt: positiveInteger(raw.deliveryTime),
        fundingIntervalMinutes: positiveInteger(raw.fundingInterval),
        priceFilter,
        lotSizeFilter,
        leverageFilter: readFilters(raw.leverageFilter),
      });
    }
    cursor = nextPageCursor || undefined;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);

  if (!instruments.length)
    throw new Error('Bybit snapshot contains no Trading USDT perpetuals');
  return {
    version: 1,
    source: SOURCE,
    category: 'linear',
    contractType: 'LinearPerpetual',
    status: 'Trading',
    settleCoin: 'USDT',
    startedAt,
    observedAt: now(),
    instruments: instruments.sort((a, b) => a.symbol.localeCompare(b.symbol)),
  };
};

export const fetchBybitMarketSnapshot = async () => {
  const client: BybitClient | null = await getClient(
    { userName: 'root' },
    'public',
  );
  if (!client) throw new Error('Bybit market data client unavailable');
  return loadBybitMarketSnapshot((cursor) =>
    client.getInstrumentsInfo({
      category: 'linear',
      status: 'Trading',
      limit: PAGE_LIMIT,
      cursor,
    }),
  );
};
