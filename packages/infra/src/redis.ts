import { randomBytes } from 'crypto';
import Redis from 'ioredis';
import type { CliBacktestRun } from '@tradejs/types';

const TTL_1D = 86_400;
const SCREENSHOT_TOKEN_TTL_SECONDS = 15 * 60;

const toJson = (value: unknown): string => JSON.stringify(value);

const logger = {
  log: (level: string, message: string, ...args: unknown[]) => {
    const method =
      level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
    (console as any)[method](`[infra:redis] ${message}`, ...args);
  },
};

declare global {
  // предотвращаем множественные коннекты при HMR в Next.js
  var __redis__: Redis | undefined;
}

let redisConnectionWarningShown = false;
let redisUnavailable = false;

const isRedisConnectivityError = (error: Error): boolean => {
  const errorText = [error.name, error.message, String(error)].join(' ');
  return /ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|MaxRetriesPerRequestError|Connection is closed|Stream isn't writeable/i.test(
    errorText,
  );
};

const toNonNegativeInt = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const toPositiveInt = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const markRedisUnavailable = (error: Error) => {
  redisUnavailable = true;
  if (redisConnectionWarningShown) return;
  redisConnectionWarningShown = true;
  logger.log(
    'warn',
    'Redis is unavailable: %s. Cache-dependent features are temporarily disabled.',
    error.message,
  );
};

const getRedis = () => {
  if (!global.__redis__) {
    const host = process.env.REDIS_HOST || '127.0.0.1';
    const port = toPositiveInt(process.env.REDIS_PORT, 6379);
    const connectTimeout = toPositiveInt(
      process.env.REDIS_CONNECT_TIMEOUT_MS,
      3_000,
    );
    const maxRetriesPerRequest = toNonNegativeInt(
      process.env.REDIS_MAX_RETRIES_PER_REQUEST,
      1,
    );

    global.__redis__ = new Redis({
      host,
      port,
      connectTimeout,
      maxRetriesPerRequest,
      enableOfflineQueue: false,
      retryStrategy: (attempt) => Math.min(attempt * 200, 2_000),
    });
    global.__redis__.on('error', (error: Error) => {
      if (isRedisConnectivityError(error)) {
        markRedisUnavailable(error);
        return;
      }

      logger.log('error', 'Redis client error: %s', String(error));
    });
    global.__redis__.on('ready', () => {
      redisUnavailable = false;
      if (redisConnectionWarningShown) {
        redisConnectionWarningShown = false;
        logger.log('info', 'Redis connection restored');
      }
    });
  }
  return global.__redis__;
};

export const closeRedisConnection = async (): Promise<void> => {
  const redis = global.__redis__;
  if (!redis) {
    return;
  }

  global.__redis__ = undefined;
  redisUnavailable = false;
  redisConnectionWarningShown = false;
  redis.disconnect();
};

/** Fail-closed storage for MCP credentials, grants, jobs and worker leases.
 * Values use native Redis strings so consumption and compare-and-set are atomic.
 * Never pass a caller-supplied Redis key to this adapter.
 */
export const mcpStorage = {
  async get<T>(id: string): Promise<T | null> {
    const value = await (await requireReadyRedis()).get(`tradejs:mcp:v1:${id}`);
    return value === null ? null : (JSON.parse(value) as T);
  },
  async put(
    id: string,
    value: unknown,
    ttlSeconds: number,
    onlyAbsent = false,
  ) {
    const redis = await requireReadyRedis();
    const key = `tradejs:mcp:v1:${id}`;
    const result = onlyAbsent
      ? await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds, 'NX')
      : await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    return result === 'OK';
  },
  async take<T>(id: string): Promise<T | null> {
    const value = await (
      await requireReadyRedis()
    ).getdel(`tradejs:mcp:v1:${id}`);
    return value === null ? null : (JSON.parse(value) as T);
  },
  async remove(id: string) {
    return (await (await requireReadyRedis()).del(`tradejs:mcp:v1:${id}`)) > 0;
  },
  async compare(
    id: string,
    previous: unknown,
    next: unknown,
    ttlSeconds: number,
  ) {
    const result = await (
      await requireReadyRedis()
    ).eval(
      "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end; redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3]); return 1",
      1,
      `tradejs:mcp:v1:${id}`,
      JSON.stringify(previous),
      JSON.stringify(next),
      ttlSeconds,
    );
    return result === 1;
  },
  async release(id: string, previous: unknown) {
    return (
      (await (
        await requireReadyRedis()
      ).eval(
        "if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end; return redis.call('DEL',KEYS[1])",
        1,
        `tradejs:mcp:v1:${id}`,
        JSON.stringify(previous),
      )) === 1
    );
  },
  async rateLimit(id: string, maximum: number, seconds: number) {
    const count = await (
      await requireReadyRedis()
    ).eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
      1,
      `tradejs:mcp:v1:rate:${id}`,
      seconds,
    );
    return Number(count) <= maximum;
  },
  async scan(prefix: string, cursor = '0', count = 100) {
    const [nextCursor, keys] = await (
      await requireReadyRedis()
    ).scan(cursor, 'MATCH', `tradejs:mcp:v1:${prefix}*`, 'COUNT', count);
    return {
      cursor: nextCursor,
      ids: keys.map((key) => key.slice('tradejs:mcp:v1:'.length)),
    };
  },
};

