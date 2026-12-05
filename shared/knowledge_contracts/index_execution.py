# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Redis keys and timing for one knowledge document index attempt."""

INDEX_CLAIM_TTL_SECONDS = 24 * 60 * 60
INDEX_HEARTBEAT_TTL_SECONDS = 10 * 60
INDEX_HEARTBEAT_INTERVAL_SECONDS = 60


def index_claim_key(document_id: int, generation: int) -> str:
    return f"knowledge:index:claim:{document_id}:{generation}"


def index_heartbeat_key(document_id: int, generation: int) -> str:
    return f"knowledge:index:heartbeat:{document_id}:{generation}"
