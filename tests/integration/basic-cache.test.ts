import { afterEach, describe, expect, it } from 'vitest';
import type { CacheRuntime } from '../../src/container.js';
import { cleanupAndShutdown, createTestRuntime, uniqueNamespace } from './helpers.js';

interface UserProfile {
  readonly id: number;
  readonly name: string;
  readonly roles: string[];
}

describe('Redis integration: basic cache operations & storage layout', () => {
  const runtimes: CacheRuntime[] = [];

  afterEach(async () => {
    await cleanupAndShutdown(runtimes.splice(0));
  });

  it('supports generic get/set/exists/delete/clear and stores data exclusively in Redis structures', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('basic'),
      maxEntries: 50,
      defaultTtlMs: 60_000,
    });
    runtimes.push(runtime);

    expect(await runtime.cache.get<UserProfile>('user:1')).toBeNull();
    expect(await runtime.cache.exists('user:1')).toBe(false);

    const profile: UserProfile = { id: 1, name: 'Ada', roles: ['admin', 'eng'] };
    const setRes = await runtime.cache.set<UserProfile>('user:1', profile);
    expect(setRes.status).toBe('OK');
    expect(setRes.size).toBe(1);
    expect(setRes.evictedCount).toBe(0);

    // Verify Redis Hash (`values`) and Sorted Sets (`lru`, `ttl`) contain matching entries.
    expect(await runtime.redis.hLen(runtime.keys.valuesKey)).toBe(1);
    expect(await runtime.redis.zCard(runtime.keys.lruKey)).toBe(1);
    expect(await runtime.redis.zCard(runtime.keys.ttlKey)).toBe(1);
    expect(await runtime.redis.hGet(runtime.keys.valuesKey, 'user:1')).not.toBeNull();

    expect(await runtime.cache.exists('user:1')).toBe(true);
    expect(await runtime.cache.get<UserProfile>('user:1')).toEqual(profile);

    // Delete removes value + LRU + TTL metadata atomically.
    expect(await runtime.cache.delete('user:1')).toBe(true);
    expect(await runtime.cache.delete('user:1')).toBe(false);
    expect(await runtime.redis.hLen(runtime.keys.valuesKey)).toBe(0);
    expect(await runtime.redis.zCard(runtime.keys.lruKey)).toBe(0);
    expect(await runtime.redis.zCard(runtime.keys.ttlKey)).toBe(0);

    await runtime.cache.set('k1', 'v1');
    await runtime.cache.set('k2', 'v2');
    const cleared = await runtime.cache.clear();
    expect(cleared).toBe(2);
    expect(await runtime.cache.get<string>('k1')).toBeNull();

    const stats = await runtime.cache.getStats();
    expect(stats.shared.size).toBe(0);
    expect(stats.shared.valuesCount).toBe(0);
  });

  it('tracks hits, misses, sets, deletes, and Redis memory metrics accurately', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('stats'),
      maxEntries: 100,
    });
    runtimes.push(runtime);

    await runtime.cache.get('miss-1');
    await runtime.cache.set('a', { ok: true });
    await runtime.cache.get('a');
    await runtime.cache.get('a');
    await runtime.cache.delete('a');

    const stats = await runtime.cache.getStats();
    expect(stats.shared.hits).toBe(2);
    expect(stats.shared.misses).toBe(1);
    expect(stats.shared.sets).toBe(1);
    expect(stats.shared.deletes).toBe(1);
    expect(stats.shared.hitRate).toBeCloseTo(2 / 3, 3);
    expect(stats.redisMemory.usedMemoryBytes).toBeGreaterThan(0);
  });
});
