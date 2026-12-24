import type {
  CacheLocalStats,
  CacheStats,
  IMetricsCollector,
  LatencySnapshot,
} from '../interfaces/cache.js';

const MAX_LATENCY_SAMPLES = 512;

/**
 * Collects process-local observability metrics (latency ring buffer, SingleFlight,
 * loader, and lock counters) and renders Prometheus text exposition output.
 */
export class MetricsCollector implements IMetricsCollector {
  private readonly latencySamples: number[] = [];
  private latencyIndex = 0;
  private latencyCount = 0;
  private latencySum = 0;
  private latencyMin = Number.POSITIVE_INFINITY;
  private latencyMax = 0;

  private singleFlightCoalesced = 0;
  private loaderExecutions = 0;
  private loaderErrors = 0;
  private lockAcquisitions = 0;
  private lockFailures = 0;
  private lockExtensions = 0;
  private lockReleaseFailures = 0;

  public recordLatency(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return;
    }
    this.latencyCount += 1;
    this.latencySum += durationMs;
    if (durationMs < this.latencyMin) {
      this.latencyMin = durationMs;
    }
    if (durationMs > this.latencyMax) {
      this.latencyMax = durationMs;
    }

    if (this.latencySamples.length < MAX_LATENCY_SAMPLES) {
      this.latencySamples.push(durationMs);
    } else {
      this.latencySamples[this.latencyIndex] = durationMs;
      this.latencyIndex = (this.latencyIndex + 1) % MAX_LATENCY_SAMPLES;
    }
  }

  public incrementSingleFlightCoalesced(): void {
    this.singleFlightCoalesced += 1;
  }

  public incrementLoaderExecution(): void {
    this.loaderExecutions += 1;
  }

  public incrementLoaderError(): void {
    this.loaderErrors += 1;
  }

  public incrementLockAcquisition(): void {
    this.lockAcquisitions += 1;
  }

  public incrementLockFailure(): void {
    this.lockFailures += 1;
  }

  public incrementLockExtension(): void {
    this.lockExtensions += 1;
  }

  public incrementLockReleaseFailure(): void {
    this.lockReleaseFailures += 1;
  }

  public snapshotLocal(instanceId: string, singleFlightInFlight: number): CacheLocalStats {
    return {
      instanceId,
      singleFlightInFlight,
      singleFlightCoalesced: this.singleFlightCoalesced,
      loaderExecutions: this.loaderExecutions,
      loaderErrors: this.loaderErrors,
      lockAcquisitions: this.lockAcquisitions,
      lockFailures: this.lockFailures,
      lockExtensions: this.lockExtensions,
      lockReleaseFailures: this.lockReleaseFailures,
      operationLatencyMs: this.computeLatencySnapshot(),
    };
  }

  public formatPrometheus(stats: CacheStats): string {
    const ns = stats.shared.namespace;
    const instance = stats.local.instanceId;
    const lines: string[] = [
      '# HELP lru_cache_entries Current number of entries tracked in the shared Redis LRU set.',
      '# TYPE lru_cache_entries gauge',
      `lru_cache_entries{namespace="${ns}"} ${stats.shared.size}`,
      '# HELP lru_cache_max_entries Configured maximum number of entries.',
      '# TYPE lru_cache_max_entries gauge',
      `lru_cache_max_entries{namespace="${ns}"} ${stats.shared.maxEntries}`,
      '# HELP lru_cache_ttl_tracked_entries Number of entries currently tracked in the TTL index.',
      '# TYPE lru_cache_ttl_tracked_entries gauge',
      `lru_cache_ttl_tracked_entries{namespace="${ns}"} ${stats.shared.ttlTrackedCount}`,
      '# HELP lru_cache_hits_total Total shared cache hits.',
      '# TYPE lru_cache_hits_total counter',
      `lru_cache_hits_total{namespace="${ns}"} ${stats.shared.hits}`,
      '# HELP lru_cache_misses_total Total shared cache misses.',
      '# TYPE lru_cache_misses_total counter',
      `lru_cache_misses_total{namespace="${ns}"} ${stats.shared.misses}`,
      '# HELP lru_cache_sets_total Total shared cache writes.',
      '# TYPE lru_cache_sets_total counter',
      `lru_cache_sets_total{namespace="${ns}"} ${stats.shared.sets}`,
      '# HELP lru_cache_deletes_total Total shared cache deletes.',
      '# TYPE lru_cache_deletes_total counter',
      `lru_cache_deletes_total{namespace="${ns}"} ${stats.shared.deletes}`,
      '# HELP lru_cache_evictions_total Total LRU evictions performed.',
      '# TYPE lru_cache_evictions_total counter',
      `lru_cache_evictions_total{namespace="${ns}"} ${stats.shared.evictions}`,
      '# HELP lru_cache_expired_total Total expired keys cleaned up.',
      '# TYPE lru_cache_expired_total counter',
      `lru_cache_expired_total{namespace="${ns}"} ${stats.shared.expired}`,
      '# HELP lru_cache_fencing_rejections_total Writes rejected due to stale fencing tokens.',
      '# TYPE lru_cache_fencing_rejections_total counter',
      `lru_cache_fencing_rejections_total{namespace="${ns}"} ${stats.shared.fencingRejections}`,
      '# HELP lru_cache_hit_rate Shared cache hit ratio between 0 and 1.',
      '# TYPE lru_cache_hit_rate gauge',
      `lru_cache_hit_rate{namespace="${ns}"} ${stats.shared.hitRate}`,
      '# HELP lru_cache_redis_used_memory_bytes Redis used_memory in bytes.',
      '# TYPE lru_cache_redis_used_memory_bytes gauge',
      `lru_cache_redis_used_memory_bytes{namespace="${ns}"} ${stats.redisMemory.usedMemoryBytes}`,
      '# HELP lru_cache_redis_max_memory_bytes Redis configured maxmemory in bytes.',
      '# TYPE lru_cache_redis_max_memory_bytes gauge',
      `lru_cache_redis_max_memory_bytes{namespace="${ns}"} ${stats.redisMemory.maxMemoryBytes}`,
      '# HELP lru_cache_singleflight_inflight Current in-flight SingleFlight keys on this instance.',
      '# TYPE lru_cache_singleflight_inflight gauge',
      `lru_cache_singleflight_inflight{instance="${instance}"} ${stats.local.singleFlightInFlight}`,
      '# HELP lru_cache_singleflight_coalesced_total Requests coalesced by SingleFlight on this instance.',
      '# TYPE lru_cache_singleflight_coalesced_total counter',
      `lru_cache_singleflight_coalesced_total{instance="${instance}"} ${stats.local.singleFlightCoalesced}`,
      '# HELP lru_cache_loader_executions_total Cache loader executions on this instance.',
      '# TYPE lru_cache_loader_executions_total counter',
      `lru_cache_loader_executions_total{instance="${instance}"} ${stats.local.loaderExecutions}`,
      '# HELP lru_cache_loader_errors_total Cache loader errors on this instance.',
      '# TYPE lru_cache_loader_errors_total counter',
      `lru_cache_loader_errors_total{instance="${instance}"} ${stats.local.loaderErrors}`,
      '# HELP lru_cache_lock_acquisitions_total Distributed locks acquired by this instance.',
      '# TYPE lru_cache_lock_acquisitions_total counter',
      `lru_cache_lock_acquisitions_total{instance="${instance}"} ${stats.local.lockAcquisitions}`,
      '# HELP lru_cache_lock_failures_total Distributed lock acquisition failures on this instance.',
      '# TYPE lru_cache_lock_failures_total counter',
      `lru_cache_lock_failures_total{instance="${instance}"} ${stats.local.lockFailures}`,
      '# HELP lru_cache_op_latency_p95_ms Local p95 cache operation latency in milliseconds.',
      '# TYPE lru_cache_op_latency_p95_ms gauge',
      `lru_cache_op_latency_p95_ms{instance="${instance}"} ${stats.local.operationLatencyMs.p95Ms}`,
      '# HELP lru_cache_op_latency_p99_ms Local p99 cache operation latency in milliseconds.',
      '# TYPE lru_cache_op_latency_p99_ms gauge',
      `lru_cache_op_latency_p99_ms{instance="${instance}"} ${stats.local.operationLatencyMs.p99Ms}`,
    ];
    return `${lines.join('\n')}\n`;
  }

  private computeLatencySnapshot(): LatencySnapshot {
    if (this.latencyCount === 0 || this.latencySamples.length === 0) {
      return { count: 0, avgMs: 0, minMs: 0, maxMs: 0, p95Ms: 0, p99Ms: 0 };
    }

    const sorted = [...this.latencySamples].sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
    const p99Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99));

    return {
      count: this.latencyCount,
      avgMs: round3(this.latencySum / this.latencyCount),
      minMs: round3(this.latencyMin),
      maxMs: round3(this.latencyMax),
      p95Ms: round3(sorted[p95Idx] ?? 0),
      p99Ms: round3(sorted[p99Idx] ?? 0),
    };
  }
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}