/** Persistent second factors are independent of editable account settings. */
export const twoFactorStorage = {
  async read(user: string): Promise<string | null> {
    return (await requireReadyRedis()).get(`tradejs:auth:2fa:v1:${user}`);
  },
  async replace(user: string, previous: string | null, next: string | null) {
    const redis = await requireReadyRedis();
    const key = `tradejs:auth:2fa:v1:${user}`;
    if (previous === null) {
      if (next === null) return false;
      return (await redis.set(key, next, 'NX')) === 'OK';
    }
    const result = await redis.eval(
      "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; if ARGV[2]=='delete' then return redis.call('DEL',KEYS[1]) end; redis.call('SET',KEYS[1],ARGV[3]); return 1",
      1,
      key,
      previous,
      next === null ? 'delete' : 'replace',
      next ?? '',
    );
    return result === 1;
  },
  async allowAttempt(user: string, method: 'code' | 'password' = 'code') {
    const prefix =
      method === 'password'
        ? 'tradejs:auth:password:rate:v1:'
        : 'tradejs:auth:2fa:rate:v1:';
    const result = await (
      await requireReadyRedis()
    ).eval(
      "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n",
      1,
      prefix + user,
      300,
    );
    return Number(result) <= 10;
  },
};

/** Durable entry safety claims have no expiry. Only their owner can settle them. */
export const entrySafetyStorage = {
  async read(key: string): Promise<string | null> {
    return (await requireReadyRedis()).get(`tradejs:entry-safety:v1:${key}`);
  },
  async claim(key: string, value: string): Promise<boolean> {
    return (
      (await (
        await requireReadyRedis()
      ).set(`tradejs:entry-safety:v1:${key}`, value, 'NX')) === 'OK'
    );
  },
  async replace(key: string, previous: string, next: string): Promise<boolean> {
    return (
      (await (
        await requireReadyRedis()
      ).eval(
        "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; redis.call('SET',KEYS[1],ARGV[2]); return 1",
        1,
        `tradejs:entry-safety:v1:${key}`,
        previous,
        next,
      )) === 1
    );
  },
  async settle(
    key: string,
    value: string,
    receiptId?: string,
    observation?: string,
  ): Promise<boolean> {
    if (receiptId && !observation)
      throw new Error('Missing compensation observation');
    const result = await (
      await requireReadyRedis()
    ).eval(
      "if redis.call('GET',KEYS[1])~=ARGV[1] then return 0 end; if ARGV[2]=='flat' then redis.call('SET',KEYS[2],ARGV[3]) end; redis.call('DEL',KEYS[1]); return 1",
      2,
      `tradejs:entry-safety:v1:${key}`,
      `tradejs:entry-compensation:v1:${receiptId ?? key}`,
      value,
      receiptId ? 'flat' : 'released',
      observation ?? '',
    );
    return result === 1;
  },
  async readCompensation(receiptId: string): Promise<string | null> {
    return (await requireReadyRedis()).get(
      `tradejs:entry-compensation:v1:${receiptId}`,
    );
  },
};

/** Runtime portfolio state only; configuration remains Git-owned. No expiry or fail-open fallback. */
export const portfolioStateStorage = {
  async read(key: string): Promise<string | null> {
    return (await requireReadyRedis()).get(`tradejs:portfolio:v1:${key}`);
  },
  async compare(
    key: string,
    previous: string | null,
    next: string,
  ): Promise<boolean> {
    const result = await (
      await requireReadyRedis()
    ).eval(
      "local v=redis.call('GET',KEYS[1]); if (ARGV[1]=='absent' and v) or (ARGV[1]=='present' and v~=ARGV[2]) then return 0 end; redis.call('SET',KEYS[1],ARGV[3]); return 1",
      1,
      `tradejs:portfolio:v1:${key}`,
      previous === null ? 'absent' : 'present',
      previous ?? '',
      next,
    );
    return result === 1;
  },
};

/** Delete a journal's active pointer only if it still identifies the expected order. */
export const deleteRuntimeTradeReference = async (
  key: string,
  orderId: string,
): Promise<void> => {
  await (
    await requireReadyRedis()
  ).eval(
    "local t=redis.call('TYPE',KEYS[1]).ok; if t=='none' then return 0 end; local v; if t=='string' then v=redis.call('GET',KEYS[1]) else v=redis.call('JSON.GET',KEYS[1]) end; if cjson.decode(v).orderId~=ARGV[1] then return 0 end; return redis.call('DEL',KEYS[1])",
    1,
    key,
    orderId,
  );
};
export const setHashJsonFieldStrict = async <T>(
  key: string,
  field: string,
  value: T,
  options: Options = {},
): Promise<void> => {
  const redis = await requireReadyRedis();
  await redis.hset(key, field, toJson(value));
  if (options.expire) await redis.expire(key, options.expire);
};

