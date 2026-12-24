import { describe, expect, it, vi } from 'vitest';
import { LockAcquisitionError } from '../../src/errors/cache-errors.js';
import type { ILuaScriptRunner } from '../../src/interfaces/redis.js';
import { RedisDistributedLock } from '../../src/lock/distributed-lock.js';
import { MetricsCollector } from '../../src/metrics/metrics.js';
import { RedisKeyBuilder } from '../../src/utils/keys.js';
import { createSilentLogger } from '../../src/utils/logger.js';

describe('RedisDistributedLock (unit tests)', () => {
  const keys = new RedisKeyBuilder('unit_lock');
  const lockConfig = {
    ttlMs: 1000,
    maxRetries: 2,
    retryBaseDelayMs: 5,
    retryMaxDelayMs: 20,
    autoExtend: false,
    extendIntervalRatio: 0.5,
  };

  it('acquires with a unique token and monotonic fencing token, then releases cleanly', async () => {
    const runRaw = vi.fn(async (name: string) => {
      if (name === 'lock_acquire') return [1, 42];
      if (name === 'lock_release') return 1;
      if (name === 'lock_extend') return 1;
      return null;
    });
    const lua: ILuaScriptRunner = { preloadAll: async () => undefined, runRaw };
    const metrics = new MetricsCollector();
    const lockManager = new RedisDistributedLock(
      lua,
      keys,
      lockConfig,
      'inst-a',
      createSilentLogger(),
      metrics,
    );

    const handle = await lockManager.acquire('hot-key');
    expect(handle.token.startsWith('inst-a:')).toBe(true);
    expect(handle.fencingToken).toBe(42);
    expect(handle.isLost()).toBe(false);

    const extended = await handle.extend(2000);
    expect(extended).toBe(true);
    expect(runRaw).toHaveBeenCalledWith(
      'lock_extend',
      [keys.lockKey('hot-key')],
      [handle.token, '2000'],
    );

    const released = await handle.release();
    expect(released).toBe(true);
    // Second release is idempotent and does not hit Redis again.
    expect(await handle.release()).toBe(false);
    expect(runRaw).toHaveBeenCalledTimes(3);
  });

  it('throws LockAcquisitionError after bounded retries when lock stays held', async () => {
    const runRaw = vi.fn(async () => [0, 0]);
    const lua: ILuaScriptRunner = { preloadAll: async () => undefined, runRaw };
    const metrics = new MetricsCollector();
    const lockManager = new RedisDistributedLock(
      lua,
      keys,
      lockConfig,
      'inst-b',
      createSilentLogger(),
      metrics,
    );

    await expect(lockManager.acquire('contended')).rejects.toThrow(LockAcquisitionError);
    // Attempt 0 + 2 retries = 3 bounded attempts.
    expect(runRaw).toHaveBeenCalledTimes(3);
    expect(metrics.snapshotLocal('inst-b', 0).lockFailures).toBe(1);
  });

  it('marks handle as lost when release or extend detects ownership change', async () => {
    const runRaw = vi.fn(async (name: string) => {
      if (name === 'lock_acquire') return [1, 1];
      return 0;
    });
    const lua: ILuaScriptRunner = { preloadAll: async () => undefined, runRaw };
    const lockManager = new RedisDistributedLock(
      lua,
      keys,
      lockConfig,
      'inst-c',
      createSilentLogger(),
    );

    const handle = await lockManager.acquire('expired-key');
    expect(await handle.extend(1000)).toBe(false);
    expect(handle.isLost()).toBe(true);
    expect(await handle.release()).toBe(false);
  });
});
