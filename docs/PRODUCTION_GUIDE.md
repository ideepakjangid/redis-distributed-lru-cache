# Production Deployment Guide & Known Limitations

## 1. Infrastructure-Level Redis Memory Policy

This cache implements **strict, atomic application-level LRU eviction** inside Redis Lua scripts (`set.lua`). Therefore, Redis itself must be configured carefully:

```conf
maxmemory <budget, e.g. 2gb>
maxmemory-policy noeviction
```

**Why `noeviction` instead of `allkeys-lru`?**
If Redis uses `allkeys-lru` or `volatile-lru`, Redis can independently evict critical coordination keys such as `{ns}:lru`, `{ns}:ttl`, `{ns}:stats`, `{ns}:fencing`, or `{ns}:lock:<key>`. Evicting `{ns}:lru` breaks recency tracking; evicting `{ns}:fencing` compromises stale-write protection; evicting a lock key allows concurrent loaders to execute simultaneously.

With `maxmemory-policy noeviction`:

- Application `CACHE_MAX_ENTRIES` + per-key TTL keep memory bounded below `maxmemory` during normal operation.
- If payloads grow unexpectedly large and Redis hits `maxmemory`, Redis returns an `OOM` error mapped cleanly to a typed `RedisOperationError` (`503`), alerting operators rather than silently corrupting lock/metadata state.
- Alert when `lru_cache_redis_used_memory_bytes / lru_cache_redis_max_memory_bytes > 0.75`.

### Sizing Formula

```text
approx_bytes_per_entry ≈ key_bytes + serialized_value_bytes + 250 bytes (Hash + 2 ZSETs + metadata overhead)
recommended_maxmemory  ≥ (CACHE_MAX_ENTRIES × approx_bytes_per_entry) × 1.5 (headroom for fragmentation & locks)
```

---

## 2. Known Limitations & Trade-Offs

1. **Single-Slot Scaling (Redis Cluster)**
   - All keys in a namespace share the `{namespace}` hash tag so multi-key Lua scripts execute atomically in one Redis Cluster slot.
   - This means a single namespace resides on **one primary shard**. To scale horizontally beyond one shard's CPU/memory, shard logically across multiple namespaces (e.g., `CACHE_NAMESPACE=users_0`, `users_1`, …) using consistent hashing at the application layer.

2. **Redis Replication & Distributed Locks**
   - Locks use a single Redis primary with unique ownership tokens and monotonic fencing tokens (`HINCRBY {ns}:fencing`).
   - Under asynchronous Redis Sentinel/Cluster failover, a newly promoted replica could theoretically miss the most recent `SET NX` lock write or fencing increment. For strict linearizable locking across failover boundaries, consider durable consensus systems (etcd, ZooKeeper, Raft-backed stores) or Redis `WAIT` / Redlock trade-offs. For cache-aside stampede protection, brief duplicate loads during rare failover events are acceptable while normal operation remains strongly serialized.

3. **Unbounded Key Size / Payload Size**
   - Keys are capped at 512 characters and HTTP JSON bodies at 1 MB by default. Large values increase Redis main-thread blocking time and network egress; keep serialized entries compact (ideally `< 32 KB`) and consider compression for larger payloads.

4. **Fencing Hash Memory Growth**
   - `{ns}:fencing` retains a monotonic integer counter per key that has ever been locked by `getOrLoad` (even after `clear()`), guaranteeing stale lock owners can never overwrite newer data after a flush or clear.
   - For workloads with billions of one-off unique keys passed through `getOrLoad`, monitor `{ns}:fencing` size periodically or partition namespaces by epoch/date during planned maintenance windows.

5. **No L1 Cache Latency Floor**
   - Because Redis is the sole storage layer, every `get()` incurs one Redis network round-trip. This eliminates cross-instance staleness and invalidation races at the cost of ~0.5–1.5 ms per read inside a typical VPC.

6. **Opportunistic Expiration Cleanup Cost**
   - Each `get.lua` and `set.lua` removes up to `CACHE_MAX_CLEANUP_BATCH` (default `64`) expired keys. Tune this down (e.g. `16–32`) if Redis CPU spikes during massive simultaneous TTL expirations, and add jitter to TTLs in callers to prevent synchronized expiration waves.

---

## 3. High Availability & Operations Checklist

- **Redis Topology**: Deploy Redis Sentinel (1 primary + 2 replicas) or managed Redis (AWS ElastiCache, GCP Memorystore, Redis Enterprise) with automatic failover and TLS (`rediss://`).
- **Connection Timeouts & Bounded Retries**: Keep `REDIS_COMMAND_TIMEOUT_MS` tight (`1000–3000 ms`) and `REDIS_MAX_RECONNECT_RETRIES` bounded so Node.js instances fail fast and recover cleanly via Kubernetes readiness probes (`/ready`).
- **Graceful Shutdown**: Send `SIGTERM` with a `terminationGracePeriodSeconds` slightly above `SHUTDOWN_TIMEOUT_MS` so in-flight HTTP requests drain and Redis sockets close cleanly via `QUIT`.
- **Disable Lua Blocking**: Avoid raising `CACHE_MAX_CLEANUP_BATCH` above `500` to keep Redis event-loop pauses minimal (Redis is single-threaded for command/script execution).
- **Security**:
  - Enable Redis ACLs/authentication (`REDIS_PASSWORD`) and TLS (`rediss://`).
  - Disable `FLUSHALL`, `FLUSHDB`, and `CONFIG` for the application Redis user.
  - Run the container as non-root (`USER node`, already configured in `Dockerfile`).
  - Keep `LOG_PRETTY=false` in production so Pino emits structured JSON logs with automatic password/authorization redaction.

---

## 4. Recommended Prometheus Alerts

| Alert                     | Expression / Threshold                                                        | Meaning                                                  |
| ------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| High Redis Memory         | `lru_cache_redis_used_memory_bytes / lru_cache_redis_max_memory_bytes > 0.75` | Risk of `OOM` under `noeviction`                         |
| Low Hit Rate              | `lru_cache_hit_rate < 0.6` for 10m                                            | `CACHE_MAX_ENTRIES` or TTL likely too low                |
| High p99 Latency          | `lru_cache_op_latency_p99_ms > 20` for 5m                                     | Redis CPU saturation, network issue, or oversized values |
| Fencing Rejections Spike  | `increase(lru_cache_fencing_rejections_total[5m]) > 5`                        | Loaders stalling past `LOCK_TTL_MS`; tune TTL or timeout |
| Lock Acquisition Failures | `increase(lru_cache_lock_failures_total[5m]) > 10`                            | Slow upstream loader or excessive lock contention        |
| Loader Error Rate         | `increase(lru_cache_loader_errors_total[5m]) > 10`                            | Upstream dependency degradation                          |
