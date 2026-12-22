import { NextResponse } from 'next/server';
import { getRegisteredIndicatorEntries } from '@tradejs/core/indicators';
import { intervalToMs } from '@tradejs/core/data';
import { ensureIndicatorPluginsLoaded } from '@tradejs/node/registry';
import { readIndicatorSeries } from '@tradejs/node/dataProviders';
import { getData, redisKeys } from '@tradejs/infra/redis';
import type { Interval, Test } from '@tradejs/types';
import { getCurrentUserName } from '#app/lib/currentUser';

const root =
  String(process.env.PROJECT_CWD || process.cwd()).trim() || process.cwd();
const validName = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 256 && !v.includes('\0');
const badRequest = () =>
  NextResponse.json({ error: 'Invalid indicator window' }, { status: 400 });
const unavailable = () =>
  NextResponse.json(
    { error: 'No matching indicator archive' },
    { status: 404 },
  );

export async function POST(request: Request) {
  const user = await getCurrentUserName();
  if (!user)
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await request.json().catch(() => null);
  if (
    !body ||
    !validName(body.id) ||
    !validName(body.symbol) ||
    typeof body.interval !== 'string' ||
    !Array.isArray(body.timestamps) ||
    !body.timestamps.length ||
    body.timestamps.length > 2048
  )
    return badRequest();
  const { id, symbol, interval, timestamps, backtest } = body;
  let width: number;
  try {
    width = intervalToMs(interval as Interval);
  } catch {
    return badRequest();
  }
  if (
    !Number.isSafeInteger(width) ||
    timestamps.some(
      (t: number, i: number) =>
        !Number.isSafeInteger(t) ||
        t < 0 ||
        t > Date.now() ||
        (i > 0 && t - timestamps[i - 1] < Math.min(width, 28 * 86400000)),
    ) ||
    timestamps.at(-1) - timestamps[0] > Math.max(366 * 86400000, 2048 * width)
  )
    return badRequest();
  try {
    await ensureIndicatorPluginsLoaded(root);
    const source = getRegisteredIndicatorEntries(root).find(
      (e) => e.indicator.id === id,
    )?.renderer?.provider;
    if (!source) return unavailable();
    let saved: Test['dataRun'];
    if (backtest !== undefined) {
      if (!validName(backtest?.name) || !validName(backtest?.strategy))
        return badRequest();
      const test: Test | null = await getData(
        redisKeys.testConfig(user, backtest.strategy, backtest.name),
      );
      if (
        !test?.dataRun?.snapshot ||
        test.userName !== user ||
        test.symbol !== symbol ||
        test.name !== backtest.name ||
        test.strategyName !== backtest.strategy ||
        (test.interval ?? test.strategyConfig.INTERVAL) !== interval
      )
        return unavailable();
      saved = test.dataRun;
    }
    const series = await readIndicatorSeries({
      root,
      source,
      symbol,
      interval,
      timestamps,
      saved,
      signal: request.signal,
    });
    return series
      ? NextResponse.json(series, {
          headers: { 'Cache-Control': 'private, no-store' },
        })
      : unavailable();
  } catch {
    return NextResponse.json(
      { error: 'Indicator data unavailable' },
      { status: 503 },
    );
  }
}
