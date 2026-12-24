import { afterEach, describe, expect, it } from 'vitest';
import type { CacheRuntime } from '../../src/container.js';
import { sleep } from '../../src/utils/retry.js';
import { cleanupAndShutdown, createTestRuntime, uniqueNamespace } from './helpers.js';

describe('Redis TTL management and metadata cleanup', () => {
  const runtimes: CacheRuntime[] = [];

  afterEach(async () => {
    await cleanupAndShutdown(runtimes.splice(0));
  });

  it('expires keys lazily on get() and exists() and cleans up Hash/LRU/TTL metadata', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('ttl_lazy'),
      maxEntries: 20,
      defaultTtlMs: 5000,
    });
    runtimes.push(runtime);

    await runtime.cache.set('ephemeral', 'bye', { ttlMs: 120 });
    await runtime.cache.set('persistent', 'stay', { ttlMs: 0 });

    expect(await runtime.cache.get<string>('ephemeral')).toBe('bye');
    expect(await runtime.redis.zScore(runtime.keys.ttlKey, 'persistent')).toBeNull();

    await sleep(170);

    expect(await runtime.cache.exists('ephemeral')).toBe(false);
    expect(await runtime.cache.get<string>('ephemeral')).toBeNull();
    expect(await runtime.cache.get<string>('persistent')).toBe('stay');

    expect(await runtime.redis.hGet(runtime.keys.valuesKey, 'ephemeral')).toBeNull();
    expect(await runtime.redis.zScore(runtime.keys.lruKey, 'ephemeral')).toBeNull();
    expect(await runtime.redis.zScore(runtime.keys.ttlKey, 'ephemeral')).toBeNull();

    const stats = await runtime.cache.getStats();
    expect(stats.shared.expired).toBeGreaterThanOrEqual(1);
  });

  it('clears previous TTL when a key is overwritten with ttlMs: 0', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('ttl_override'),
      maxEntries: 20,
      defaultTtlMs: 100,
    });
    runtimes.push(runtime);

    await runtime.cache.set('k', 'short');
    expect(await runtime.redis.zScore(runtime.keys.ttlKey, 'k')).not.toBeNull();

    await runtime.cache.set('k', 'forever', { ttlMs: 0 });
    expect(await runtime.redis.zScore(runtime.keys.ttlKey, 'k')).toBeNull();

    await sleep(160);
    expect(await runtime.cache.get<string>('k')).toBe('forever');
  });

  it('performs bounded active cleanup of expired entries without orphaned metadata', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('ttl_active'),
      maxEntries: 50,
      defaultTtlMs: 100,
      maxCleanupBatch: 5,
    });
    runtimes.push(runtime);

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) => runtime.cache.set(`exp:${idx}`, idx, { ttlMs: 100 })),
    );
    await runtime.cache.set('alive', 'ok', { ttlMs: 10_000 });

    await sleep(160);

    const pass1 = await runtime.cache.cleanupExpired(5);
    expect(pass1.expiredRemoved).toBe(5);

    const pass2 = await runtime.cache.cleanupExpired(10);
    expect(pass2.expiredRemoved).toBe(7);
    expect(pass2.remainingSize).toBe(1);

    expect(await runtime.redis.hLen(runtime.keys.valuesKey)).toBe(1);
    expect(await runtime.redis.zCard(runtime.keys.lruKey)).toBe(1);
    expect(await runtime.redis.zCard(runtime.keys.ttlKey)).toBe(1);
  });
});