/** One bounded SCAN page. Cursor is opaque; an empty page is not end-of-data. */
export const scanDataKeys = async (prefix: string, cursor = '0') => {
  if (!/^\d+$/.test(cursor)) throw new Error('Invalid storage cursor');
  const literalPrefix = [...prefix]
    .map((character) =>
      ['*', '?', '[', ']', '\\'].includes(character)
        ? `\\${character}`
        : character,
    )
    .join('');
  const [nextCursor, keys] = await (
    await requireReadyRedis()
  ).scan(cursor, 'MATCH', `${literalPrefix}*`, 'COUNT', 100);
  return { cursor: nextCursor, keys };
};

/** HSCAN preserves large runtime buckets without materializing the complete hash. */
export const scanHashJson = async (key: string, cursor = '0') => {
  if (!/^\d+$/.test(cursor)) throw new Error('Invalid storage cursor');
  const [next, pairs] = await (
    await requireReadyRedis()
  ).hscan(key, cursor, 'COUNT', 50);
  const values: unknown[] = [];
  for (let index = 1; index < pairs.length; index += 2)
    values.push(JSON.parse(pairs[index]));
  return { cursor: next, values };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const getRedisStatus = (redis: Redis): string =>
  String((redis as unknown as { status?: unknown }).status ?? 'ready');

const waitForRedisReady = async (redis: Redis): Promise<boolean> => {
  if (getRedisStatus(redis) === 'ready') {
    return true;
  }

  const readyTimeoutMs = toPositiveInt(
    process.env.REDIS_READY_TIMEOUT_MS,
    toPositiveInt(process.env.REDIS_CONNECT_TIMEOUT_MS, 3_000),
  );
  const startedAt = Date.now();

  while (Date.now() - startedAt < readyTimeoutMs) {
    if (getRedisStatus(redis) === 'ready') {
      return true;
    }

    if (getRedisStatus(redis) === 'end') {
      return false;
    }

    await sleep(50);
  }

  return getRedisStatus(redis) === 'ready';
};

const getReadyRedis = async (): Promise<Redis | null> => {
  if (redisUnavailable) return null;

  const redis = getRedis();
  const ready = await waitForRedisReady(redis);
  if (ready) {
    return redis;
  }

  markRedisUnavailable(
    new Error(`Redis is not ready (status=${getRedisStatus(redis)})`),
  );
  return null;
};

const toResultString = (result: unknown): string | null => {
  if (result == null) return null;
  if (typeof result === 'string') return result;
  if (Buffer.isBuffer(result)) return result.toString('utf8');
  return String(result);
};

interface Options {
  expire?: number; // TTL в секундах
}

export const publishData = async (
  channel: string,
  value: unknown,
): Promise<number> => {
  const redis = await getReadyRedis();
  if (!redis) return 0;
  return redis.publish(channel, toJson(value));
};

interface DelKeyOptions {
  raiseOnMisconf?: boolean;
}

const DEFAULT_OPTIONS: Options = {
  expire: TTL_1D,
};

const parseJsonOrDeleteKey = async (
  redis: Redis,
  key: string,
  raw: string,
  fallback: any,
) => {
  try {
    return JSON.parse(raw);
  } catch (e) {
    logger.log('error', 'failed JSON.parse(%s): %s', key, String(e));
    await redis.del(key);
    return fallback;
  }
};

const parseHashMap = (value: unknown): Record<string, string> => {
  if (!value) {
    return {};
  }

  if (Array.isArray(value)) {
    const result: Record<string, string> = {};
    for (let index = 0; index < value.length; index += 2) {
      const field = value[index];
      const fieldValue = value[index + 1];
      if (field == null || fieldValue == null) {
        continue;
      }
      result[String(field)] = toResultString(fieldValue) ?? '';
    }
    return result;
  }

  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([field, fieldValue]) => [field, toResultString(fieldValue) ?? ''],
      ),
    );
  }

  return {};
};

export const getKeys = async (prefix: string): Promise<string[]> => {
  if (redisUnavailable) return [];

  const redis = await getReadyRedis();
  if (!redis) return [];
  const keys: string[] = [];

  try {
    let cursor = '0';
    do {
      const [nextCursor, batch] = await redis.scan(
        cursor,
        'MATCH',
        `${prefix}*`,
        'COUNT',
        '200',
      );
      cursor = nextCursor;
      for (const key of batch) {
        if (key.startsWith(prefix)) {
          keys.push(key);
        }
      }
    } while (cursor !== '0');
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return [];
    }
    logger.log('warn', 'failed SCAN for %s: %s', prefix, String(e));
    return [];
  }

  return keys;
};

