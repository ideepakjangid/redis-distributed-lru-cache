-- Atomic distributed lock acquisition with monotonic per-key fencing token.
--
-- KEYS[1]: lock key         ({ns}:lock:<key>)
-- KEYS[2]: fencing hash     ({ns}:fencing)
--
-- ARGV[1]: cache key (field in fencing hash)
-- ARGV[2]: unique owner token
-- ARGV[3]: lock TTL in milliseconds (integer >= 1)
--
-- Returns:
--   { acquired (1 or 0), fencingToken (monotonic integer when acquired, 0 otherwise) }

local lockKey = KEYS[1]
local fencingKey = KEYS[2]

local cacheKey = ARGV[1]
local ownerToken = ARGV[2]
local ttlMs = tonumber(ARGV[3]) or 10000

local result = redis.call('SET', lockKey, ownerToken, 'NX', 'PX', ttlMs)
if result then
  local fencingToken = redis.call('HINCRBY', fencingKey, cacheKey, 1)
  return { 1, fencingToken }
end

return { 0, 0 }
