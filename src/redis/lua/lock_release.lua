-- Atomic distributed lock release verifying ownership token.
-- Never deletes a lock held by another owner.
--
-- KEYS[1]: lock key         ({ns}:lock:<key>)
--
-- ARGV[1]: unique owner token
--
-- Returns:
--   1 if lock was owned and released, 0 if missing or owned by someone else

local lockKey = KEYS[1]
local ownerToken = ARGV[1]

local currentToken = redis.call('GET', lockKey)
if currentToken == ownerToken then
  return redis.call('DEL', lockKey)
end

return 0
