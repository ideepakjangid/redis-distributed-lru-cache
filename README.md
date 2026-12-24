# Shared Distributed LRU Cache (TypeScript + Node.js + Redis)

A production-oriented shared distributed LRU cache built with **TypeScript (strict mode)**, **Node.js**, **Express.js**, **Redis**, **node-redis**, **Zod**, **Pino**, **Vitest**, and **Docker Compose**.

Redis is the **sole cache storage layer** — there is **no L1 in-memory cache**. Every Node.js instance shares cached values, LRU ordering, TTL metadata, distributed locks, fencing tokens, and cumulative cache statistics. Process-local `SingleFlight` is used strictly to coalesce concurrent in-flight misses inside a single Node.js process and never retains settled values.

---

## Architecture

```mermaid
flowchart LR
    C1[Client / Load Balancer] --> N1[Node.js Instance 1]
    C1 --> N2[Node.js Instance 2]
    C1 --> N3[Node.js Instance 3]

    subgraph N1["Node.js Instance 1 (No L1 Cache)"]
        SF1[SingleFlight<br/>in-flight only]
        L1[RedisDistributedLock]
        CACHE1[SharedLRUCache]
    end

    subgraph N2["Node.js Instance 2 (No L1 Cache)"]
        SF2[SingleFlight<br/>in-flight only]
        L2[RedisDistributedLock]
        CACHE2[SharedLRUCache]
    end

    subgraph N3["Node.js Instance 3 (No L1 Cache)"]
        SF3[SingleFlight<br/>in-flight only]
        L3[RedisDistributedLock]
        CACHE3[SharedLRUCache]
    end

    CACHE1 -->|Atomic Lua Scripts| R[(Redis 7.4)]
    CACHE2 -->|Atomic Lua Scripts| R
    CACHE3 -->|Atomic Lua Scripts| R

    subgraph R["Redis Shared State (Single Hash Slot `{namespace}`)"]
        H["{ns}:values (Hash)"]
        ZLRU["{ns}:lru (Sorted Set)"]
        ZTTL["{ns}:ttl (Sorted Set)"]
        META["{ns}:meta (Hash: seq)"]
        STATS["{ns}:stats (Hash)"]
        FENCE["{ns}:fencing (Hash)"]
        LOCKS["{ns}:lock:<key> (String PX)"]
    end
```

### Redis Key Layout

All keys share the `{namespace}` hash tag so multi-key Lua scripts execute atomically in the same hash slot on both standalone Redis and Redis Cluster:

| Redis Key         | Data Structure | Purpose                                                                                                 |
| ----------------- | -------------- | ------------------------------------------------------------------------------------------------------- |
| `{ns}:values`     | Hash           | Maps logical cache key → JSON envelope (`{ v, createdAtMs, fencingToken }`)                             |
| `{ns}:lru`        | Sorted Set     | Maps logical cache key → monotonic sequence score from `{ns}:meta.seq` (clock-skew immune LRU ordering) |
| `{ns}:ttl`        | Sorted Set     | Maps logical cache key → `expiresAtMs` evaluated against authoritative Redis server `TIME`              |
| `{ns}:meta`       | Hash           | Stores monotonic `seq` counter for strict LRU tie-breaking                                              |
| `{ns}:stats`      | Hash           | Shared counters: `hits`, `misses`, `sets`, `deletes`, `evictions`, `expired`, `fencingRejections`       |
| `{ns}:fencing`    | Hash           | Per-key monotonic fencing tokens issued on every lock acquisition                                       |
| `{ns}:lock:<key>` | String (`PX`)  | Unique lock ownership token (`instanceId:uuid`) with expiration                                         |

### Hot-Key Stampede & Fencing Flow

1. **Fast path**: `get<T>(key)` executes `get.lua` directly against Redis.
2. **Process-local SingleFlight**: Concurrent misses for the same key within one instance share a single promise (removed in `finally` immediately on settlement).
3. **Distributed lock with bounded retries & jitter**: Calls `lock_acquire.lua` (`SET NX PX` + `HINCRBY fencing key 1`). Between bounded exponential-backoff jittered retries, peers re-check Redis and return immediately if the lock winner already populated the key.
4. **Double-check after acquiring lock**: Re-checks Redis immediately after lock acquisition to avoid duplicate loads.
5. **Lock auto-extension watchdog**: Optional background `lock_extend.lua` heartbeat verifies ownership before extending TTL; stops immediately if ownership is lost or the loader finishes.
6. **Fenced write**: `set.lua` compares the caller's `fencingToken` against `{ns}:fencing[key]`. If a newer lock owner superseded a stalled worker (even before the newer owner writes), the stale write is atomically rejected with `STALE_FENCING_TOKEN`.
7. **Safe lock release**: `lock_release.lua` deletes the lock key only if `GET == token`.

---

## Project Structure

