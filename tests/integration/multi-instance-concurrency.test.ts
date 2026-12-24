import { afterEach, describe, expect, it } from 'vitest';
import type { CacheRuntime } from '../../src/container.js';
import { sleep } from '../../src/utils/retry.js';
import { cleanupAndShutdown, createTestRuntime, uniqueNamespace } from './helpers.js';

describe('Multi-instance concurrency & hot-key stampede protection', () => {
  const runtimes: CacheRuntime[] = [];

  afterEach(async () => {
    await cleanupAndShutdown(runtimes.splice(0));
  });

  it('shares values and updates immediately across instances with zero L1 cache staleness', async () => {
    const ns = uniqueNamespace('multi_share');
    const n1 = await createTestRuntime({ namespace: ns, instanceId: 'n1', maxEntries: 100 });
    const n2 = await createTestRuntime({ namespace: ns, instanceId: 'n2', maxEntries: 100 });
    const n3 = await createTestRuntime({ namespace: ns, instanceId: 'n3', maxEntries: 100 });
    runtimes.push(n1, n2, n3);

    await n1.cache.set('cfg', { version: 1 });
    expect(await n2.cache.get<{ version: number }>('cfg')).toEqual({ version: 1 });
    expect(await n3.cache.get<{ version: number }>('cfg')).toEqual({ version: 1 });

    // Mutate on n2 -> n1 and n3 observe new value immediately (no stale L1).
    await n2.cache.set('cfg', { version: 2 });
    expect(await n1.cache.get<{ version: number }>('cfg')).toEqual({ version: 2 });
    expect(await n3.cache.get<{ version: number }>('cfg')).toEqual({ version: 2 });

    // Delete on n3 -> n1 and n2 observe miss immediately.
    await n3.cache.delete('cfg');
    expect(await n1.cache.get('cfg')).toBeNull();
    expect(await n2.cache.get('cfg')).toBeNull();
  });

  it('shares LRU ordering across multiple instances', async () => {
    const ns = uniqueNamespace('multi_lru');
    const n1 = await createTestRuntime({ namespace: ns, instanceId: 'n1', maxEntries: 2 });
    const n2 = await createTestRuntime({ namespace: ns, instanceId: 'n2', maxEntries: 2 });
    runtimes.push(n1, n2);

    await n1.cache.set('k1', 'one');
    await n2.cache.set('k2', 'two');
    // Touch k1 from n1 so k2 becomes globally LRU across instances.
    expect(await n1.cache.get<string>('k1')).toBe('one');
    // Insert k3 from n2 -> must evict k2!
    await n2.cache.set('k3', 'three');

    expect(await n1.cache.get('k2')).toBeNull();
    expect(await n2.cache.get<string>('k1')).toBe('one');
    expect(await n2.cache.get<string>('k3')).toBe('three');
  });

  it('prevents hot-key stampede within one instance using SingleFlight', async () => {
    const ns = uniqueNamespace('stampede_local');
    const node = await createTestRuntime({ namespace: ns, instanceId: 'single' });
    runtimes.push(node);

    let loaderCalls = 0;
    const loader = async (): Promise<{ payload: string }> => {
      loaderCalls += 1;
      await sleep(80);
      return { payload: 'expensive-result' };
    };

    const results = await Promise.all(
      Array.from({ length: 100 }, () => node.cache.getOrLoad('hot:local', loader)),
    );

    expect(loaderCalls).toBe(1);
    expect(results).toHaveLength(100);
    for (const item of results) {
      expect(item).toEqual({ payload: 'expensive-result' });
    }
    expect(node.singleFlight.getCoalescedCount()).toBe(99);
    expect(node.singleFlight.getInFlightCount()).toBe(0);
  });

  it('prevents hot-key stampede across 5 concurrent instances (100 total requests -> 1 loader call)', async () => {
    const ns = uniqueNamespace('stampede_cluster');
    const nodes = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        createTestRuntime({
          namespace: ns,
          instanceId: `node-${idx + 1}`,
          lockTtlMs: 3000,
          lockMaxRetries: 20,
          lockRetryBaseDelayMs: 15,
          lockRetryMaxDelayMs: 80,
        }),
      ),
    );
    runtimes.push(...nodes);

    let clusterLoaderCalls = 0;
    const sharedLoader = async (): Promise<{ computedBy: string }> => {
      clusterLoaderCalls += 1;
      await sleep(100);
      return { computedBy: 'cluster-winner' };
    };

    const requests = nodes.flatMap((node) =>
      Array.from({ length: 20 }, () => node.cache.getOrLoad('hot:cluster', sharedLoader)),
    );

    const results = await Promise.all(requests);
    expect(results).toHaveLength(100);
    expect(clusterLoaderCalls).toBe(1);
    for (const item of results) {
      expect(item).toEqual({ computedBy: 'cluster-winner' });
    }
  });
});
