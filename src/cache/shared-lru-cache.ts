import type { CacheConfig, LockConfig } from '../config/env.js';
import {
  LoaderExecutionError,
  LoaderTimeoutError,
  LockAcquisitionError,
  ValidationError,
  extractErrorMessage,
} from '../errors/cache-errors.js';
import type {
  CacheGetOrLoadOptions,
  CacheLoader,
  CacheSetOptions,
  CacheSetResult,
  CacheStats,
  CleanupResult,
  ICache,
  ILockManager,
  IMetricsCollector,
  ISerializer,
  ISingleFlight,
  LockHandle,
} from '../interfaces/cache.js';
import type { ILuaScriptRunner, IRedisClient } from '../interfaces/redis.js';
import { expectLuaArray, expectLuaInteger, expectLuaString } from '../redis/lua-scripts.js';
import type { RedisKeyBuilder } from '../utils/keys.js';
import type { AppLogger } from '../utils/logger.js';
import { computeJitteredBackoffMs, runWithTimeout, sleep } from '../utils/retry.js';
import { assertPositiveInteger, assertValidCacheKey, normalizeTtlMs } from '../utils/validation.js';

export interface SharedLRUCacheDeps {
  readonly redis: IRedisClient;
  readonly lua: ILuaScriptRunner;
  readonly keys: RedisKeyBuilder;
  readonly serializer: ISerializer;
  readonly lockManager: ILockManager;
  readonly singleFlight: ISingleFlight;
  readonly metrics: IMetricsCollector;
  readonly cacheConfig: CacheConfig;
  readonly lockConfig: LockConfig;
  readonly instanceId: string;
  readonly logger: AppLogger;
}

/**
 * Shared Distributed LRU Cache backed exclusively by Redis.
 *
 * Architecture guarantees:
 * - NO L1 in-memory cache: every get/set/delete/exists goes directly to Redis.
 * - Atomic Lua scripts keep `{ns}:values` (Hash), `{ns}:lru` (Sorted Set),
 *   `{ns}:ttl` (Sorted Set), and `{ns}:stats` (Hash) strictly consistent.
 * - Hot-key protection combines process-local SingleFlight with Redis distributed
 *   locking, unique owner tokens, atomic release, lock renewal, cache double-check,
 *   and monotonic fencing tokens against stale lock owners.
 */
export class SharedLRUCache implements ICache {
  private readonly redis: IRedisClient;
  private readonly lua: ILuaScriptRunner;
  private readonly keys: RedisKeyBuilder;
  private readonly serializer: ISerializer;
  private readonly lockManager: ILockManager;
  private readonly singleFlight: ISingleFlight;
  private readonly metrics: IMetricsCollector;
  private readonly cacheConfig: CacheConfig;
  private readonly lockConfig: LockConfig;
  private readonly instanceId: string;
  private readonly logger: AppLogger;

  private cleanupTimer: NodeJS.Timeout | null = null;
  private cleanupRunning = false;

  public constructor(deps: SharedLRUCacheDeps) {
    this.redis = deps.redis;
    this.lua = deps.lua;
    this.keys = deps.keys;
    this.serializer = deps.serializer;
    this.lockManager = deps.lockManager;
    this.singleFlight = deps.singleFlight;
    this.metrics = deps.metrics;
    this.cacheConfig = deps.cacheConfig;
    this.lockConfig = deps.lockConfig;
    this.instanceId = deps.instanceId;
    this.logger = deps.logger.child({ component: 'shared-lru-cache' });
  }

  public async get<T>(key: string): Promise<T | null> {
    assertValidCacheKey(key);
    const start = performance.now();
    try {
      const raw = await this.lua.runRaw(
        'get',
        [
          this.keys.valuesKey,
          this.keys.lruKey,
          this.keys.ttlKey,
          this.keys.metaKey,
          this.keys.statsKey,
        ],
        [key, String(this.cacheConfig.maxCleanupBatch)],
      );

      if (raw === null || raw === undefined) {
        return null;
      }

      const tuple = expectLuaArray(raw, 'get', 4);
      const serialized = expectLuaString(tuple[0], 'get', 'rawValue');
      const envelope = this.serializer.deserialize<T>(serialized);
      return envelope.v;
    } finally {
      this.metrics.recordLatency(performance.now() - start);
    }
  }