```text
src/
├── cache/
│   ├── shared-lru-cache.ts   # SharedLRUCache (get, set, delete, exists, getOrLoad, clear, cleanupExpired, getStats)
│   └── single-flight.ts      # Process-local in-flight deduplicator (zero L1 caching)
├── config/
│   └── env.ts                # Zod-validated environment configuration + URL credential redaction
├── errors/
│   └── cache-errors.ts       # Typed CacheError hierarchy & node-redis error wrapper
├── interfaces/
│   ├── cache.ts              # ICache, ILockManager, ISingleFlight, ISerializer, IMetricsCollector, stats types
│   └── redis.ts              # IRedisClient, ILuaScriptRunner, RedisInfoMemory
├── lock/
│   └── distributed-lock.ts   # RedisDistributedLock with unique tokens, fencing, bounded jittered retries
├── metrics/
│   └── metrics.ts            # Latency ring buffer (avg/min/max/p95/p99) & Prometheus exporter
├── redis/
│   ├── client.ts             # node-redis wrapper with timeouts, bounded reconnect, graceful shutdown
│   ├── lua-scripts.ts        # .lua loader, SHA1 caching, transparent NOSCRIPT reload, runtime output guards
│   └── lua/                  # 10 atomic Lua scripts (get, set, delete, exists, clear, cleanup_expired, stats, lock_*)
├── server/
│   └── app.ts                # Express.js REST API, Pino HTTP logging, typed error middleware
├── utils/
│   ├── keys.ts               # Hash-tagged RedisKeyBuilder
│   ├── logger.ts             # Pino logger with secret redaction
│   ├── retry.ts              # Bounded exponential backoff + jitter & timeout helper
│   ├── serializer.ts         # Envelope JSON serializer with validation
│   └── validation.ts         # Key, TTL, and integer guards
├── container.ts              # DI factory supporting multi-instance runtime creation
└── index.ts                  # Composition root & graceful SIGINT/SIGTERM shutdown
tests/
├── unit/                     # 7 unit test suites (30 tests)
└── integration/              # 6 real-Redis test suites (17 tests)
scripts/
└── load-test.ts              # Multi-instance mixed, eviction churn, and hot-key stampede benchmark
docs/
├── LOAD_TEST_REPORT.md       # Measured benchmark results
└── PRODUCTION_GUIDE.md       # Limitations, Redis memory policy, Cluster/Sentinel, observability
```

---

## Quick Start

### 1. Using Docker Compose (Redis + 3 Node.js instances)

```bash
cp .env.example .env
docker compose up --build
```

Exposed endpoints:

- Redis 7.4 (`maxmemory 256mb`, `maxmemory-policy noeviction`): `localhost:6379`
- Node instance 1: `http://localhost:3001`
- Node instance 2: `http://localhost:3002`
- Node instance 3: `http://localhost:3003`

Verify shared state across instances:

```bash
curl -X PUT http://localhost:3001/api/v1/cache/greeting \
  -H 'Content-Type: application/json' \
  -d '{"value":{"msg":"hello cluster"},"ttlMs":60000}'

curl http://localhost:3002/api/v1/cache/greeting
curl http://localhost:3003/api/v1/stats
curl http://localhost:3001/metrics
```

### 2. Local Development

```bash
npm install
npm run build
npm run dev
```

---

## HTTP API Reference

| Method   | Path                        | Description                                                                     |
| -------- | --------------------------- | ------------------------------------------------------------------------------- |
| `GET`    | `/health`                   | Process liveness probe                                                          |
| `GET`    | `/ready`                    | Readiness probe executing live Redis `PING` (`503` if unavailable)              |
| `GET`    | `/metrics`                  | Prometheus text exposition metrics                                              |
| `GET`    | `/api/v1/stats`             | Shared Redis stats, local process stats, latency percentiles, Redis memory info |
| `GET`    | `/api/v1/cache/:key`        | Fetch cached value (`200` hit / `404` miss); promotes LRU recency               |
| `PUT`    | `/api/v1/cache/:key`        | Store `{ value, ttlMs? }`; atomically enforces `maxEntries` LRU eviction        |
| `DELETE` | `/api/v1/cache/:key`        | Atomically delete value, LRU entry, and TTL metadata                            |
| `GET`    | `/api/v1/cache/:key/exists` | Check existence without modifying LRU recency                                   |
| `POST`   | `/api/v1/cache/:key/load`   | Hot-key `getOrLoad` endpoint (`{ ttlMs?, delayMs?, value? }`)                   |
| `POST`   | `/api/v1/cache/cleanup`     | Trigger bounded active expired-key cleanup (`{ batchSize? }`)                   |
| `POST`   | `/api/v1/cache/clear`       | Clear namespace data/stats (preserves fencing counters)                         |

---

## Verification & Load Testing

```bash
npm run typecheck         # TypeScript strict check
npm run lint              # ESLint strictTypeChecked (0 errors/warnings)
npm run format:check      # Prettier check
npm run build             # Compile TS + copy .lua scripts into dist/
npm run test:unit         # Run unit tests (no Redis required)
npm run test:integration  # Run Redis integration & concurrency tests
npm test                  # Run full Vitest suite
npm run load-test         # Run multi-instance benchmark against Redis
```

### Latest Verified Results

- **Unit + Integration + Multi-Instance Tests**: 13/13 files, **47/47 tests passed** in 1.01s against Redis 7.4.
- **Mixed 80/20 GET/SET** (3 instances, 48 concurrency): **46,621 ops/sec**, p95 **2.31 ms**, p99 **2.73 ms**, 0 errors.
- **LRU Eviction Churn** (3 instances, 32 concurrency): **42,100 ops/sec**, p95 **1.43 ms**, p99 **2.07 ms**, 0 errors.
- **Hot-Key Stampede** (3 instances, 150 cold misses, 75 ms loader): **1/150 loader executions**, 147 SingleFlight coalesced, 0 errors.

See [Load Test Report](docs/LOAD_TEST_REPORT.md) and [Production Guide](docs/PRODUCTION_GUIDE.md) for full details.

---

## Environment Configuration

All variables are validated at startup with Zod (see [.env.example](.env.example)). Invalid values fail fast with `ConfigurationError`.
