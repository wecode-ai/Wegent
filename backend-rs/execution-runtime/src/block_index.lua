-- SPDX-FileCopyrightText: 2026 Weibo, Inc.
-- SPDX-License-Identifier: Apache-2.0

-- Business IDs are always prefixed, including IDs that resemble metadata.
local function block_id(raw)
    if not raw then return nil end
    local ok, block = pcall(cjson.decode, raw)
    if ok and type(block) == 'table' and type(block.id) == 'string' then
        return block.id
    end
end

-- Inspect and repair the index atomically with respect to other Redis writers.
-- Only bounded chunks of unindexed suffixes (bounded by both item count and
-- total decoded bytes) are scanned per call so a large block list never holds
-- Redis past lua-time-limit.
-- Returns: position, raw, has_more (boolean)
local function find_block_chunk(blocks_key, index_key, id, ttl, chunk_size, max_bytes)
    local field = 'block:' .. id
    local indexed = redis.call('HMGET', index_key, field, '_watermark', '_watermark_id')
    local start = tonumber(indexed[2]) or 0
    if start < 0 then start = 0 end
    local list_len = redis.call('LLEN', blocks_key)
    if list_len == 0 then
        redis.call('DEL', index_key)
        return nil, nil, false
    end

    local position = tonumber(indexed[1])
    if position and position >= 0 then
        local raw = redis.call('LINDEX', blocks_key, position)
        if block_id(raw) == id then
            if start == 0 then
                -- Direct index hit (e.g. written via record/HSET before any scan).
                return position, raw, false
            end
            local prev = start <= list_len and redis.call('LINDEX', blocks_key, start - 1) or nil
            local watermark_valid = prev and (block_id(prev) or '') == (indexed[3] or '')
            if watermark_valid then
                -- If watermark is already at list end, or this hit is beyond the
                -- watermark (recorded directly by an indexed writer), return immediately.
                -- Otherwise a cold/suffix scan is still mid-flight and a later duplicate
                -- past the watermark could supersede this earlier position.
                if start >= list_len or position >= start then
                    return position, raw, false
                end
            else
                redis.call('DEL', index_key)
                start = 0
                indexed = {}
            end
        else
            redis.call('DEL', index_key)
            start = 0
            indexed = {}
        end
    end

    if start > 0 then
        local prev = redis.call('LINDEX', blocks_key, start - 1)
        if not prev or (block_id(prev) or '') ~= (indexed[3] or '') then
            redis.call('DEL', index_key)
            start = 0
        end
    end

    local limit = tonumber(chunk_size) or 256
    if limit < 1 then limit = 1 end
    local byte_budget = tonumber(max_bytes) or 1048576
    if byte_budget < 1 then byte_budget = 1048576 end

    local sub_batch = 8
    if sub_batch > limit then sub_batch = limit end

    local scanned = 0
    local scanned_bytes = 0
    local last_raw = nil
    local cursor = start
    while scanned < limit and cursor < list_len do
        local remaining = limit - scanned
        local take = sub_batch
        if take > remaining then take = remaining end
        local batch = redis.call('LRANGE', blocks_key, cursor, cursor + take - 1)
        if #batch == 0 then break end
        for _, raw in ipairs(batch) do
            local candidate = block_id(raw)
            if candidate then
                redis.call('HSET', index_key, 'block:' .. candidate, cursor)
            end
            last_raw = raw
            cursor = cursor + 1
            scanned = scanned + 1
            scanned_bytes = scanned_bytes + #raw
            if scanned >= limit or scanned_bytes >= byte_budget then
                break
            end
        end
        if scanned_bytes >= byte_budget then
            break
        end
    end

    if scanned == 0 then
        if start == 0 then redis.call('DEL', index_key) end
        local final_pos = tonumber(redis.call('HGET', index_key, field))
        if final_pos and final_pos >= 0 then
            local raw = redis.call('LINDEX', blocks_key, final_pos)
            if block_id(raw) == id then return final_pos, raw, false end
        end
        return nil, nil, false
    end

    redis.call('HSET', index_key, '_watermark', cursor,
        '_watermark_id', block_id(last_raw) or '')
    redis.call('EXPIRE', index_key, ttl)

    -- Only report a match once the watermark has caught up to the list end so
    -- duplicate IDs always resolve to the last occurrence, matching Python.
    if cursor < list_len then
        return nil, nil, true
    end

    local final_pos = tonumber(redis.call('HGET', index_key, field))
    if final_pos and final_pos >= 0 then
        local raw = redis.call('LINDEX', blocks_key, final_pos)
        if block_id(raw) == id then return final_pos, raw, false end
    end
    return nil, nil, false
end

-- Advance the suffix watermark only when appending directly after a validated
-- watermark, avoiding re-scanning blocks written by indexed writers without
-- masking unindexed blocks after a list rewrite.
local function record_block_position(blocks_key, index_key, id, position, ttl)
    local pos = tonumber(position)
    if pos and pos >= 0 then
        local raw = redis.call('LINDEX', blocks_key, pos)
        if block_id(raw) == id then
            local meta = redis.call('HMGET', index_key, '_watermark', '_watermark_id')
            local watermark = tonumber(meta[1])
            local can_advance = false
            if pos == 0 and (watermark == nil or watermark == 0) then
                can_advance = true
            elseif watermark == pos and pos > 0 then
                local prev = redis.call('LINDEX', blocks_key, pos - 1)
                if prev and (block_id(prev) or '') == (meta[2] or '') then
                    can_advance = true
                end
            end
            if can_advance then
                redis.call('HSET', index_key,
                    'block:' .. id, pos,
                    '_watermark', pos + 1,
                    '_watermark_id', id)
                redis.call('EXPIRE', index_key, ttl)
                return
            end
        end
    end
    redis.call('HSET', index_key, 'block:' .. id, position)
    redis.call('EXPIRE', index_key, ttl)
end