  public async set<T>(key: string, value: T, options?: CacheSetOptions): Promise<CacheSetResult> {
    assertValidCacheKey(key);
    const ttlMs = normalizeTtlMs(options?.ttlMs, this.cacheConfig.defaultTtlMs);
    const fencingToken = options?.fencingToken ?? 0;
    if (!Number.isInteger(fencingToken) || fencingToken < 0) {
      throw new ValidationError('fencingToken must be a non-negative integer', {
        key,
        fencingToken,
      });
    }

    const serialized = this.serializer.serialize(value, fencingToken);
    const start = performance.now();

    try {
      const raw = await this.lua.runRaw(
        'set',
        [
          this.keys.valuesKey,
          this.keys.lruKey,
          this.keys.ttlKey,
          this.keys.metaKey,
          this.keys.statsKey,
          this.keys.fencingKey,
        ],
        [
          key,
          serialized,
          String(ttlMs),
          String(this.cacheConfig.maxEntries),
          String(this.cacheConfig.maxCleanupBatch),
          String(fencingToken),
        ],
      );

      const tuple = expectLuaArray(raw, 'set', 6);
      const statusRaw = expectLuaString(tuple[0], 'set', 'status');
      const status = statusRaw === 'STALE_FENCING_TOKEN' ? 'STALE_FENCING_TOKEN' : 'OK';

      return {
        status,
        evictedCount: expectLuaInteger(tuple[1], 'set', 'evictedCount'),
        size: expectLuaInteger(tuple[2], 'set', 'size'),
        expiresAtMs: expectLuaInteger(tuple[3], 'set', 'expiresAtMs'),
        sequence: expectLuaInteger(tuple[4], 'set', 'seq'),
        currentFencingToken: expectLuaInteger(tuple[5], 'set', 'currentFencingToken'),
      };
    } finally {
      this.metrics.recordLatency(performance.now() - start);
    }
  }

  public async delete(key: string): Promise<boolean> {
    assertValidCacheKey(key);
    const start = performance.now();
    try {
      const raw = await this.lua.runRaw(
        'delete',
        [this.keys.valuesKey, this.keys.lruKey, this.keys.ttlKey, this.keys.statsKey],
        [key],
      );
      return expectLuaInteger(raw, 'delete', 'deleted') === 1;
    } finally {
      this.metrics.recordLatency(performance.now() - start);
    }
  }

  public async exists(key: string): Promise<boolean> {
    assertValidCacheKey(key);
    const start = performance.now();
    try {
      const raw = await this.lua.runRaw(
        'exists',
        [this.keys.valuesKey, this.keys.lruKey, this.keys.ttlKey, this.keys.statsKey],
        [key],
      );
      return expectLuaInteger(raw, 'exists', 'exists') === 1;
    } finally {
      this.metrics.recordLatency(performance.now() - start);
    }
  }

