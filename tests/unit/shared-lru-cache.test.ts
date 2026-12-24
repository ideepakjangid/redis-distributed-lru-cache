import { describe, expect, it, vi } from 'vitest';
import { SharedLRUCache } from '../../src/cache/shared-lru-cache.js';
import { SingleFlight } from '../../src/cache/single-flight.js';
import {
  LoaderExecutionError,
  LoaderTimeoutError,
  LockAcquisitionError,
} from '../../src/errors/cache-errors.js';
import type { ILockManager, LockHandle } from '../../src/interfaces/cache.js';
import type { ILuaScriptRunner, IRedisClient } from '../../src/interfaces/redis.js';
import { MetricsCollector } from '../../src/metrics/metrics.js';
import { RedisKeyBuilder } from '../../src/utils/keys.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { JsonSerializer } from '../../src/utils/serializer.js';

function createFakeRedis(): IRedisClient {
  return {
    connect: async () => undefined,
    shutdown: async () => undefined,
    ping: async () => 'PONG',
    getState: () => 'ready',
    isReady: () => true,
    scriptLoad: async () => 'sha',
    evalSha: async () => null,
    eval: async () => null,
    getMemoryInfo: async () => ({
      usedMemoryBytes: 2048,
      maxMemoryBytes: 10240,
      usedMemoryHuman: '2K',
      maxMemoryHuman: '10K',
      maxMemoryPolicy: 'noeviction',
      utilizationRatio: 0.2,
    }),
    hGet: async () => null,
    hGetAll: async () => ({}),
    hLen: async () => 0,
    zCard: async () => 0,
    zScore: async () => null,
    zRange: async () => [],
    get: async () => null,
    pTtl: async () => -2,
  };
}

function createMockLock(
  key: string,
  fencingToken = 1,
): { lock: LockHandle; releaseMock: ReturnType<typeof vi.fn<() => Promise<boolean>>> } {
  const releaseMock = vi.fn<() => Promise<boolean>>(async () => true);
  const extendMock = vi.fn<() => Promise<boolean>>(async () => true);
  return {
    lock: {
      key,
      token: `tok-${fencingToken}`,
      fencingToken,
      ttlMs: 1000,
      expiresAtMs: Date.now() + 1000,
      release: releaseMock,
      extend: extendMock,
      isLikelyExpired: () => false,
      isLost: () => false,
    },
    releaseMock,
  };
}

function buildCache(lua: ILuaScriptRunner, lockManager: ILockManager): SharedLRUCache {
  return new SharedLRUCache({
    redis: createFakeRedis(),
    lua,
    keys: new RedisKeyBuilder('unit'),
    serializer: new JsonSerializer(),
    lockManager,
    singleFlight: new SingleFlight(),
    metrics: new MetricsCollector(),
    cacheConfig: {
      namespace: 'unit',
      maxEntries: 10,
      defaultTtlMs: 60000,
      maxCleanupBatch: 32,
      cleanupIntervalMs: 0,
      loaderTimeoutMs: 100,
    },
    lockConfig: {
      ttlMs: 1000,
      maxRetries: 1,
      retryBaseDelayMs: 5,
      retryMaxDelayMs: 10,
      autoExtend: false,
      extendIntervalRatio: 0.5,
    },
    instanceId: 'unit-1',
    logger: createSilentLogger(),
  });
}

describe('SharedLRUCache (unit tests)', () => {
  it('wraps loader timeouts in LoaderTimeoutError and always releases the lock', async () => {
    const { lock, releaseMock } = createMockLock('slow', 3);
    const lua: ILuaScriptRunner = {
      preloadAll: async () => undefined,
      runRaw: vi.fn(async () => null),
    };
    const lockManager: ILockManager = {
      tryAcquire: vi.fn(async () => lock),
      acquire: vi.fn(async () => lock),
      releaseByToken: async () => true,
      extendByToken: async () => true,
    };

    const cache = buildCache(lua, lockManager);
    await expect(
      cache.getOrLoad(
        'slow',
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 250));
          return 'too-late';
        },
        { loaderTimeoutMs: 50 },
      ),
    ).rejects.toThrow(LoaderTimeoutError);

    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('wraps loader errors in LoaderExecutionError and releases the lock', async () => {
    const { lock, releaseMock } = createMockLock('bad', 2);
    const lua: ILuaScriptRunner = {
      preloadAll: async () => undefined,
      runRaw: vi.fn(async () => null),
    };
    const lockManager: ILockManager = {
      tryAcquire: vi.fn(async () => lock),
      acquire: vi.fn(async () => lock),
      releaseByToken: async () => true,
      extendByToken: async () => true,
    };

    const cache = buildCache(lua, lockManager);
    await expect(
      cache.getOrLoad('bad', async () => {
        throw new Error('db down');
      }),
    ).rejects.toThrow(LoaderExecutionError);

    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('re-checks Redis cache on STALE_FENCING_TOKEN rejection and returns fresh value', async () => {
    const serializer = new JsonSerializer();
    const freshRaw = serializer.serialize({ version: 2 }, 9);
    const { lock, releaseMock } = createMockLock('fenced', 5);
    let getCalls = 0;

    const lua: ILuaScriptRunner = {
      preloadAll: async () => undefined,
      runRaw: vi.fn(async (name: string) => {
        if (name === 'get') {
          getCalls += 1;
          // Misses until the stale write is rejected, then finds the winner's fresh value.
          return getCalls < 4 ? null : [freshRaw, 0, -1, 10];
        }
        if (name === 'set') {
          return ['STALE_FENCING_TOKEN', 0, 1, 0, 0, 9];
        }
        return null;
      }),
    };

    const lockManager: ILockManager = {
      tryAcquire: vi.fn(async () => lock),
      acquire: vi.fn(async () => lock),
      releaseByToken: async () => true,
      extendByToken: async () => true,
    };

    const cache = buildCache(lua, lockManager);
    const result = await cache.getOrLoad('fenced', async () => ({ version: 1 }));
    expect(result).toEqual({ version: 2 });
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('throws LockAcquisitionError after bounded lock retries when cache remains empty', async () => {
    const lua: ILuaScriptRunner = {
      preloadAll: async () => undefined,
      runRaw: vi.fn(async () => null),
    };
    const tryAcquire = vi.fn(async () => null);
    const lockManager: ILockManager = {
      tryAcquire,
      acquire: vi.fn(async () => createMockLock('x').lock),
      releaseByToken: async () => true,
      extendByToken: async () => true,
    };

    const cache = buildCache(lua, lockManager);
    await expect(cache.getOrLoad('missing', async () => 'val')).rejects.toThrow(
      LockAcquisitionError,
    );
    expect(tryAcquire).toHaveBeenCalledTimes(2);
  });
});
