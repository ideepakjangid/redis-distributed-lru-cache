-- Atomic LRU Cache GET with TTL check, bounded expired cleanup, and recency promotion.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: meta hash        ({ns}:meta)
-- KEYS[5]: stats hash       ({ns}:stats)
--
-- ARGV[1]: cache key
-- ARGV[2]: max expired cleanup batch size (integer >= 0)
--
-- Returns:
--   nil if missing or expired
--   { rawValue, expiresAtMs, remainingTtlMs, seq } if found (expiresAtMs = 0 if no TTL, remainingTtlMs = -1 if no TTL)

if redis.replicate_commands then
  redis.replicate_commands()
end

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local metaKey = KEYS[4]
local statsKey = KEYS[5]

local cacheKey = ARGV[1]
local cleanupBatch = tonumber(ARGV[2]) or 0

local timeParts = redis.call('TIME')
local nowMs = (tonumber(timeParts[1]) * 1000) + math.floor(tonumber(timeParts[2]) / 1000)

-- Step 1: Bounded opportunistic cleanup of expired keys to keep metadata lean.
if cleanupBatch > 0 then
  local expiredKeys = redis.call('ZRANGEBYSCORE', ttlKey, '-inf', nowMs, 'LIMIT', 0, cleanupBatch)
  if #expiredKeys > 0 then
    redis.call('HDEL', valuesKey, unpack(expiredKeys))
    redis.call('ZREM', lruKey, unpack(expiredKeys))
    redis.call('ZREM', ttlKey, unpack(expiredKeys))
    redis.call('HINCRBY', statsKey, 'expired', #expiredKeys)
  end
end

-- Step 2: Check value existence.
local rawValue = redis.call('HGET', valuesKey, cacheKey)
if not rawValue then
  -- Clean up any orphaned metadata for safety.
  redis.call('ZREM', lruKey, cacheKey)
  redis.call('ZREM', ttlKey, cacheKey)
  redis.call('HINCRBY', statsKey, 'misses', 1)
  return nil
end

-- Step 3: Check per-key TTL expiration using authoritative Redis server time.
local expiresAtStr = redis.call('ZSCORE', ttlKey, cacheKey)
local expiresAtMs = 0
local remainingTtlMs = -1

if expiresAtStr then
  expiresAtMs = tonumber(expiresAtStr) or 0
  if expiresAtMs <= nowMs then
    redis.call('HDEL', valuesKey, cacheKey)
    redis.call('ZREM', lruKey, cacheKey)
    redis.call('ZREM', ttlKey, cacheKey)
    redis.call('HINCRBY', statsKey, 'expired', 1)
    redis.call('HINCRBY', statsKey, 'misses', 1)
    return nil
  end
  remainingTtlMs = expiresAtMs - nowMs
end

-- Step 4: Promote key to most-recently-used using monotonic sequence counter
-- (immune to clock skew across Node.js instances and same-millisecond ties).
local seq = redis.call('HINCRBY', metaKey, 'seq', 1)
redis.call('ZADD', lruKey, seq, cacheKey)
redis.call('HINCRBY', statsKey, 'hits', 1)

return { rawValue, expiresAtMs, remainingTtlMs, seq }
