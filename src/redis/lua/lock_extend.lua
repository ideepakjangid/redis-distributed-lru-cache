-- Atomic distributed lock TTL extension verifying ownership token.
-- Never extends a lock that expired or was acquired by another owner.
--
-- KEYS[1]: lock key         ({ns}:lock:<key>)
--
-- ARGV[1]: unique owner token
-- ARGV[2]: new TTL in milliseconds (integer >= 1)
--
-- Returns:
--   1 if lock was owned and extended, 0 if missing or owned by someone else

local lockKey = KEYS[1]
local ownerToken = ARGV[1]
local ttlMs = tonumber(ARGV[2]) or 10000

local currentToken = redis.call('GET', lockKey)
if currentToken == ownerToken then
  return redis.call('PEXPIRE', lockKey, ttlMs)
end

return 0
