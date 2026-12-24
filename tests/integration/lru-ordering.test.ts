import { afterEach, describe, expect, it } from 'vitest';
import type { CacheRuntime } from '../../src/container.js';
import { cleanupAndShutdown, createTestRuntime, uniqueNamespace } from './helpers.js';

describe('Redis-backed LRU eviction ordering', () => {
  const runtimes: CacheRuntime[] = [];

  afterEach(async () => {
    await cleanupAndShutdown(runtimes.splice(0));
  });

  it('evicts least-recently-used entries atomically and promotes on GET', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('lru'),
      maxEntries: 3,
      defaultTtlMs: 0,
    });
    runtimes.push(runtime);

    await runtime.cache.set('a', 1);
    await runtime.cache.set('b', 2);
    await runtime.cache.set('c', 3);

    // Promote 'a' so LRU order becomes: b (oldest), c, a (newest)
    expect(await runtime.cache.get<number>('a')).toBe(1);

    // Inserting 'd' must evict 'b' atomically across values + lru + ttl
    const setD = await runtime.cache.set('d', 4);
    expect(setD.evictedCount).toBe(1);
    expect(setD.size).toBe(3);

    expect(await runtime.cache.get<number>('b')).toBeNull();
    expect(await runtime.cache.get<number>('c')).toBe(3);
    expect(await runtime.cache.get<number>('a')).toBe(1);
    expect(await runtime.cache.get<number>('d')).toBe(4);

    // Updating 'c' moves it to MRU so next eviction drops 'a'
    await runtime.cache.set('c', 30);
    await runtime.cache.set('e', 5);
    expect(await runtime.cache.get<number>('a')).toBeNull();
    expect(await runtime.cache.get<number>('c')).toBe(30);

    const stats = await runtime.cache.getStats();
    expect(stats.shared.evictions).toBe(2);
    expect(await runtime.redis.hLen(runtime.keys.valuesKey)).toBe(3);
    expect(await runtime.redis.zCard(runtime.keys.lruKey)).toBe(3);
  });

  it('does not alter LRU recency on exists()', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('lru_exists'),
      maxEntries: 2,
      defaultTtlMs: 0,
    });
    runtimes.push(runtime);

    await runtime.cache.set('oldest', 'v1');
    await runtime.cache.set('newest', 'v2');

    // Checking exists on 'oldest' must NOT promote it
    expect(await runtime.cache.exists('oldest')).toBe(true);
    await runtime.cache.set('third', 'v3');

    expect(await runtime.cache.get<string>('oldest')).toBeNull();
    expect(await runtime.cache.get<string>('newest')).toBe('v2');
    expect(await runtime.cache.get<string>('third')).toBe('v3');
  });

  it('strictly bounds maxEntries under concurrent writes across multiple instances', async () => {
    const ns = uniqueNamespace('lru_conc');
    const r1 = await createTestRuntime({ namespace: ns, instanceId: 'n1', maxEntries: 15 });
    const r2 = await createTestRuntime({ namespace: ns, instanceId: 'n2', maxEntries: 15 });
    const r3 = await createTestRuntime({ namespace: ns, instanceId: 'n3', maxEntries: 15 });
    runtimes.push(r1, r2, r3);

    const instances = [r1, r2, r3];
    await Promise.all(
      Array.from({ length: 60 }, (_, idx) => {
        const inst = instances[idx % instances.length]!;
        return inst.cache.set(`key:${idx}`, { idx });
      }),
    );

    const stats = await r1.cache.getStats();
    expect(stats.shared.size).toBe(15);
    expect(stats.shared.valuesCount).toBe(15);
    expect(stats.shared.evictions).toBe(45);
  });
});
