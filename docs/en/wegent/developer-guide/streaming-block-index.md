---
sidebar_position: 90
---

# Streaming block index

Python and Rust share the `chat:streaming:blocks:{subtask_id}` list and its derived
`chat:streaming:blocks_index:{subtask_id}` hash. Every business field is encoded as
`block:{complete business ID}`. Metadata uses `_watermark` and `_watermark_id`.
Business IDs have no reserved words: `_watermark_id`, `_watermark`, and `block:a`
are all valid IDs.

Rust writers advance the contiguous watermark using the position returned by
`RPUSH`. Lookups and offset-based text appends share recovery. Only after the
watermark catches up to the list end can the last occurrence of an ID receive
the update. Both keys have a one-hour TTL and are cleared on completion.

Recovery starts with one row. Rust adjusts the next page using the largest row
in the previous page, up to 256 rows. It extracts IDs and Lua publishes positions
atomically after checking the watermark and page boundary. Large boundaries use
a separate digest (`_large_boundary`) so in-place edits trigger an ID recheck.
Redis 4 lists are addressed by count. A large row or a size change can exceed
the 1 MiB page target. Middle positions still require linear traversal. Each repair targets the
list length at its first page commit. Concurrent changes can trigger up to
4096 retries. Normal page advances do not consume this budget.

The minimum verified server version is Redis 4.0.11. Lease acceptance reads the
remaining `PTTL` and updates the token with `SET XX PX` in the same Lua script,
preserving the original expiry without Redis 6's `KEEPTTL`. Expired-lease and
stale-owner checks remain enforced.

## Acceptance user story

As a user, I want a long agent run to keep updating tool results, preserve the
order of text and reasoning, and retain complete content after streaming ends.

| Scenario | Required assertion | CI suite |
| --- | --- | --- |
| Repeated updates with special IDs | Update the original position without changing count or order | Python unit, real Redis integration, Rust Redis integration |
| Shared Python/Rust index and unindexed legacy appends | Repair missing entries and update blocks far from the tail without duplicates | Python/Rust Redis integration |
| Index expiration and cleanup | Rebuild from the source list after expiration; delete the index with the list | Python/Rust Redis integration |
| Long streaming HTTP callbacks | Alternate tools, reasoning, and text for 40 rounds, update special IDs, and preserve final MySQL content, order, and statuses | `responses_large_json` HTTP E2E |
| Index expiry and reused tool IDs during a long turn | Only the last occurrence changes during streaming. Completion stores the latest result at the first position, preserving the large output and later text order | `responses_large_json` HTTP E2E |

Tests reuse the existing CI MySQL, Redis, and Responses HTTP fixtures, without
adding CI services or shards.
