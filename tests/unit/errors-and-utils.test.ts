import { describe, expect, it } from 'vitest';
import {
  LockAcquisitionError,
  RedisConnectionError,
  RedisOperationError,
  SerializationError,
  ValidationError,
  isNoScriptError,
  wrapRedisError,
} from '../../src/errors/cache-errors.js';
import { parseRedisMemoryInfo, calculateReconnectDelayMs } from '../../src/redis/client.js';
import { RedisKeyBuilder } from '../../src/utils/keys.js';
import { computeJitteredBackoffMs } from '../../src/utils/retry.js';
import { JsonSerializer } from '../../src/utils/serializer.js';
import { assertValidCacheKey, normalizeTtlMs } from '../../src/utils/validation.js';

describe('errors and utilities', () => {
  it('wraps Redis connection errors distinctly from generic operation errors', () => {
    const connErr = wrapRedisError(new Error('connect ECONNREFUSED 127.0.0.1:6379'), 'ping');
    expect(connErr).toBeInstanceOf(RedisConnectionError);
    expect(connErr.statusCode).toBe(503);
    expect(connErr.retryable).toBe(true);

    const opErr = wrapRedisError(new Error('WRONGTYPE Operation against a key'), 'hGet');
    expect(opErr).toBeInstanceOf(RedisOperationError);
    expect(opErr.code).toBe('REDIS_OPERATION_ERROR');

    const lockErr = new LockAcquisitionError('busy');
    expect(lockErr.statusCode).toBe(423);
    expect(lockErr.toJSON().code).toBe('LOCK_ACQUISITION_ERROR');
  });

  it('detects NOSCRIPT error messages', () => {
    expect(isNoScriptError(new Error('NOSCRIPT No matching script. Please use EVAL.'))).toBe(true);
    expect(isNoScriptError(new Error('ERR syntax error'))).toBe(false);
  });

  it('parses Redis INFO memory output safely', () => {
    const raw = [
      '# Memory',
      'used_memory:1048576',
      'used_memory_human:1.00M',
      'maxmemory:268435456',
      'maxmemory_human:256.00M',
      'maxmemory_policy:noeviction',
    ].join('\r\n');

    const info = parseRedisMemoryInfo(raw);
    expect(info.usedMemoryBytes).toBe(1048576);
    expect(info.maxMemoryBytes).toBe(268435456);
    expect(info.maxMemoryPolicy).toBe('noeviction');
    expect(info.utilizationRatio).toBeCloseTo(1048576 / 268435456, 4);
  });

  it('computes bounded jittered backoff and reconnect delays', () => {
    expect(computeJitteredBackoffMs(0, 20, 200, () => 0)).toBe(10);
    expect(computeJitteredBackoffMs(0, 20, 200, () => 1)).toBe(20);
    expect(computeJitteredBackoffMs(10, 20, 200, () => 1)).toBe(200);
    expect(calculateReconnectDelayMs(10, 100, 2000, () => 1)).toBe(2000);
    expect(calculateReconnectDelayMs(0, 100, 2000, () => 0)).toBe(50);
  });

  it('builds hash-tagged Redis keys in a single cluster slot', () => {
    const keys = new RedisKeyBuilder('orders');
    expect(keys.valuesKey).toBe('{orders}:values');
    expect(keys.lruKey).toBe('{orders}:lru');
    expect(keys.ttlKey).toBe('{orders}:ttl');
    expect(keys.lockKey('item:42')).toBe('{orders}:lock:item:42');
  });

  it('serializes and deserializes typed envelopes and rejects corrupt payloads', () => {
    const serializer = new JsonSerializer();
    const raw = serializer.serialize({ user: 'alice', roles: ['admin'] }, 7);
    const envelope = serializer.deserialize<{ user: string; roles: string[] }>(raw);
    expect(envelope.v).toEqual({ user: 'alice', roles: ['admin'] });
    expect(envelope.fencingToken).toBe(7);

    expect(() => serializer.serialize(undefined)).toThrow(SerializationError);
    expect(() => serializer.deserialize('{bad json')).toThrow(SerializationError);
    expect(() => serializer.deserialize(JSON.stringify({ wrong: true }))).toThrow(
      SerializationError,
    );
  });

  it('validates cache keys and TTLs', () => {
    expect(() => {
      assertValidCacheKey('');
    }).toThrow(ValidationError);
    expect(() => {
      assertValidCacheKey('   ');
    }).toThrow(ValidationError);
    expect(() => {
      assertValidCacheKey('a'.repeat(600));
    }).toThrow(ValidationError);
    expect(normalizeTtlMs(undefined, 5000)).toBe(5000);
    expect(normalizeTtlMs(0, 5000)).toBe(0);
    expect(() => normalizeTtlMs(-10, 5000)).toThrow(ValidationError);
    expect(() => normalizeTtlMs(1.5, 5000)).toThrow(ValidationError);
  });
});
