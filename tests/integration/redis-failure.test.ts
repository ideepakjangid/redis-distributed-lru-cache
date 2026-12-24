import { createClient } from 'redis';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { createCacheRuntime } from '../../src/container.js';
import { RedisConnectionError } from '../../src/errors/cache-errors.js';
import { createSilentLogger } from '../../src/utils/logger.js';
import { createTestRuntime, uniqueNamespace } from './helpers.js';

describe('Redis failure handling and graceful shutdown', () => {
  it('surfaces typed RedisConnectionError when Redis is unreachable', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      REDIS_URL: 'redis://127.0.0.1:6399', // unused port
      REDIS_CONNECT_TIMEOUT_MS: '300',
      REDIS_MAX_RECONNECT_RETRIES: '0',
      LOG_LEVEL: 'silent',
    });

    const runtime = createCacheRuntime(config, createSilentLogger(), {
      namespace: uniqueNamespace('fail_connect'),
    });

    await expect(runtime.connect()).rejects.toThrow(RedisConnectionError);
    await runtime.shutdown();
  });

  it('rejects operations with RedisConnectionError after graceful shutdown', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('fail_shutdown'),
    });

    await runtime.cache.set('k', 'v');
    await runtime.shutdown();
    expect(runtime.redis.getState()).toBe('closed');
    expect(runtime.redis.isReady()).toBe(false);

    await expect(runtime.cache.get('k')).rejects.toThrow(RedisConnectionError);
    await expect(runtime.cache.set('k2', 'v2')).rejects.toThrow(RedisConnectionError);
    await expect(runtime.lockManager.tryAcquire('l1')).rejects.toThrow(RedisConnectionError);
    // Double shutdown is safely idempotent.
    await expect(runtime.shutdown()).resolves.toBeUndefined();
  });

  it('automatically recovers from Redis SCRIPT FLUSH via NOSCRIPT reload', async () => {
    const runtime = await createTestRuntime({
      namespace: uniqueNamespace('noscript_live'),
    });
    const adminClient = createClient({
      url: process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379',
    });
    await adminClient.connect();

    try {
      await runtime.cache.set('before', 'ok');
      await adminClient.scriptFlush();

      // Next operation hits NOSCRIPT, transparently reloads, and succeeds!
      expect(await runtime.cache.get<string>('before')).toBe('ok');
      await runtime.cache.set('after', 'recovered');
      expect(await runtime.cache.get<string>('after')).toBe('recovered');
    } finally {
      await adminClient.quit();
      await runtime.cache.clear();
      await runtime.shutdown();
    }
  });
});
