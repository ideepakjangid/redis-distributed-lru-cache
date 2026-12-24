# Load Test Report

Benchmark executed using [`scripts/load-test.ts`](../scripts/load-test.ts) against a live **Redis 7.4-alpine** Docker container configured with `--maxmemory 128mb --maxmemory-policy noeviction`.

## Environment

| Parameter               | Value                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------- |
| Timestamp               | `2026-12-24T05:31:15.698Z`                                                               |
| Runtime                 | Node.js `v24.16.0`                                                                       |
| Redis                   | `redis:7.4-alpine` (`127.0.0.1:6379`)                                                    |
| Redis `maxmemory`       | `128.00M` (`noeviction`)                                                                 |
| Cache Instances         | 3 independent `SharedLRUCache` runtimes (3 separate TCP connections & SingleFlight maps) |
| Configured `maxEntries` | `2,000`                                                                                  |
| Value Payload           | JSON envelope containing ~128-byte string payload                                        |

## Summary Results

| Scenario                                   | Operations | Concurrency | Duration (ms) | Throughput (ops/s) | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) | Errors | Notes                                                   |
| ------------------------------------------ | ---------: | ----------: | ------------: | -----------------: | -------: | -------: | -------: | -------: | -------: | -----: | ------------------------------------------------------- |
| Mixed 80/20 GET/SET                        |      6,000 |          48 |        128.70 |      **46,621.47** |     1.03 |     0.75 |     2.31 |     2.73 |     4.22 |      0 | Hit rate 83.3%, entries 520/2000                        |
| LRU Eviction Churn (100% SET)              |      4,000 |          32 |         95.01 |      **42,099.83** |     0.75 |     0.63 |     1.43 |     2.07 |     3.97 |      0 | Evicted 2,520 entries, final size 2000/2000             |
| Hot-Key Stampede (cold miss, 75 ms loader) |        150 |         150 |        125.37 |           1,196.45 |   107.47 |   116.06 |   125.22 |   125.23 |   125.23 |      0 | **1/150 loader executions**, 147 SingleFlight coalesced |

## Redis State & Metadata Consistency

At completion of all three scenarios:

| Metric                         |          Value | Expected                                                      |
| ------------------------------ | -------------: | ------------------------------------------------------------- |
| `{ns}:lru` (`size`)            |         `2000` | `≤ maxEntries` (`2000`)                                       |
| `{ns}:values` (`valuesCount`)  |         `2000` | Equal to `size`                                               |
| `{ns}:ttl` (`ttlTrackedCount`) |         `2000` | Equal to `size` (all entries written with TTL)                |
| `hits` / `misses`              | `4002` / `960` | 80.65% cumulative hit rate                                    |
| `evictions`                    |         `2521` | `2520` during churn + `1` when inserting `hot:flash-sale-sku` |
| `used_memory`                  |        `2.54M` | `1.98%` of `128.00M` limit                                    |

## Analysis

1. **Atomic Lua Overhead Is Negligible**: Each `get.lua` and `set.lua` atomically executes opportunistic expired cleanup, Redis `TIME` checking, Hash value access, monotonic sequence increment, LRU promotion, and eviction in a single round-trip. Sustained throughput exceeded **42k–46k ops/sec** on localhost with sub-millisecond median latency.
2. **Zero Orphaned Metadata Under Heavy Churn**: Even with 32 concurrent writers evicting 2,520 entries across 3 instances, `valuesCount`, `size`, and `ttlTrackedCount` remained in exact `2000 / 2000 / 2000` parity.
3. **Effective Multi-Layer Hot-Key Protection**: Under 150 simultaneous cold misses across 3 instances (50 per instance), process-local `SingleFlight` eliminated 147 redundant lock attempts, and Redis distributed locking ensured **only 1 out of 150** requests invoked the slow upstream loader. The remaining 2 instances waited with jittered backoff, re-checked Redis, and returned the populated value immediately.
4. **Localhost vs. Production Note**: End-to-end latencies in production will include network RTT (typically +0.3–1.5 ms inside the same VPC/AZ) and Express HTTP serialization overhead. Re-run `npm run load-test` against your staging topology to establish baseline SLOs.

## Reproducing

```bash
docker run -d --name lru-redis -p 127.0.0.1:6379:6379 redis:7.4-alpine \
  redis-server --maxmemory 128mb --maxmemory-policy noeviction

LOAD_INSTANCES=3 LOAD_MAX_ENTRIES=2000 npm run load-test
```
