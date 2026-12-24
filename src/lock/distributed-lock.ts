import { randomUUID } from 'node:crypto';
import type { LockConfig } from '../config/env.js';
import { LockAcquisitionError, extractErrorMessage } from '../errors/cache-errors.js';
import type {
  ILockManager,
  IMetricsCollector,
  LockAcquireOptions,
  LockHandle,
} from '../interfaces/cache.js';
import type { ILuaScriptRunner } from '../interfaces/redis.js';
import { expectLuaArray, expectLuaInteger } from '../redis/lua-scripts.js';
import type { RedisKeyBuilder } from '../utils/keys.js';
import type { AppLogger } from '../utils/logger.js';
import { computeJitteredBackoffMs, sleep } from '../utils/retry.js';
import { assertPositiveInteger, assertValidCacheKey } from '../utils/validation.js';

/**
 * Redis-backed distributed lock manager providing:
 * - Cryptographically unique ownership tokens per acquisition (`instanceId:uuid`)
 * - Strictly monotonic per-key fencing tokens returned atomically on acquire
 * - Atomic token-checked release and TTL extension via Lua scripts
 * - Bounded exponential backoff with jitter on contention
 */
export class RedisDistributedLock implements ILockManager {
  private readonly lua: ILuaScriptRunner;
  private readonly keys: RedisKeyBuilder;
  private readonly config: LockConfig;
  private readonly instanceId: string;
  private readonly logger: AppLogger;
  private readonly metrics?: IMetricsCollector;

  public constructor(
    lua: ILuaScriptRunner,
    keys: RedisKeyBuilder,
    config: LockConfig,
    instanceId: string,
    logger: AppLogger,
    metrics?: IMetricsCollector,
  ) {
    this.lua = lua;
    this.keys = keys;
    this.config = config;
    this.instanceId = instanceId;
    this.logger = logger.child({ component: 'distributed-lock' });
    this.metrics = metrics;
  }

  public async tryAcquire(key: string, ttlMs?: number): Promise<LockHandle | null> {
    assertValidCacheKey(key);
    const effectiveTtlMs = ttlMs ?? this.config.ttlMs;
    assertPositiveInteger(effectiveTtlMs, 'lock ttlMs');

    const token = `${this.instanceId}:${randomUUID()}`;
    const lockKey = this.keys.lockKey(key);
    const startedAtMs = Date.now();

    const raw = await this.lua.runRaw(
      'lock_acquire',
      [lockKey, this.keys.fencingKey],
      [key, token, String(effectiveTtlMs)],
    );

    const tuple = expectLuaArray(raw, 'lock_acquire', 2);
    const acquired = expectLuaInteger(tuple[0], 'lock_acquire', 'acquired') === 1;
    const fencingToken = expectLuaInteger(tuple[1], 'lock_acquire', 'fencingToken');

    if (!acquired) {
      return null;
    }

    this.metrics?.incrementLockAcquisition();
    return this.createHandle(
      key,
      token,
      fencingToken,
      effectiveTtlMs,
      startedAtMs + effectiveTtlMs,
    );
  }

  public async acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle> {
    assertValidCacheKey(key);
    const ttlMs = options?.ttlMs ?? this.config.ttlMs;
    const maxRetries = options?.maxRetries ?? this.config.maxRetries;
    const baseDelayMs = options?.retryBaseDelayMs ?? this.config.retryBaseDelayMs;
    const maxDelayMs = options?.retryMaxDelayMs ?? this.config.retryMaxDelayMs;

    assertPositiveInteger(ttlMs, 'lock ttlMs');

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const handle = await this.tryAcquire(key, ttlMs);
      if (handle !== null) {
        return handle;
      }

      if (attempt < maxRetries) {
        const delayMs = computeJitteredBackoffMs(attempt, baseDelayMs, maxDelayMs);
        await sleep(delayMs);
      }
    }

    this.metrics?.incrementLockFailure();
    throw new LockAcquisitionError(
      `Failed to acquire distributed lock for key "${key}" after ${maxRetries + 1} attempts`,
      { key, maxRetries, ttlMs },
    );
  }

  public async releaseByToken(key: string, token: string): Promise<boolean> {
    assertValidCacheKey(key);
    const lockKey = this.keys.lockKey(key);
    const raw = await this.lua.runRaw('lock_release', [lockKey], [token]);
    const released = expectLuaInteger(raw, 'lock_release', 'released') === 1;
    if (!released) {
      this.metrics?.incrementLockReleaseFailure();
      this.logger.warn(
        { key },
        'Distributed lock release skipped because lock expired or ownership changed',
      );
    }
    return released;
  }

  public async extendByToken(key: string, token: string, ttlMs: number): Promise<boolean> {
    assertValidCacheKey(key);
    assertPositiveInteger(ttlMs, 'lock extend ttlMs');
    const lockKey = this.keys.lockKey(key);
    const raw = await this.lua.runRaw('lock_extend', [lockKey], [token, String(ttlMs)]);
    const extended = expectLuaInteger(raw, 'lock_extend', 'extended') === 1;
    if (extended) {
      this.metrics?.incrementLockExtension();
    } else {
      this.logger.warn(
        { key },
        'Distributed lock extension failed because lock expired or ownership changed',
      );
    }
    return extended;
  }

  private createHandle(
    key: string,
    token: string,
    fencingToken: number,
    initialTtlMs: number,
    initialExpiresAtMs: number,
  ): LockHandle {
    let released = false;
    let lost = false;
    let expiresAtMs = initialExpiresAtMs;
    const releaseByToken = (k: string, t: string): Promise<boolean> => this.releaseByToken(k, t);
    const extendByToken = (k: string, t: string, ttl: number): Promise<boolean> =>
      this.extendByToken(k, t, ttl);
    const warnReleaseError = (k: string, err: unknown): void => {
      this.logger.warn(
        { key: k, err: extractErrorMessage(err) },
        'Error releasing distributed lock; TTL will expire it safely',
      );
    };

    return {
      key,
      token,
      fencingToken,
      ttlMs: initialTtlMs,
      get expiresAtMs(): number {
        return expiresAtMs;
      },
      isLikelyExpired(): boolean {
        return Date.now() >= expiresAtMs;
      },
      isLost(): boolean {
        return lost;
      },
      async release(): Promise<boolean> {
        if (released) {
          return false;
        }
        released = true;
        try {
          const ok = await releaseByToken(key, token);
          if (!ok) {
            lost = true;
          }
          return ok;
        } catch (err: unknown) {
          lost = true;
          warnReleaseError(key, err);
          return false;
        }
      },
      async extend(newTtlMs: number = initialTtlMs): Promise<boolean> {
        if (released || lost) {
          return false;
        }
        const startedAtMs = Date.now();
        const ok = await extendByToken(key, token, newTtlMs);
        if (ok) {
          expiresAtMs = startedAtMs + newTtlMs;
        } else {
          lost = true;
        }
        return ok;
      },
    };
  }
}
