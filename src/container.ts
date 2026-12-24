import type { AppConfig } from './config/env.js';
import { SharedLRUCache } from './cache/shared-lru-cache.js';
import { SingleFlight } from './cache/single-flight.js';
import type {
  ICache,
  ILockManager,
  IMetricsCollector,
  ISerializer,
  ISingleFlight,
} from './interfaces/cache.js';
import type { ILuaScriptRunner, IRedisClient } from './interfaces/redis.js';
import { RedisDistributedLock } from './lock/distributed-lock.js';
import { MetricsCollector } from './metrics/metrics.js';
import { RedisClientService } from './redis/client.js';
import { LuaScriptRunner } from './redis/lua-scripts.js';
import { RedisKeyBuilder } from './utils/keys.js';
import type { AppLogger } from './utils/logger.js';
import { JsonSerializer } from './utils/serializer.js';

export interface CacheRuntime {
  readonly redis: IRedisClient;
  readonly lua: ILuaScriptRunner;
  readonly keys: RedisKeyBuilder;
  readonly serializer: ISerializer;
  readonly lockManager: ILockManager;
  readonly singleFlight: ISingleFlight;
  readonly metrics: IMetricsCollector;
  readonly cache: ICache;
  connect(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Dependency-injection factory wiring all components for a cache instance.
 * Multiple instances can be created inside the same process (e.g. for multi-instance
 * integration and concurrency tests) with fully isolated Redis connections and SingleFlight maps.
 */
export function createCacheRuntime(
  config: AppConfig,
  logger: AppLogger,
  overrides?: {
    readonly namespace?: string;
    readonly instanceId?: string;
    readonly maxEntries?: number;
    readonly defaultTtlMs?: number;
    readonly cleanupIntervalMs?: number;
    readonly maxCleanupBatch?: number;
    readonly lockTtlMs?: number;
    readonly lockMaxRetries?: number;
    readonly lockRetryBaseDelayMs?: number;
    readonly lockRetryMaxDelayMs?: number;
    readonly lockAutoExtend?: boolean;
    readonly loaderTimeoutMs?: number;
  },
): CacheRuntime {
  const instanceId = overrides?.instanceId ?? config.server.instanceId;
  const cacheConfig = {
    ...config.cache,
    ...(overrides?.namespace !== undefined ? { namespace: overrides.namespace } : {}),
    ...(overrides?.maxEntries !== undefined ? { maxEntries: overrides.maxEntries } : {}),
    ...(overrides?.defaultTtlMs !== undefined ? { defaultTtlMs: overrides.defaultTtlMs } : {}),
    ...(overrides?.cleanupIntervalMs !== undefined
      ? { cleanupIntervalMs: overrides.cleanupIntervalMs }
      : {}),
    ...(overrides?.maxCleanupBatch !== undefined
      ? { maxCleanupBatch: overrides.maxCleanupBatch }
      : {}),
    ...(overrides?.loaderTimeoutMs !== undefined
      ? { loaderTimeoutMs: overrides.loaderTimeoutMs }
      : {}),
  };
  const lockConfig = {
    ...config.lock,
    ...(overrides?.lockTtlMs !== undefined ? { ttlMs: overrides.lockTtlMs } : {}),
    ...(overrides?.lockMaxRetries !== undefined ? { maxRetries: overrides.lockMaxRetries } : {}),
    ...(overrides?.lockRetryBaseDelayMs !== undefined
      ? { retryBaseDelayMs: overrides.lockRetryBaseDelayMs }
      : {}),
    ...(overrides?.lockRetryMaxDelayMs !== undefined
      ? { retryMaxDelayMs: overrides.lockRetryMaxDelayMs }
      : {}),
    ...(overrides?.lockAutoExtend !== undefined ? { autoExtend: overrides.lockAutoExtend } : {}),
  };

  const keys = new RedisKeyBuilder(cacheConfig.namespace);
  const redis = new RedisClientService(config.redis, logger);
  const lua = new LuaScriptRunner(redis, logger);
  const serializer = new JsonSerializer();
  const metrics = new MetricsCollector();
  const singleFlight = new SingleFlight(metrics);
  const lockManager = new RedisDistributedLock(lua, keys, lockConfig, instanceId, logger, metrics);

  const cache = new SharedLRUCache({
    redis,
    lua,
    keys,
    serializer,
    lockManager,
    singleFlight,
    metrics,
    cacheConfig,
    lockConfig,
    instanceId,
    logger,
  });

  return {
    redis,
    lua,
    keys,
    serializer,
    lockManager,
    singleFlight,
    metrics,
    cache,
    async connect(): Promise<void> {
      await redis.connect();
      await lua.preloadAll();
      cache.startCleanupScheduler();
    },
    async shutdown(): Promise<void> {
      cache.stopCleanupScheduler();
      await redis.shutdown();
    },
  };
}
