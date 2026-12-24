import { randomBytes } from 'node:crypto';
import { loadConfig } from '../../src/config/env.js';
import { createCacheRuntime, type CacheRuntime } from '../../src/container.js';
import { createSilentLogger } from '../../src/utils/logger.js';

export function uniqueNamespace(prefix: string): string {
  return `test_${prefix}_${randomBytes(4).toString('hex')}`;
}

export async function createTestRuntime(overrides: {
  readonly namespace: string;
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
}): Promise<CacheRuntime> {
  const config = loadConfig({
    NODE_ENV: 'test',
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379',
    LOG_LEVEL: 'silent',
    CACHE_CLEANUP_INTERVAL_MS: '0',
    ...process.env,
  });

  const runtime = createCacheRuntime(config, createSilentLogger(), overrides);
  await runtime.connect();
  return runtime;
}

export async function cleanupAndShutdown(runtimes: readonly CacheRuntime[]): Promise<void> {
  const first = runtimes[0];
  if (first?.redis.isReady()) {
    try {
      await first.cache.clear();
    } catch {
      // ignore cleanup failures on closed connections
    }
  }
  await Promise.all(runtimes.map((runtime) => runtime.shutdown()));
}
