import { describe, expect, it } from 'vitest';
import { loadConfig, redactRedisUrl } from '../../src/config/env.js';
import { ConfigurationError } from '../../src/errors/cache-errors.js';

describe('env configuration (Zod validation)', () => {
  it('loads sensible defaults when env is empty', () => {
    const config = loadConfig({});
    expect(config.server.port).toBe(3000);
    expect(config.server.nodeEnv).toBe('development');
    expect(config.redis.host).toBe('localhost');
    expect(config.redis.port).toBe(6379);
    expect(config.cache.namespace).toBe('lru_cache');
    expect(config.cache.maxEntries).toBe(10000);
    expect(config.cache.defaultTtlMs).toBe(300000);
    expect(config.lock.ttlMs).toBe(10000);
    expect(config.lock.autoExtend).toBe(true);
  });

  it('parses valid explicit values including booleans and REDIS_URL', () => {
    const config = loadConfig({
      NODE_ENV: 'production',
      PORT: '8080',
      INSTANCE_ID: 'cache-a',
      LOG_LEVEL: 'debug',
      LOG_PRETTY: 'true',
      REDIS_URL: 'rediss://user:secret@redis.internal:6380/2',
      CACHE_NAMESPACE: 'prod_cache-1',
      CACHE_MAX_ENTRIES: '500',
      CACHE_DEFAULT_TTL_MS: '60000',
      LOCK_TTL_MS: '5000',
      LOCK_MAX_RETRIES: '4',
      LOCK_RETRY_BASE_DELAY_MS: '10',
      LOCK_RETRY_MAX_DELAY_MS: '100',
      LOCK_AUTO_EXTEND: 'false',
    });

    expect(config.server.nodeEnv).toBe('production');
    expect(config.server.port).toBe(8080);
    expect(config.server.instanceId).toBe('cache-a');
    expect(config.log.level).toBe('debug');
    expect(config.log.pretty).toBe(true);
    expect(config.redis.url).toBe('rediss://user:secret@redis.internal:6380/2');
    expect(config.cache.namespace).toBe('prod_cache-1');
    expect(config.cache.maxEntries).toBe(500);
    expect(config.lock.autoExtend).toBe(false);
  });

  it('rejects invalid port and namespace with ConfigurationError', () => {
    expect(() =>
      loadConfig({
        PORT: '99999',
        CACHE_NAMESPACE: 'invalid namespace!',
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects non-redis URL protocols', () => {
    expect(() =>
      loadConfig({
        REDIS_URL: 'https://example.com',
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects inverted retry delay bounds', () => {
    expect(() =>
      loadConfig({
        LOCK_RETRY_BASE_DELAY_MS: '500',
        LOCK_RETRY_MAX_DELAY_MS: '100',
      }),
    ).toThrow(ConfigurationError);
  });

  it('rejects invalid boolean strings', () => {
    expect(() =>
      loadConfig({
        LOG_PRETTY: 'maybe',
      }),
    ).toThrow(ConfigurationError);
  });

  it('redacts credentials from Redis URLs', () => {
    const redacted = redactRedisUrl('rediss://admin:supersecret@cache.example.com:6380/0');
    expect(redacted).not.toContain('supersecret');
    expect(redacted).not.toContain('admin:');
    expect(redacted).toContain('cache.example.com:6380');
  });
});
