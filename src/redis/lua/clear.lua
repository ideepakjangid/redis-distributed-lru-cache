-- Atomic LRU Cache CLEAR.
-- Removes all cache values, LRU entries, TTL metadata, and resets sequence counter and stats.
-- Intentionally preserves the fencing hash so stale lock owners cannot write after a clear().
--
-- KEYS[1]: values hash      ({ns}:values)
-- KEYS[2]: lru sorted set   ({ns}:lru)
-- KEYS[3]: ttl sorted set   ({ns}:ttl)
-- KEYS[4]: meta hash        ({ns}:meta)
-- KEYS[5]: stats hash       ({ns}:stats)
--
-- Returns:
--   number of entries removed

local valuesKey = KEYS[1]
local lruKey = KEYS[2]
local ttlKey = KEYS[3]
local metaKey = KEYS[4]
local statsKey = KEYS[5]

local removed = redis.call('ZCARD', lruKey)
local valuesCount = redis.call('HLEN', valuesKey)
if valuesCount > removed then
  removed = valuesCount
end

redis.call('DEL', valuesKey, lruKey, ttlKey, metaKey, statsKey)
return removed
