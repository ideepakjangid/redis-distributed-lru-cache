import type { RedisInfoMemory } from './redis.js';

/**
 * Serialized cache envelope stored as the field value in the Redis Hash (`{ns}:values`).
 */
export interface CacheEnvelope<T = unknown> {
  readonly v: T;
  readonly createdAtMs: number;
  readonly fencingToken: number;
}

export interface CacheSetOptions {
  /** Per-key TTL in milliseconds. Pass 0 to disable expiration for this key. */
  readonly ttlMs?: number;
  /** Optional fencing token from a distributed lock; stale tokens are rejected atomically. */
  readonly fencingToken?: number;
}

export interface CacheSetResult {
  readonly status: 'OK' | 'STALE_FENCING_TOKEN';
  readonly evictedCount: number;
  readonly size: number;
  readonly expiresAtMs: number;
  readonly sequence: number;
  readonly currentFencingToken: number;
}

export interface CacheGetOrLoadOptions extends CacheSetOptions {
  /** Override lock TTL for this load operation. */
  readonly lockTtlMs?: number;
  /** Override max lock acquisition retries for this load operation. */
  readonly lockMaxRetries?: number;
  /** Override loader execution timeout in milliseconds. */
  readonly loaderTimeoutMs?: number;
  /** Override whether the lock auto-extends during a slow loader. */
  readonly autoExtendLock?: boolean;
}

export type CacheLoader<T> = () => Promise<T>;

export interface CacheSharedStats {
  readonly namespace: string;
  readonly size: number;
  readonly valuesCount: number;
  readonly ttlTrackedCount: number;
  readonly maxEntries: number;
  readonly hits: number;
  readonly misses: number;
  readonly hitRate: number;
  readonly sets: number;
  readonly deletes: number;
  readonly evictions: number;
  readonly expired: number;
  readonly fencingRejections: number;
}

export interface CacheLocalStats {
  readonly instanceId: string;
  readonly singleFlightInFlight: number;
  readonly singleFlightCoalesced: number;
  readonly loaderExecutions: number;
  readonly loaderErrors: number;
  readonly lockAcquisitions: number;
  readonly lockFailures: number;
  readonly lockExtensions: number;
  readonly lockReleaseFailures: number;
  readonly operationLatencyMs: LatencySnapshot;
}

export interface LatencySnapshot {
  readonly count: number;
  readonly avgMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
}

export interface CacheStats {
  readonly shared: CacheSharedStats;
  readonly local: CacheLocalStats;
  readonly redisMemory: RedisInfoMemory;
  readonly collectedAt: string;
}

export interface CleanupResult {
  readonly expiredRemoved: number;
  readonly remainingSize: number;
}

/**
 * Serializer contract for converting strongly typed cache values to/from Redis string payloads.
 */
export interface ISerializer {
  serialize<T>(value: T, fencingToken?: number): string;
  deserialize<T>(raw: string): CacheEnvelope<T>;
}

/**
 * Primary shared distributed LRU cache contract.
 * All cache data, LRU ordering, and TTL metadata live exclusively in Redis.
 */
export interface ICache {
  get<T>(key: string): Promise<T | null>;
  set<T>(key: string, value: T, options?: CacheSetOptions): Promise<CacheSetResult>;
  delete(key: string): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  getOrLoad<T>(key: string, loader: CacheLoader<T>, options?: CacheGetOrLoadOptions): Promise<T>;
  clear(): Promise<number>;
  cleanupExpired(batchSize?: number): Promise<CleanupResult>;
  getStats(): Promise<CacheStats>;
  startCleanupScheduler(): void;
  stopCleanupScheduler(): void;
}

/**
 * Represents an acquired distributed lock instance with unique ownership and fencing token.
 */
export interface LockHandle {
  readonly key: string;
  readonly token: string;
  readonly fencingToken: number;
  readonly ttlMs: number;
  readonly expiresAtMs: number;
  release(): Promise<boolean>;
  extend(ttlMs?: number): Promise<boolean>;
  isLikelyExpired(): boolean;
  isLost(): boolean;
}

export interface LockAcquireOptions {
  readonly ttlMs?: number;
  readonly maxRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
}

/**
 * Distributed locking contract backed by atomic Redis Lua scripts.
 */
export interface ILockManager {
  tryAcquire(key: string, ttlMs?: number): Promise<LockHandle | null>;
  acquire(key: string, options?: LockAcquireOptions): Promise<LockHandle>;
  releaseByToken(key: string, token: string): Promise<boolean>;
  extendByToken(key: string, token: string, ttlMs: number): Promise<boolean>;
}

/**
 * Process-local SingleFlight contract for coalescing concurrent identical misses
 * inside a single Node.js instance without retaining resolved values (no L1 cache).
 */
export interface ISingleFlight {
  do<T>(key: string, fn: () => Promise<T>): Promise<T>;
  getInFlightCount(): number;
  getCoalescedCount(): number;
}

/**
 * Observability contract for local process metrics and Prometheus export.
 */
export interface IMetricsCollector {
  recordLatency(durationMs: number): void;
  incrementSingleFlightCoalesced(): void;
  incrementLoaderExecution(): void;
  incrementLoaderError(): void;
  incrementLockAcquisition(): void;
  incrementLockFailure(): void;
  incrementLockExtension(): void;
  incrementLockReleaseFailure(): void;
  snapshotLocal(instanceId: string, singleFlightInFlight: number): CacheLocalStats;
  formatPrometheus(stats: CacheStats): string;
}
