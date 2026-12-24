-- Atomically reads cache size, metadata counts, and shared cumulative counters.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: stats hash       ({ns}:stats)
--
-- Returns:
--   { lruSize, valuesCount, ttlTrackedCount, hits, misses, sets, deletes, evictions, expired, fencingRejections }

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local statsKey = KEYS[4]

local lruSize = redis.call('ZCARD', lruKey)
local valuesCount = redis.call('HLEN', valuesKey)
local ttlTrackedCount = redis.call('ZCARD', ttlKey)

local counters = redis.call(
  'HMGET',
  statsKey,
  'hits',
  'misses',
  'sets',
  'deletes',
  'evictions',
  'expired',
  'fencingRejections'
)

return {
  lruSize,
  valuesCount,
  ttlTrackedCount,
  tonumber(counters[1]) or 0,
  tonumber(counters[2]) or 0,
  tonumber(counters[3]) or 0,
  tonumber(counters[4]) or 0,
  tonumber(counters[5]) or 0,
  tonumber(counters[6]) or 0,
  tonumber(counters[7]) or 0
}
