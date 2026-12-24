-- Atomic LRU Cache DELETE removing value, LRU entry, and TTL metadata together.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: stats hash       ({ns}:stats)
--
-- ARGV[1]: cache key
--
-- Returns:
--   1 if a non-expired entry existed and was deleted, 0 otherwise

if redis.replicate_commands then
  redis.replicate_commands()
end

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local statsKey = KEYS[4]
local cacheKey = ARGV[1]

local timeParts = redis.call('TIME')
local nowMs = (tonumber(timeParts[1]) * 1000) + math.floor(tonumber(timeParts[2]) / 1000)

local existed = redis.call('HEXISTS', valuesKey, cacheKey)
local expiresAtStr = redis.call('ZSCORE', ttlKey, cacheKey)
local wasExpired = false
if expiresAtStr then
  local expiresAtMs = tonumber(expiresAtStr) or 0
  if expiresAtMs <= nowMs then
    wasExpired = true
  end
end

redis.call('HDEL', valuesKey, cacheKey)
redis.call('ZREM', lruKey, cacheKey)
redis.call('ZREM', ttlKey, cacheKey)

if existed == 1 then
  if wasExpired then
    redis.call('HINCRBY', statsKey, 'expired', 1)
    return 0
  end
  redis.call('HINCRBY', statsKey, 'deletes', 1)
  return 1
end

return 0