export const getData = async (
  key: string,
  fallback: any = [],
): Promise<any> => {
  if (redisUnavailable) return fallback;

  const redis = await getReadyRedis();
  if (!redis) return fallback;

  try {
    const rawJson = await redis.call('JSON.GET', key);
    const raw = toResultString(rawJson);
    if (raw == null) return fallback;
    return parseJsonOrDeleteKey(redis, key, raw, fallback);
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return fallback;
    }
    logger.log(
      'error',
      'failed JSON.GET %s: %s (fallback to GET)',
      key,
      String(e),
    );
  }

  try {
    const raw = await redis.get(key);
    if (raw == null) return fallback;
    return parseJsonOrDeleteKey(redis, key, raw, fallback);
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return fallback;
    }
    logger.log('error', 'failed GET %s: %s', key, String(e));
    return fallback;
  }
};

const requireReadyRedis = async (): Promise<Redis> => {
  if (redisUnavailable) {
    throw new Error('Redis is unavailable');
  }
  const redis = await getReadyRedis();
  if (!redis) {
    throw new Error('Redis is unavailable');
  }
  return redis;
};

const parseJsonStrict = (key: string, raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON stored at ${key}`, { cause: error });
  }
};

/**
 * Reads durable operational state without treating a Redis outage or malformed
 * JSON as a missing key. Use this for fail-closed controls, not cache reads.
 */
export const getDataStrict = async (key: string): Promise<unknown | null> => {
  const redis = await requireReadyRedis();
  try {
    const raw = toResultString(await redis.call('JSON.GET', key));
    return raw == null ? null : parseJsonStrict(key, raw);
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
      throw error;
    }
    if (error instanceof Error && error.message.startsWith('Invalid JSON')) {
      throw error;
    }
    logger.log(
      'error',
      'failed strict JSON.GET %s: %s (fallback to GET)',
      key,
      String(error),
    );
  }

  try {
    const raw = await redis.get(key);
    return raw == null ? null : parseJsonStrict(key, raw);
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
    }
    throw error;
  }
};

export const delKey = async (key: string): Promise<boolean> => {
  return delKeyWithOptions(key);
};

export const delKeyStrict = async (key: string): Promise<boolean> => {
  const redis = await requireReadyRedis();
  try {
    return (await redis.del(key)) === 1;
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
    }
    throw error;
  }
};

export class RedisWriteBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisWriteBlockedError';
  }
}

export const delKeyWithOptions = async (
  key: string,
  options: DelKeyOptions = {},
): Promise<boolean> => {
  if (redisUnavailable) return false;

  const { raiseOnMisconf = false } = options;
  const redis = await getReadyRedis();
  if (!redis) return false;

  try {
    const result = await redis.del(key);

    if (result === 1) {
      return true;
    }

    return false;
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return false;
    }
    const msg = String(e);
    if (raiseOnMisconf && msg.includes('MISCONF')) {
      throw new RedisWriteBlockedError(msg);
    }
    logger.log('error', 'failed DEL %s: %s', key, String(e));
    return false;
  }
};

export const setData = async <T>(
  key: string,
  data: T,
  options: Options = {},
): Promise<void> => {
  if (redisUnavailable) return;

  const { expire } = { ...DEFAULT_OPTIONS, ...options };
  const redis = await getReadyRedis();
  if (!redis) return;
  const value = toJson(data);

  try {
    await redis.call('JSON.SET', key, '$', value);
    if (expire) {
      await redis.expire(key, expire);
    }
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return;
    }
    logger.log(
      'error',
      'failed JSON.SET %s: %s (fallback to SET)',
      key,
      String(e),
    );
    try {
      if (expire) {
        await redis.set(key, value, 'EX', expire);
      } else {
        await redis.set(key, value);
      }
    } catch (e2) {
      if (e2 instanceof Error && isRedisConnectivityError(e2)) {
        markRedisUnavailable(e2);
        return;
      }
      logger.log('error', 'failed SET %s: %s', key, String(e2));
    }
  }
};

/** Writes durable operational state and surfaces every write failure. */
export const setDataStrict = async <T>(
  key: string,
  data: T,
  options: Options = {},
): Promise<void> => {
  const { expire } = { ...DEFAULT_OPTIONS, ...options };
  const redis = await requireReadyRedis();
  const value = toJson(data);
  try {
    await redis.call('JSON.SET', key, '$', value);
    if (expire) {
      await redis.expire(key, expire);
    }
    return;
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
      throw error;
    }
    logger.log(
      'error',
      'failed strict JSON.SET %s: %s (fallback to SET)',
      key,
      String(error),
    );
  }

  try {
    if (expire) {
      await redis.set(key, value, 'EX', expire);
    } else {
      await redis.set(key, value);
    }
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
    }
    throw error;
  }
};

/** Writes a JSON value only when the key does not exist. */
export const setDataIfAbsent = async <T>(
  key: string,
  data: T,
): Promise<boolean> => {
  if (redisUnavailable) return false;
  const redis = await getReadyRedis();
  if (!redis) return false;
  try {
    return (
      (await redis.call('JSON.SET', key, '$', toJson(data), 'NX')) === 'OK'
    );
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
      return false;
    }
    logger.log(
      'warn',
      'failed JSON.SET NX %s: %s (fallback to SET NX)',
      key,
      String(error),
    );
    try {
      return (await redis.set(key, toJson(data), 'NX')) === 'OK';
    } catch (fallbackError) {
      if (
        fallbackError instanceof Error &&
        isRedisConnectivityError(fallbackError)
      ) {
        markRedisUnavailable(fallbackError);
      }
      logger.log('error', 'failed SET NX %s: %s', key, String(fallbackError));
      return false;
    }
  }
};

export const incrementKey = async (key: string): Promise<number> => {
  if (redisUnavailable) throw new Error('Redis is unavailable');
  const redis = await getReadyRedis();
  if (!redis) throw new Error('Redis is unavailable');
  try {
    return await redis.incr(key);
  } catch (error) {
    if (error instanceof Error && isRedisConnectivityError(error)) {
      markRedisUnavailable(error);
    }
    throw error;
  }
};

export const setHashJsonField = async <T>(
  key: string,
  field: string,
  data: T,
  options: Options = {},
): Promise<void> => {
  if (redisUnavailable) return;

  const { expire } = { ...DEFAULT_OPTIONS, ...options };
  const redis = await getReadyRedis();
  if (!redis) return;

  try {
    await redis.call('HSET', key, field, toJson(data));
    if (expire) {
      await redis.expire(key, expire);
    }
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return;
    }
    logger.log('error', 'failed HSET %s[%s]: %s', key, field, String(e));
  }
};

export const setHashJsonFields = async <T>(
  key: string,
  entries: ReadonlyArray<{ field: string; data: T }>,
  options: Options = {},
): Promise<void> => {
  if (redisUnavailable || entries.length === 0) return;

  const { expire } = { ...DEFAULT_OPTIONS, ...options };
  const redis = await getReadyRedis();
  if (!redis) return;

  try {
    const chunkSize = 500;
    for (let offset = 0; offset < entries.length; offset += chunkSize) {
      const args = entries
        .slice(offset, offset + chunkSize)
        .flatMap(({ field, data }) => [field, toJson(data)]);
      await redis.call('HSET', key, ...args);
    }
    if (expire) {
      await redis.expire(key, expire);
    }
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return;
    }
    logger.log('error', 'failed batched HSET %s: %s', key, String(e));
  }
};

export const getHashJsonField = async <T>(
  key: string,
  field: string,
  fallback: T | null = null,
): Promise<T | null> => {
  if (redisUnavailable) return fallback;

  const redis = await getReadyRedis();
  if (!redis) return fallback;

  try {
    const value = await redis.call('HGET', key, field);
    if (typeof value !== 'string' || !value) {
      return fallback;
    }

    return JSON.parse(value) as T;
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return fallback;
    }
    logger.log('error', 'failed HGET %s[%s]: %s', key, field, String(e));
    return fallback;
  }
};

export const getHashJsonValues = async <T>(key: string): Promise<T[]> => {
  if (redisUnavailable) return [];

  const redis = await getReadyRedis();
  if (!redis) return [];

  try {
    const raw = await redis.call('HGETALL', key);
    const values = Object.values(parseHashMap(raw));
    const parsed: T[] = [];

    for (const value of values) {
      if (!value) {
        continue;
      }
      try {
        parsed.push(JSON.parse(value) as T);
      } catch (e) {
        logger.log(
          'error',
          'failed JSON.parse(HGETALL %s value): %s',
          key,
          String(e),
        );
      }
    }

    return parsed;
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return [];
    }
    logger.log('error', 'failed HGETALL %s: %s', key, String(e));
    return [];
  }
};

export const incrHashFields = async (
  key: string,
  increments: Record<string, number>,
  options: Options = {},
): Promise<void> => {
  if (redisUnavailable) return;

  const { expire } = { ...DEFAULT_OPTIONS, ...options };
  const redis = await getReadyRedis();
  if (!redis) return;

  try {
    for (const [field, increment] of Object.entries(increments)) {
      if (!Number.isFinite(increment) || increment === 0) {
        continue;
      }
      await redis.call('HINCRBY', key, field, Math.trunc(increment));
    }
    if (expire) {
      await redis.expire(key, expire);
    }
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return;
    }
    logger.log('error', 'failed HINCRBY %s: %s', key, String(e));
  }
};

export const getHashData = async (
  key: string,
): Promise<Record<string, string>> => {
  if (redisUnavailable) return {};

  const redis = await getReadyRedis();
  if (!redis) return {};

  try {
    const raw = await redis.call('HGETALL', key);
    return parseHashMap(raw);
  } catch (e) {
    if (e instanceof Error && isRedisConnectivityError(e)) {
      markRedisUnavailable(e);
      return {};
    }
    logger.log('error', 'failed HGETALL %s: %s', key, String(e));
    return {};
  }
};

type ScreenshotSessionTokenRecord = {
  userName: string;
  createdAt: string;
};

export const createScreenshotSessionToken = async (
  userName: string,
): Promise<string | null> => {
  const token = randomBytes(24).toString('hex');
  await setData(
    redisKeys.screenshotSessionToken(token),
    {
      userName,
      createdAt: new Date().toISOString(),
    } satisfies ScreenshotSessionTokenRecord,
    {
      expire: SCREENSHOT_TOKEN_TTL_SECONDS,
    },
  );
  return token;
};

export const consumeScreenshotSessionToken = async (
  token: string,
): Promise<string | null> => {
  const normalizedToken = token.trim();
  if (!normalizedToken) {
    return null;
  }

  const key = redisKeys.screenshotSessionToken(normalizedToken);
  const payload = (await getData(
    key,
    null,
  )) as ScreenshotSessionTokenRecord | null;

  if (!payload?.userName) {
    return null;
  }

  await delKey(key);
  return payload.userName;
};

export const cliBacktestRunStorage = {
  async put(run: CliBacktestRun, ttlSeconds: number) {
    const redis = await requireReadyRedis();
    const index = redisKeys.cliBacktestRuns(run.userName);
    const now = Date.now();
    const results = await redis
      .multi()
      .set(`${index}:${run.id}`, toJson(run), 'EX', ttlSeconds)
      .zremrangebyscore(index, '-inf', now)
      .zadd(index, now + ttlSeconds * 1000, run.id)
      .expire(index, Math.max(TTL_1D, ttlSeconds), 'NX')
      .expire(index, Math.max(TTL_1D, ttlSeconds), 'GT')
      .exec();
    const error = results?.find(([failure]) => failure)?.[0];
    if (error) throw error;
  },

  async list(userName: string): Promise<unknown[]> {
    const redis = await requireReadyRedis();
    const index = redisKeys.cliBacktestRuns(userName);
    const ids = await redis.zrangebyscore(index, `(${Date.now()}`, '+inf');
    if (!ids.length) return [];
    const values = await redis.mget(ids.map((id) => `${index}:${id}`));
    return values.flatMap((value) => {
      if (value == null) return [];
      try {
        const parsed: unknown = JSON.parse(value);
        return [parsed];
      } catch {
        return [];
      }
    });
  },
};

export const redisKeys = {
  users: () => 'users:index:',
  user: (userName: string) => `users:index:${userName}`,
  tradingAccounts: (userName: string) => `users:${userName}:trading-accounts:`,
  tradingAccount: (userName: string, accountId: string) =>
    `users:${userName}:trading-accounts:${accountId}`,
  runtimeDeploymentHeartbeat: (userName: string, deploymentId: string) =>
    `users:${userName}:runtime:deployments:${deploymentId}:heartbeat`,
  runtimeDeploymentCompositionState: (userName: string, deploymentId: string) =>
    `users:${userName}:runtime:deployments:${deploymentId}:composition-state`,
  runtimeDeploymentCompositionEvents: (
    userName: string,
    deploymentId: string,
  ) =>
    `users:${userName}:runtime:deployments:${deploymentId}:composition-events:`,
  runtimeDeploymentCompositionEvent: (
    userName: string,
    deploymentId: string,
    eventId: string,
  ) =>
    `users:${userName}:runtime:deployments:${deploymentId}:composition-events:${eventId}`,
  runtimeControls: (userName: string) => `users:${userName}:runtime:controls`,
  bots: (userName: string) => `users:${userName}:bots`,
  botsPrefix: () => 'users:',
  bot: (userName: string, botId: string) => `users:${userName}:bots:${botId}`,
  backtestConfig: (userName: string, config: string) =>
    `users:${userName}:backtests:configs:${config}`,
  strategies: (userName: string) => `users:${userName}:strategies`,
  strategyConfig: (
    userName: string,
    strategyName: string,
    configId = 'config',
  ) => `users:${userName}:strategies:${strategyName}:${configId}`,
  runtimeStrategyControlEvents: (userName: string) =>
    `users:${userName}:runtime:strategy-control-events:`,
  runtimeStrategyControlEvent: (userName: string, eventId: string) =>
    `users:${userName}:runtime:strategy-control-events:${eventId}`,
  strategyResults: (userName: string, strategyName: string) =>
    `users:${userName}:strategies:${strategyName}:results`,
  strategyCharts: (userName: string, mode: string) =>
    `users:${userName}:strategies:charts:${mode}`,
  strategyChartCards: (userName: string, mode: string) =>
    `users:${userName}:strategies:charts:${mode}:cards:`,
  strategyChartCard: (userName: string, mode: string, cardId: string) =>
    `users:${userName}:strategies:charts:${mode}:cards:${cardId}`,
  tests: (userName: string, strategyName?: string) =>
    strategyName
      ? `users:${userName}:tests:${strategyName}`
      : `users:${userName}:tests:`,
  testOrders: (userName: string, strategyName: string, testName: string) =>
    `users:${userName}:tests:${strategyName}:${testName}:orders`,
  testConfig: (userName: string, strategyName: string, testName: string) =>
    `users:${userName}:tests:${strategyName}:${testName}:config`,
  testStat: (userName: string, strategyName: string, testName: string) =>
    `users:${userName}:tests:${strategyName}:${testName}:stat`,
  testSummaries: (userName: string) => `users:${userName}:tests:index:summary`,
  cacheChunk: (userName: string, chunkId: string) =>
    `users:${userName}:cache:tests:chunks:${chunkId}`,
  cacheOrders: (userName: string, orderLogId: string) =>
    `users:${userName}:cache:tests:orders:${orderLogId}`,
  cachePositions: (userName: string, orderLogId: string) =>
    `users:${userName}:cache:tests:positions:${orderLogId}`,
  tickerUniverse: (
    userName: string,
    connectorName: string,
    universe?: string,
    accountId?: string,
  ) =>
    universe || accountId
      ? `users:${userName}:cache:tickers:${connectorName}:${universe ?? 'crypto'}:${accountId ?? 'default'}`
      : `users:${userName}:cache:tickers:${connectorName}`,
  signal: (symbol: string, signalId: string) => `signals:${symbol}:${signalId}`,
  signalsBySymbol: (symbol: string) => `signals:${symbol}:`,
  storeSignal: (symbol: string, signalId: string) =>
    `store:signals:${symbol}:${signalId}`,
  runtimeSignals: (userName: string) => `users:${userName}:runtime:signals:`,
  runtimeSignal: (userName: string, signalId: string) =>
    `users:${userName}:runtime:signals:${signalId}`,
  runtimeSignalBuckets: (userName: string) =>
    `users:${userName}:runtime:signals:days:`,
  runtimeSignalBucket: (
    userName: string,
    dayKey: string,
    strategyName: string,
  ) => `users:${userName}:runtime:signals:days:${dayKey}:${strategyName}`,
  runtimeSignalEvaluations: (userName: string) =>
    `users:${userName}:runtime:signal-evaluations:`,
  runtimeSignalEvaluation: (userName: string, evaluationId: string) =>
    `users:${userName}:runtime:signal-evaluations:${evaluationId}`,
  runtimeSignalEvaluationBuckets: (userName: string) =>
    `users:${userName}:runtime:signal-evaluations:days:`,
  runtimeSignalEvaluationBucket: (
    userName: string,
    dayKey: string,
    strategyName: string,
  ) =>
    `users:${userName}:runtime:signal-evaluations:days:${dayKey}:${strategyName}`,
  runtimeSignalEvaluationStatsBuckets: (userName: string) =>
    `users:${userName}:runtime:signal-evaluation-stats:days:`,
  runtimeSignalEvaluationStatsBucket: (
    userName: string,
    dayKey: string,
    strategyName: string,
    deploymentId?: string,
  ) =>
    `users:${userName}:runtime:signal-evaluation-stats:days:${dayKey}:${
      deploymentId ? `${deploymentId}:` : ''
    }${strategyName}`,
  runtimeLineageScopeBucket: (userName: string, dayKey: string) =>
    `users:${userName}:runtime:lineage-scopes:days:${dayKey}`,
  runtimeTrades: (userName: string) =>
    `users:${userName}:runtime:trade-records:`,
  runtimeTrade: (userName: string, orderId: string) =>
    `users:${userName}:runtime:trade-records:${orderId}`,
  runtimeTradeBuckets: (userName: string) =>
    `users:${userName}:runtime:trade-records:days:`,
  runtimeTradeBucket: (userName: string, dayKey: string) =>
    `users:${userName}:runtime:trade-records:days:${dayKey}`,
  runtimeClosedTradeBuckets: (userName: string) =>
    `users:${userName}:runtime:closed-trade-records:days:`,
  runtimeClosedTradeBucket: (userName: string, dayKey: string) =>
    `users:${userName}:runtime:closed-trade-records:days:${dayKey}`,
  runtimeActiveTrades: (userName: string) =>
    `users:${userName}:runtime:active-trades:`,
  runtimeActiveTrade: (userName: string, symbol: string, scopeId?: string) =>
    scopeId
      ? `users:${userName}:runtime:active-trades:${scopeId}:${symbol}`
      : `users:${userName}:runtime:active-trades:${symbol}`,
  analysis: (symbol: string, signalId: string) =>
    `analysis:${symbol}:${signalId}`,
  screenshotSessionToken: (token: string) => `auth:screenshot:${token}`,
  backtestResults: (userName: string, config: string, timestamp: string) =>
    `users:${userName}:backtests:results:${config}:${timestamp}`,
  backtestJobs: (userName: string) => `users:${userName}:backtests:jobs:`,
  cliBacktestRuns: (userName: string) => `users:${userName}:backtests:cli-runs`,
  backtestJob: (userName: string, jobId: string) =>
    `users:${userName}:backtests:jobs:${jobId}`,
  backtestRuns: (userName: string) => `users:${userName}:backtests:runs:`,
  backtestRun: (userName: string, runId: string) =>
    `users:${userName}:backtests:runs:${runId}`,
  backtestRunResults: (userName: string, runId: string) =>
    `users:${userName}:backtests:runs:${runId}:results`,
  backtestLatestRun: (userName: string, config: string) =>
    `users:${userName}:backtests:latest:${config}`,
  researchRuns: (userName: string) => `users:${userName}:research:runs:`,
  researchRun: (userName: string, runId: string) =>
    `users:${userName}:research:runs:${runId}`,
  researchLatestRun: (userName: string, strategyName: string) =>
    `users:${userName}:research:latest:${strategyName}`,
  mlSignalsByStrategy: (strategyName: string) => `ml:${strategyName}:signals:`,
  mlSignals: () => 'ml:',
  mlSignal: (strategyName: string, signalId: string) =>
    `ml:${strategyName}:signals:${signalId}`,
  mlResultsByStrategy: (strategyName: string) => `ml:${strategyName}:results:`,
  mlResults: () => 'ml:',
  mlResult: (strategyName: string, signalId: string) =>
    `ml:${strategyName}:results:${signalId}`,
};

export const entryLifecycleRetentionMs = 30 * TTL_1D * 1_000;
export const entryLifecycleMaxRecords = 4_096;
export const entryLifecycleMaxRecordBytes = 16_384;
const entryLifecycleIndex = 'tradejs:entry-lifecycle:v1:admissions';
const entryLifecycleEvictedThrough =
  'tradejs:entry-lifecycle:v1:evicted-through';
const entryLifecycleRecordPrefix = 'tradejs:entry-lifecycle:v1:entry:';
const entryLifecycleRecordKey = (id: string) => entryLifecycleRecordPrefix + id;

export const entryLifecycleStorage = {
  async create(id: string, admittedAt: number, value: string) {
    if (Buffer.byteLength(value) > entryLifecycleMaxRecordBytes)
      throw new Error('ENTRY_LIFECYCLE_RECORD_TOO_LARGE');
    const redis = await requireReadyRedis();
    const result = await redis.eval(
      `
      redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
      if not redis.call('SET', KEYS[2], ARGV[3], 'PXAT', ARGV[4], 'NX') then
        return 0
      end
      redis.call('ZADD', KEYS[1], ARGV[5], ARGV[6])
      if redis.call('PEXPIREAT', KEYS[1], ARGV[4], 'NX') == 0 then
        redis.call('PEXPIREAT', KEYS[1], ARGV[4], 'GT')
      end
      if redis.call('ZCARD', KEYS[1]) > tonumber(ARGV[2]) then
        local oldest = redis.call('ZPOPMIN', KEYS[1])
        redis.call('DEL', ARGV[7] .. oldest[1])
        local through = math.max(tonumber(oldest[2]), tonumber(redis.call('GET', KEYS[3]) or '0'))
        redis.call('SET', KEYS[3], through, 'PXAT', through + tonumber(ARGV[8]))
        if oldest[1] == ARGV[6] then return 0 end
      end
      return 1
      `,
      3,
      entryLifecycleIndex,
      entryLifecycleRecordKey(id),
      entryLifecycleEvictedThrough,
      Date.now() - entryLifecycleRetentionMs,
      entryLifecycleMaxRecords,
      value,
      admittedAt + entryLifecycleRetentionMs,
      admittedAt,
      id,
      entryLifecycleRecordPrefix,
      entryLifecycleRetentionMs,
    );
    if (result !== 1) throw new Error('ENTRY_LIFECYCLE_ADMISSION_NOT_STORED');
  },

  async evictedThrough() {
    const value = await (
      await requireReadyRedis()
    ).get(entryLifecycleEvictedThrough);
    return value === null ? null : Number(value);
  },

  async get(id: string) {
    return (await requireReadyRedis()).get(entryLifecycleRecordKey(id));
  },

  async compare(id: string, previous: string, value: string) {
    if (Buffer.byteLength(value) > entryLifecycleMaxRecordBytes)
      throw new Error('ENTRY_LIFECYCLE_RECORD_TOO_LARGE');
    return (
      (await (
        await requireReadyRedis()
      ).eval(
        `
        if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
        redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
        return 1
        `,
        1,
        entryLifecycleRecordKey(id),
        previous,
        value,
      )) === 1
    );
  },

  async *read(startTime: number, endTime: number) {
    const redis = await requireReadyRedis();
    const ids = await redis.zrangebyscore(
      entryLifecycleIndex,
      Math.max(startTime, Date.now() - entryLifecycleRetentionMs),
      `(${endTime}`,
    );
    for (let offset = 0; offset < ids.length; offset += 64) {
      const keys = ids.slice(offset, offset + 64).map(entryLifecycleRecordKey);
      for (const value of await redis.mget(...keys)) {
        if (value !== null) yield value;
      }
    }
  },
};
