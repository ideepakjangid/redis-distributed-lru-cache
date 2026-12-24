-- Atomic LRU Cache SET with optional fencing token protection, per-key TTL,
-- bounded expired cleanup, and strict maxEntries LRU eviction.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: meta hash        ({ns}:meta)
-- KEYS[5]: stats hash       ({ns}:stats)
-- KEYS[6]: fencing hash     ({ns}:fencing)
--
-- ARGV[1]: cache key
-- ARGV[2]: serialized value
-- ARGV[3]: ttlMs (integer; 0 means no expiration)
-- ARGV[4]: maxEntries (integer >= 1)
-- ARGV[5]: cleanupBatch (integer >= 0)
-- ARGV[6]: expectedFencingToken (integer; 0 means skip fencing check)
--
-- Returns:
--   { status, evictedCount, size, expiresAtMs, seq, currentFencingToken }
--   status: "OK" | "STALE_FENCING_TOKEN"

if redis.replicate_commands then
  redis.replicate_commands()
end

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local metaKey = KEYS[4]
local statsKey = KEYS[5]
local fencingKey = KEYS[6]

local cacheKey = ARGV[1]
local serializedValue = ARGV[2]
local ttlMs = tonumber(ARGV[3]) or 0
local maxEntries = tonumber(ARGV[4]) or 1
local cleanupBatch = tonumber(ARGV[5]) or 0
local expectedToken = tonumber(ARGV[6]) or 0

if maxEntries < 1 then
  maxEntries = 1
end

local timeParts = redis.call('TIME')
local nowMs = (tonumber(timeParts[1]) * 1000) + math.floor(tonumber(timeParts[2]) / 1000)

-- Step 1: Fencing token validation against stale lock owners.
-- If a newer lock owner has already been granted a higher fencing token for this key,
-- reject this stale write atomically before mutating cache state.
local currentFence = tonumber(redis.call('HGET', fencingKey, cacheKey)) or 0
if expectedToken > 0 and currentFence > expectedToken then
  redis.call('HINCRBY', statsKey, 'fencingRejections', 1)
  local currentSize = redis.call('ZCARD', lruKey)
  return { 'STALE_FENCING_TOKEN', 0, currentSize, 0, 0, currentFence }
end

-- Step 2: Bounded cleanup of already-expired entries before considering LRU eviction.
local evictedCount = 0
if cleanupBatch > 0 then
  local expiredKeys = redis.call('ZRANGEBYSCORE', ttlKey, '-inf', nowMs, 'LIMIT', 0, cleanupBatch)
  if #expiredKeys > 0 then
    redis.call('HDEL', valuesKey, unpack(expiredKeys))
    redis.call('ZREM', lruKey, unpack(expiredKeys))
    redis.call('ZREM', ttlKey, unpack(expiredKeys))
    redis.call('HINCRBY', statsKey, 'expired', #expiredKeys)
  end
end

-- Step 3: Store value, update TTL metadata, and bump LRU recency.
redis.call('HSET', valuesKey, cacheKey, serializedValue)

local expiresAtMs = 0
if ttlMs > 0 then
  expiresAtMs = nowMs + ttlMs
  redis.call('ZADD', ttlKey, expiresAtMs, cacheKey)
else
  redis.call('ZREM', ttlKey, cacheKey)
end

local seq = redis.call('HINCRBY', metaKey, 'seq', 1)
redis.call('ZADD', lruKey, seq, cacheKey)
redis.call('HINCRBY', statsKey, 'sets', 1)

-- Step 4: Enforce maxEntries by evicting the least recently used keys atomically.
-- Also clear any expired keys beyond the opportunistic batch if capacity is still exceeded.
local size = redis.call('ZCARD', lruKey)
while size > maxEntries do
  local excess = size - maxEntries
  local batch = excess
  if batch > 500 then
    batch = 500
  end
  local victims = redis.call('ZRANGE', lruKey, 0, batch - 1)
  if #victims == 0 then
    break
  end
  redis.call('HDEL', valuesKey, unpack(victims))
  redis.call('ZREM', lruKey, unpack(victims))
  redis.call('ZREM', ttlKey, unpack(victims))
  evictedCount = evictedCount + #victims
  redis.call('HINCRBY', statsKey, 'evictions', #victims)
  size = redis.call('ZCARD', lruKey)
end

return { 'OK', evictedCount, size, expiresAtMs, seq, currentFence }
