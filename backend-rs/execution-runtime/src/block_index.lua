-- SPDX-FileCopyrightText: 2026 Weibo, Inc.
-- SPDX-License-Identifier: Apache-2.0

-- Only inspect small metadata records here. Large tool payloads are parsed by
-- the caller, never by the single-threaded Lua JSON decoder.
local SMALL_BLOCK = 65536
local function block_id(raw)
    if not raw or #raw > SMALL_BLOCK then return nil end
    local ok, block = pcall(cjson.decode, raw)
    if ok and type(block) == 'table' and type(block.id) == 'string' then
        return block.id
    end
end

local function boundary(raw)
    if #raw > SMALL_BLOCK then return redis.sha1hex(raw) end
    return block_id(raw) or ''
end

local function watermark(blocks, index, length)
    local meta = redis.call('HMGET', index, '_watermark', '_watermark_id', '_large_boundary')
    local pos = tonumber(meta[1]) or 0
    if pos == 0 then return 0 end
    local raw = pos > 0 and pos <= length and redis.call('LINDEX', blocks, pos - 1)
    if raw then
        if boundary(raw) == (meta[3] or meta[2]) then return pos end
        -- A large tool result can change in place. Recheck its ID in Rust
        -- before invalidating any of the preceding positions.
        if meta[3] or #raw > SMALL_BLOCK then return pos - 1 end
    end
    redis.call('UNLINK', index)
    return 0
end

local function advance(index, pos, id, raw, ttl)
    redis.call('HSET', index, '_watermark', pos, '_watermark_id', id)
    if #raw > SMALL_BLOCK then
        redis.call('HSET', index, '_large_boundary', boundary(raw))
    else
        redis.call('HDEL', index, '_large_boundary')
    end
    redis.call('EXPIRE', index, ttl)
end

-- A directly indexed hit can still be superseded by an unindexed duplicate.
local function find_block(blocks, index, id)
    local length = redis.call('LLEN', blocks)
    if length == 0 then
        redis.call('UNLINK', index)
        return
    end
    local start = watermark(blocks, index, length)
    if start < length then return nil, nil, start end
    local pos = tonumber(redis.call('HGET', index, 'block:' .. id))
    if not pos then return end
    local raw = pos >= 0 and redis.call('LINDEX', blocks, pos)
    if raw and (#raw > SMALL_BLOCK or block_id(raw) == id) then return pos, raw end
    redis.call('UNLINK', index)
    return nil, nil, 0
end

-- Never let a delayed RPUSH acknowledgement overwrite a newer occurrence.
local function record_block_position(blocks, index, id, pos, ttl)
    local start = watermark(blocks, index, redis.call('LLEN', blocks))
    if start ~= pos or tonumber(redis.call('HGET', index, '_watermark') or '0') > pos then return end
    local raw = redis.call('LINDEX', blocks, pos)
    if not raw or (#raw <= SMALL_BLOCK and block_id(raw) ~= id) then return end
    redis.call('HSET', index, 'block:' .. id, pos)
    advance(index, pos + 1, id, raw, ttl)
end
