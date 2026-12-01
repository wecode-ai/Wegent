# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Atomic Redis operations for executor credentials and cleanup."""

BEGIN_CLEANUP = """
local current = redis.call('GET', KEYS[1])
if current then return current end
redis.call('SET', KEYS[1], ARGV[1])
return ARGV[1]
"""

FINISH_CLEANUP = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
"""

RENEW_DOCKER_BINDING = """
local current = redis.call('GET', KEYS[1])
local owner = redis.call('GET', KEYS[2])
if owner and owner ~= ARGV[6] then
    return
end
if not current then
    if owner then
        redis.call('SETEX', KEYS[1], ARGV[1], ARGV[2])
    end
    return
end
local binding = cjson.decode(current)
if binding.executor_name == ARGV[3] and binding.callback_token == ARGV[4] then
    if not binding.container_id then
        binding.container_id = ARGV[5]
        redis.call('SETEX', KEYS[1], ARGV[1], cjson.encode(binding))
    elseif binding.container_id == ARGV[5] then
        redis.call('EXPIRE', KEYS[1], ARGV[1])
    else
        return
    end
    redis.call('SET', KEYS[2], ARGV[6])
end
"""

REVOKE_BINDING = """
if KEYS[3] and redis.call('GET', KEYS[3]) ~= ARGV[7] then
    return 0
end
local current = redis.call('GET', KEYS[1])
local owner = redis.call('GET', KEYS[2])
local binding = current and cjson.decode(current) or nil
if (not binding or binding.revoked) and owner then
    binding = cjson.decode(owner)
end
if binding and not binding.revoked then
    local token_matches = ARGV[3] == '' or
        binding.callback_token == ARGV[3] or
        binding.callback_token_digest == ARGV[6]
    if (
        ARGV[5] == '1' or
        (ARGV[2] ~= '' and binding.executor_name ~= ARGV[2]) or
        not token_matches or
        (ARGV[4] ~= '' and binding.container_id ~= ARGV[4])
    ) then
        return 0
    end
end
redis.call('DEL', KEYS[2])
redis.call('SETEX', KEYS[1], ARGV[1], '{"revoked":true}')
return 1
"""
