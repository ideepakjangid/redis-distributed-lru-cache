import { loadConfig } from '../src/config/env.js';
import { createCacheRuntime, type CacheRuntime } from '../src/container.js';
import { createSilentLogger } from '../src/utils/logger.js';
import { sleep } from '../src/utils/retry.js';

interface ScenarioResult {
  readonly name: string;
  readonly operations: number;
  readonly concurrency: number;
  readonly instances: number;
  readonly durationMs: number;
  readonly throughputOpsPerSec: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly avgMs: number;
  readonly maxMs: number;
  readonly errors: number;
  readonly notes: string;
}

function summarizeLatencies(samples: number[]): {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
} {
  if (samples.length === 0) {
    return { avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const pick = (pct: number): number =>
    round2(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * pct))] ?? 0);

  return {
    avgMs: round2(sum / sorted.length),
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    p99Ms: pick(0.99),
    maxMs: round2(sorted[sorted.length - 1] ?? 0),
  };
}

function round2(n: number): number {
  return Number(n.toFixed(2));
}

async function runPool(
  totalOps: number,
  concurrency: number,
  worker: (index: number) => Promise<void>,
): Promise<{ latencies: number[]; errors: number; durationMs: number }> {
  const latencies: number[] = [];
  let errors = 0;
  let nextIndex = 0;
  const startWall = performance.now();

  const runners = Array.from({ length: concurrency }, async () => {
    for (;;) {
      const current = nextIndex;
      nextIndex += 1;
      if (current >= totalOps) {
        return;
      }
      const opStart = performance.now();
      try {
        await worker(current);
        latencies.push(performance.now() - opStart);
      } catch {
        errors += 1;
      }
    }
  });

  await Promise.all(runners);
  return { latencies, errors, durationMs: performance.now() - startWall };
}

async function createCluster(
  namespace: string,
  instanceCount: number,
  maxEntries: number,
): Promise<CacheRuntime[]> {
  const config = loadConfig({
    NODE_ENV: 'production',
    REDIS_URL: process.env.LOAD_TEST_REDIS_URL ?? 'redis://127.0.0.1:6379',
    LOG_LEVEL: 'silent',
    CACHE_CLEANUP_INTERVAL_MS: '0',
    LOCK_TTL_MS: '5000',
    LOCK_MAX_RETRIES: '40',
    LOCK_RETRY_BASE_DELAY_MS: '10',
    LOCK_RETRY_MAX_DELAY_MS: '80',
  });

  const runtimes: CacheRuntime[] = [];
  for (let i = 0; i < instanceCount; i++) {
    const rt = createCacheRuntime(config, createSilentLogger(), {
      namespace,
      instanceId: `load-node-${i + 1}`,
      maxEntries,
      defaultTtlMs: 60_000,
    });
    await rt.connect();
    runtimes.push(rt);
  }
  return runtimes;
}

async function shutdownCluster(runtimes: CacheRuntime[]): Promise<void> {
  const first = runtimes[0];
  if (first?.redis.isReady()) {
    await first.cache.clear();
  }
  await Promise.all(runtimes.map((rt) => rt.shutdown()));
}