  /**
   * Cache-aside loader with multi-layer hot-key stampede protection:
   * 1. Fast-path Redis GET.
   * 2. Process-local SingleFlight deduplication within this Node.js instance.
   * 3. Bounded retry loop trying to acquire a Redis distributed lock (re-checking cache
   *    between attempts so followers immediately pick up values populated by the lock holder).
   * 4. Double-check Redis cache after acquiring the lock.
   * 5. Optional automatic lock renewal while the loader runs.
   * 6. Loader execution with bounded timeout.
   * 7. Fenced SET using the lock's monotonic fencing token so stale owners cannot overwrite newer data.
   * 8. Atomic owner-verified lock release in `finally`.
   */
  public async getOrLoad<T>(
    key: string,
    loader: CacheLoader<T>,
    options?: CacheGetOrLoadOptions,
  ): Promise<T> {
    assertValidCacheKey(key);

    // Fast path: check shared Redis cache before entering SingleFlight/locking.
    const initial = await this.get<T>(key);
    if (initial !== null) {
      return initial;
    }

    return this.singleFlight.do<T>(key, async () => {
      // Re-check inside SingleFlight in case a preceding flight just populated Redis.
      const beforeLock = await this.get<T>(key);
      if (beforeLock !== null) {
        return beforeLock;
      }

      const lockTtlMs = options?.lockTtlMs ?? this.lockConfig.ttlMs;
      const maxRetries = options?.lockMaxRetries ?? this.lockConfig.maxRetries;
      const loaderTimeoutMs = options?.loaderTimeoutMs ?? this.cacheConfig.loaderTimeoutMs;
      const autoExtend = options?.autoExtendLock ?? this.lockConfig.autoExtend;

      assertPositiveInteger(lockTtlMs, 'lockTtlMs');
      assertPositiveInteger(loaderTimeoutMs, 'loaderTimeoutMs');

      // Acquire distributed lock with bounded retries, jitter, and cache re-checks.
      let lock: LockHandle | null = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        lock = await this.lockManager.tryAcquire(key, lockTtlMs);
        if (lock !== null) {
          break;
        }

        if (attempt < maxRetries) {
          const delayMs = computeJitteredBackoffMs(
            attempt,
            this.lockConfig.retryBaseDelayMs,
            this.lockConfig.retryMaxDelayMs,
          );
          await sleep(delayMs);

          const populatedByPeer = await this.get<T>(key);
          if (populatedByPeer !== null) {
            return populatedByPeer;
          }
        }
      }

      if (lock === null) {
        // One final recheck before surfacing LockAcquisitionError.
        const finalCheck = await this.get<T>(key);
        if (finalCheck !== null) {
          return finalCheck;
        }
        this.metrics.incrementLockFailure();
        throw new LockAcquisitionError(
          `Could not acquire lock for hot key "${key}" after ${maxRetries + 1} attempts`,
          { key, maxRetries, lockTtlMs },
        );
      }

      const stopExtender = autoExtend ? this.startLockExtender(lock) : undefined;
      try {
        // Double-check Redis cache after lock acquisition (another node may have finished just before us).
        const afterLock = await this.get<T>(key);
        if (afterLock !== null) {
          return afterLock;
        }

        this.metrics.incrementLoaderExecution();
        let loadedValue: T;
        try {
          loadedValue = await runWithTimeout(
            () => loader(),
            loaderTimeoutMs,
            () =>
              new LoaderTimeoutError(
                `Cache loader for key "${key}" timed out after ${loaderTimeoutMs}ms`,
                { key, loaderTimeoutMs },
              ),
          );
        } catch (err: unknown) {
          this.metrics.incrementLoaderError();
          if (err instanceof LoaderTimeoutError) {
            throw err;
          }
          throw new LoaderExecutionError(
            `Cache loader failed for key "${key}": ${extractErrorMessage(err)}`,
            { key },
            err,
          );
        }

        // Write with fencing token so a stalled/expired lock owner cannot clobber a newer value.
        const setResult = await this.set<T>(key, loadedValue, {
          ttlMs: options?.ttlMs,
          fencingToken: lock.fencingToken,
        });

        if (setResult.status === 'STALE_FENCING_TOKEN') {
          this.logger.warn(
            {
              key,
              staleToken: lock.fencingToken,
              currentToken: setResult.currentFencingToken,
            },
            'Stale lock owner write rejected by Redis fencing check',
          );
          const fresh = await this.get<T>(key);
          if (fresh !== null) {
            return fresh;
          }
        }

        return loadedValue;
      } finally {
        stopExtender?.();
        await lock.release();
      }
    });
  }

  public async clear(): Promise<number> {
    const start = performance.now();
    try {
      const raw = await this.lua.runRaw(
        'clear',
        [
          this.keys.valuesKey,
          this.keys.lruKey,
          this.keys.ttlKey,
          this.keys.metaKey,
          this.keys.statsKey,
        ],
        [],
      );
      return expectLuaInteger(raw, 'clear', 'removed');
    } finally {
      this.metrics.recordLatency(performance.now() - start);
    }
  }

  public async cleanupExpired(batchSize?: number): Promise<CleanupResult> {
    const effectiveBatch = batchSize ?? this.cacheConfig.maxCleanupBatch;
    assertPositiveInteger(effectiveBatch, 'cleanup batchSize');

    const raw = await this.lua.runRaw(
      'cleanup_expired',
      [this.keys.valuesKey, this.keys.lruKey, this.keys.ttlKey, this.keys.statsKey],
      [String(effectiveBatch)],
    );
    const tuple = expectLuaArray(raw, 'cleanup_expired', 2);
    return {
      expiredRemoved: expectLuaInteger(tuple[0], 'cleanup_expired', 'expiredRemoved'),
      remainingSize: expectLuaInteger(tuple[1], 'cleanup_expired', 'remainingSize'),
    };
  }

  public async getStats(): Promise<CacheStats> {
    const [rawStats, redisMemory] = await Promise.all([
      this.lua.runRaw(
        'stats',
        [this.keys.valuesKey, this.keys.lruKey, this.keys.ttlKey, this.keys.statsKey],
        [],
      ),
      this.redis.getMemoryInfo(),
    ]);

    const tuple = expectLuaArray(rawStats, 'stats', 10);
    const size = expectLuaInteger(tuple[0], 'stats', 'lruSize');
    const valuesCount = expectLuaInteger(tuple[1], 'stats', 'valuesCount');
    const ttlTrackedCount = expectLuaInteger(tuple[2], 'stats', 'ttlTrackedCount');
    const hits = expectLuaInteger(tuple[3], 'stats', 'hits');
    const misses = expectLuaInteger(tuple[4], 'stats', 'misses');
    const sets = expectLuaInteger(tuple[5], 'stats', 'sets');
    const deletes = expectLuaInteger(tuple[6], 'stats', 'deletes');
    const evictions = expectLuaInteger(tuple[7], 'stats', 'evictions');
    const expired = expectLuaInteger(tuple[8], 'stats', 'expired');
    const fencingRejections = expectLuaInteger(tuple[9], 'stats', 'fencingRejections');

    const totalReads = hits + misses;
    const hitRate = totalReads > 0 ? Number((hits / totalReads).toFixed(4)) : 0;

    return {
      shared: {
        namespace: this.keys.namespace,
        size,
        valuesCount,
        ttlTrackedCount,
        maxEntries: this.cacheConfig.maxEntries,
        hits,
        misses,
        hitRate,
        sets,
        deletes,
        evictions,
        expired,
        fencingRejections,
      },
      local: this.metrics.snapshotLocal(this.instanceId, this.singleFlight.getInFlightCount()),
      redisMemory,
      collectedAt: new Date().toISOString(),
    };
  }

  public startCleanupScheduler(): void {
    const intervalMs = this.cacheConfig.cleanupIntervalMs;
    if (intervalMs <= 0 || this.cleanupTimer !== null) {
      return;
    }

    this.cleanupTimer = setInterval(() => {
      if (this.cleanupRunning || !this.redis.isReady()) {
        return;
      }
      this.cleanupRunning = true;
      void this.cleanupExpired()
        .then((result) => {
          if (result.expiredRemoved > 0) {
            this.logger.debug(result, 'Active TTL cleanup removed expired cache entries');
          }
        })
        .catch((err: unknown) => {
          this.logger.warn(
            { err: extractErrorMessage(err) },
            'Background TTL cleanup failed (will retry on next interval)',
          );
        })
        .finally(() => {
          this.cleanupRunning = false;
        });
    }, intervalMs);

    this.cleanupTimer.unref();
  }

  public stopCleanupScheduler(): void {
    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private startLockExtender(lock: LockHandle): () => void {
    const intervalMs = Math.max(50, Math.floor(lock.ttlMs * this.lockConfig.extendIntervalRatio));
    let stopped = false;
    let extending = false;

    const timer = setInterval(() => {
      if (stopped || extending || lock.isLost() || !this.redis.isReady()) {
        return;
      }
      extending = true;
      void lock
        .extend(lock.ttlMs)
        .then((ok) => {
          if (!ok) {
            stopped = true;
            clearInterval(timer);
          }
        })
        .catch((err: unknown) => {
          this.logger.warn(
            { key: lock.key, err: extractErrorMessage(err) },
            'Lock auto-extension failed',
          );
          stopped = true;
          clearInterval(timer);
        })
        .finally(() => {
          extending = false;
        });
    }, intervalMs);

    timer.unref();

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }
}
