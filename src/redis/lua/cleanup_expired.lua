-- Bounded active cleanup of expired cache entries and orphaned metadata.
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: stats hash       ({ns}:stats)
--
-- ARGV[1]: max expired batch size (integer >= 1)
--
-- Returns:
--   { expiredRemoved, remainingSize }

if redis.replicate_commands then
  redis.replicate_commands()
end

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local statsKey = KEYS[4]
local batchSize = tonumber(ARGV[1]) or 64

if batchSize < 1 then
  batchSize = 1
end

local timeParts = redis.call('TIME')
local nowMs = (tonumber(timeParts[1]) * 1000) + math.floor(tonumber(timeParts[2]) / 1000)

local expiredKeys = redis.call('ZRANGEBYSCORE', ttlKey, '-inf', nowMs, 'LIMIT', 0, batchSize)
local expiredRemoved = 0
if #expiredKeys > 0 then
  redis.call('HDEL', valuesKey, unpack(expiredKeys))
  redis.call('ZREM', lruKey, unpack(expiredKeys))
  redis.call('ZREM', ttlKey, unpack(expiredKeys))
  expiredRemoved = #expiredKeys
  redis.call('HINCRBY', statsKey, 'expired', expiredRemoved)
end

local remainingSize = redis.call('ZCARD', lruKey)
return { expiredRemoved, remainingSize }