async function main(): Promise<void> {
  const namespace = `loadtest_${Date.now()}`;
  const instanceCount = Number.parseInt(process.env.LOAD_INSTANCES ?? '3', 10);
  const maxEntries = Number.parseInt(process.env.LOAD_MAX_ENTRIES ?? '2000', 10);
  const runtimes = await createCluster(namespace, instanceCount, maxEntries);
  const results: ScenarioResult[] = [];

  const primary = runtimes[0];
  if (primary === undefined) {
    throw new Error('At least one cache runtime instance is required');
  }

  try {
    // Warm up 500 keys so mixed workload hits realistic cache density.
    await Promise.all(
      Array.from({ length: 500 }, (_, i) =>
        primary.cache.set(`item:${i}`, { id: i, payload: 'x'.repeat(128) }),
      ),
    );

    // Scenario 1: Mixed 80% GET / 20% SET across 3 instances
    const mixedOps = 6000;
    const mixedConc = 48;
    const mixed = await runPool(mixedOps, mixedConc, async (idx) => {
      const node = runtimes[idx % runtimes.length] ?? primary;
      const key = `item:${idx % 600}`;
      if (idx % 5 === 0) {
        await node.cache.set(key, { id: idx, payload: 'y'.repeat(128) });
      } else {
        await node.cache.get(key);
      }
    });
    const mixedLat = summarizeLatencies(mixed.latencies);
    const mixedStats = await primary.cache.getStats();
    results.push({
      name: 'Mixed 80/20 GET/SET',
      operations: mixedOps,
      concurrency: mixedConc,
      instances: instanceCount,
      durationMs: round2(mixed.durationMs),
      throughputOpsPerSec: round2((mixedOps / mixed.durationMs) * 1000),
      ...mixedLat,
      errors: mixed.errors,
      notes: `Hit rate ${(mixedStats.shared.hitRate * 100).toFixed(1)}%, entries ${mixedStats.shared.size}/${maxEntries}`,
    });

    // Scenario 2: LRU eviction churn (unique keys exceeding maxEntries)
    const churnOps = 4000;
    const churnConc = 32;
    const beforeChurnStats = await primary.cache.getStats();
    const churn = await runPool(churnOps, churnConc, async (idx) => {
      const node = runtimes[idx % runtimes.length] ?? primary;
      await node.cache.set(`churn:${idx}`, { idx, payload: 'z'.repeat(128) }, { ttlMs: 30_000 });
    });
    const afterChurnStats = await primary.cache.getStats();
    const evictedDelta = afterChurnStats.shared.evictions - beforeChurnStats.shared.evictions;
    const churnLat = summarizeLatencies(churn.latencies);
    results.push({
      name: 'LRU Eviction Churn (100% SET)',
      operations: churnOps,
      concurrency: churnConc,
      instances: instanceCount,
      durationMs: round2(churn.durationMs),
      throughputOpsPerSec: round2((churnOps / churn.durationMs) * 1000),
      ...churnLat,
      errors: churn.errors,
      notes: `Evicted ${evictedDelta} entries, final size ${afterChurnStats.shared.size}/${maxEntries}`,
    });

    // Scenario 3: Multi-instance hot-key stampede (150 concurrent cold misses across all instances)
    const stampedeKey = 'hot:flash-sale-sku';
    const stampedeRequests = 150;
    let loaderExecutions = 0;
    const stampedeStart = performance.now();
    const stampedeLatencies: number[] = [];
    let stampedeErrors = 0;

    await Promise.all(
      Array.from({ length: stampedeRequests }, async (_, idx) => {
        const node = runtimes[idx % runtimes.length] ?? primary;
        const start = performance.now();
        try {
          await node.cache.getOrLoad(stampedeKey, async () => {
            loaderExecutions += 1;
            await sleep(75);
            return { sku: stampedeKey, stock: 42 };
          });
          stampedeLatencies.push(performance.now() - start);
        } catch {
          stampedeErrors += 1;
        }
      }),
    );
    const stampedeDuration = performance.now() - stampedeStart;
    const stampedeLat = summarizeLatencies(stampedeLatencies);
    const coalescedTotal = runtimes.reduce(
      (sum, rt) => sum + rt.singleFlight.getCoalescedCount(),
      0,
    );
    results.push({
      name: 'Hot-Key Stampede (cold miss, 75ms loader)',
      operations: stampedeRequests,
      concurrency: stampedeRequests,
      instances: instanceCount,
      durationMs: round2(stampedeDuration),
      throughputOpsPerSec: round2((stampedeRequests / stampedeDuration) * 1000),
      ...stampedeLat,
      errors: stampedeErrors,
      notes: `Loader executions: ${loaderExecutions}/${stampedeRequests}, SingleFlight coalesced: ${coalescedTotal}`,
    });

    const finalStats = await primary.cache.getStats();
    console.log(
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          nodeVersion: process.version,
          redisMemory: finalStats.redisMemory,
          sharedStats: finalStats.shared,
          scenarios: results,
        },
        null,
        2,
      ),
    );
  } finally {
    await shutdownCluster(runtimes);
  }
}

main().catch((err: unknown) => {
  console.error('Load test failed:', err);
  process.exit(1);
});
