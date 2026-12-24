import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisConnectionError } from '../../src/errors/cache-errors.js';
import type { CacheStats, ICache } from '../../src/interfaces/cache.js';
import type { IRedisClient } from '../../src/interfaces/redis.js';
import { MetricsCollector } from '../../src/metrics/metrics.js';
import { createHttpApp } from '../../src/server/app.js';
import { createSilentLogger } from '../../src/utils/logger.js';

describe('Express HTTP API (unit tests)', () => {
  const store = new Map<string, unknown>();
  let server: Server;
  let baseUrl = '';
  let redisHealthy = true;

  const fakeStats: CacheStats = {
    shared: {
      namespace: 'http_test',
      size: 1,
      valuesCount: 1,
      ttlTrackedCount: 0,
      maxEntries: 100,
      hits: 5,
      misses: 2,
      hitRate: 0.7143,
      sets: 3,
      deletes: 0,
      evictions: 0,
      expired: 0,
      fencingRejections: 0,
    },
    local: {
      instanceId: 'http-node-1',
      singleFlightInFlight: 0,
      singleFlightCoalesced: 1,
      loaderExecutions: 1,
      loaderErrors: 0,
      lockAcquisitions: 1,
      lockFailures: 0,
      lockExtensions: 0,
      lockReleaseFailures: 0,
      operationLatencyMs: { count: 7, avgMs: 1.2, minMs: 0.5, maxMs: 2.5, p95Ms: 2.5, p99Ms: 2.5 },
    },
    redisMemory: {
      usedMemoryBytes: 1024,
      maxMemoryBytes: 4096,
      usedMemoryHuman: '1K',
      maxMemoryHuman: '4K',
      maxMemoryPolicy: 'noeviction',
      utilizationRatio: 0.25,
    },
    collectedAt: new Date().toISOString(),
  };

  beforeAll(async () => {
    const cache: ICache = {
      get: async <T>(key: string) => (store.has(key) ? (store.get(key) as T) : null),
      set: async <T>(key: string, value: T) => {
        store.set(key, value);
        return {
          status: 'OK',
          evictedCount: 0,
          size: store.size,
          expiresAtMs: 0,
          sequence: 1,
          currentFencingToken: 0,
        };
      },
      delete: async (key: string) => store.delete(key),
      exists: async (key: string) => store.has(key),
      getOrLoad: async <T>(key: string, loader: () => Promise<T>) => {
        if (store.has(key)) return store.get(key) as T;
        const val = await loader();
        store.set(key, val);
        return val;
      },
      clear: async () => {
        const size = store.size;
        store.clear();
        return size;
      },
      cleanupExpired: async () => ({ expiredRemoved: 0, remainingSize: store.size }),
      getStats: async () => fakeStats,
      startCleanupScheduler: () => undefined,
      stopCleanupScheduler: () => undefined,
    };

    const redis: IRedisClient = {
      connect: async () => undefined,
      shutdown: async () => undefined,
      ping: vi.fn(async () => {
        if (!redisHealthy) {
          throw new RedisConnectionError('Redis unreachable');
        }
        return 'PONG';
      }),
      getState: () => (redisHealthy ? 'ready' : 'closed'),
      isReady: () => redisHealthy,
      scriptLoad: async () => 'sha',
      evalSha: async () => null,
      eval: async () => null,
      getMemoryInfo: async () => fakeStats.redisMemory,
      hGet: async () => null,
      hGetAll: async () => ({}),
      hLen: async () => 0,
      zCard: async () => 0,
      zScore: async () => null,
      zRange: async () => [],
      get: async () => null,
      pTtl: async () => -2,
    };

    const app = createHttpApp({
      cache,
      redis,
      metrics: new MetricsCollector(),
      instanceId: 'http-node-1',
      logger: createSilentLogger(),
    });

    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr !== null && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  it('serves health, ready, stats, and Prometheus metrics endpoints', async () => {
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(200);

    const ready = await fetch(`${baseUrl}/ready`);
    expect(ready.status).toBe(200);

    const stats = await fetch(`${baseUrl}/api/v1/stats`);
    expect(stats.status).toBe(200);
    const statsJson = (await stats.json()) as CacheStats;
    expect(statsJson.shared.hits).toBe(5);

    const metrics = await fetch(`${baseUrl}/metrics`);
    expect(metrics.status).toBe(200);
    const metricsText = await metrics.text();
    expect(metricsText).toContain('lru_cache_hits_total{namespace="http_test"} 5');
  });

  it('maps Redis outage on /ready to 503 JSON error response', async () => {
    redisHealthy = false;
    const ready = await fetch(`${baseUrl}/ready`);
    expect(ready.status).toBe(503);
    const body = (await ready.json()) as { error: string; retryable: boolean };
    expect(body.error).toBe('REDIS_CONNECTION_ERROR');
    expect(body.retryable).toBe(true);
    redisHealthy = true;
  });

  it('handles PUT, GET, exists, load, DELETE, and validation errors', async () => {
    const badPut = await fetch(`${baseUrl}/api/v1/cache/k1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttlMs: -5 }),
    });
    expect(badPut.status).toBe(400);

    const miss = await fetch(`${baseUrl}/api/v1/cache/k1`);
    expect(miss.status).toBe(404);

    const put = await fetch(`${baseUrl}/api/v1/cache/k1`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { hello: 'world' }, ttlMs: 1000 }),
    });
    expect(put.status).toBe(200);

    const get = await fetch(`${baseUrl}/api/v1/cache/k1`);
    expect(get.status).toBe(200);
    expect(((await get.json()) as { value: unknown }).value).toEqual({ hello: 'world' });

    const exists = await fetch(`${baseUrl}/api/v1/cache/k1/exists`);
    expect(((await exists.json()) as { exists: boolean }).exists).toBe(true);

    const load = await fetch(`${baseUrl}/api/v1/cache/k2/load`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delayMs: 0, value: { computed: true } }),
    });
    expect(load.status).toBe(200);
    expect(((await load.json()) as { loadedFromSource: boolean }).loadedFromSource).toBe(true);

    const del = await fetch(`${baseUrl}/api/v1/cache/k1`, { method: 'DELETE' });
    expect(((await del.json()) as { deleted: boolean }).deleted).toBe(true);
  });
});
