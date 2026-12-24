-- Atomic LRU Cache EXISTS check with TTL expiration cleanup.
-- Does NOT update LRU recency order.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: stats hash       ({ns}:stats)
--
-- ARGV[1]: cache key
--
-- Returns:
--   1 if key exists and is not expired, 0 otherwise

if redis.replicate_commands then
  redis.replicate_commands()
end

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local statsKey = KEYS[4]
local cacheKey = ARGV[1]

local exists = redis.call('HEXISTS', valuesKey, cacheKey)
if exists == 0 then
  redis.call('ZREM', lruKey, cacheKey)
  redis.call('ZREM', ttlKey, cacheKey)
  return 0
end

local expiresAtStr = redis.call('ZSCORE', ttlKey, cacheKey)
if expiresAtStr then
  local timeParts = redis.call('TIME')
  local nowMs = (tonumber(timeParts[1]) * 1000) + math.floor(tonumber(timeParts[2]) / 1000)
  local expiresAtMs = tonumber(expiresAtStr) or 0
  if expiresAtMs <= nowMs then
    redis.call('HDEL', valuesKey, cacheKey)
    redis.call('ZREM', lruKey, cacheKey)
    redis.call('ZREM', ttlKey, cacheKey)
    redis.call('HINCRBY', statsKey, 'expired', 1)
    return 0
  end
end

return 1
