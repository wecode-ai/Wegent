# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Backend-owned Redis leases for Runtime indexing attempts."""

import logging
from dataclasses import dataclass
from uuid import uuid4

from redis import Redis
from redis.exceptions import RedisError

from app.core.config import settings
from app.core.distributed_lock import distributed_lock

logger = logging.getLogger(__name__)
_BATCH_SIZE = 500
_DELETE_OWNED = """
if redis.call('GET', KEYS[1]) == ARGV[1] then
    return redis.call('DEL', KEYS[1])
end
return 0
"""


def _client() -> Redis:
    client = distributed_lock.redis_client
    if client is None:
        raise RedisError("Index lease store unavailable")
    return client


def _key(document_id: int, generation: int, submission_id: str | None) -> str:
    prefix = f"wegent:knowledge:index-lease:{document_id}:{generation}"
    return f"{prefix}:{submission_id}" if submission_id else prefix


@dataclass(frozen=True)
class IndexAttemptLease:
    document_id: int
    generation: int
    submission_id: str

    def owned(self) -> bool:
        value = _client().get(
            _key(self.document_id, self.generation, self.submission_id)
        )
        return value in (self.submission_id, self.submission_id.encode())


def start_index_lease(document_id: int, generation: int) -> str:
    token = uuid4().hex
    if not _client().set(
        _key(document_id, generation, token),
        token,
        ex=settings.KNOWLEDGE_INDEX_STALE_INDEXING_SECONDS,
        nx=True,
    ):
        raise RedisError("Index lease already exists")
    return token


def renew_index_lease(
    document_id: int, generation: int, submission_id: str | None
) -> bool:
    # EXPIRE updates only a live key. A late heartbeat cannot recreate it.
    return bool(
        _client().expire(
            _key(document_id, generation, submission_id),
            settings.KNOWLEDGE_INDEX_STALE_INDEXING_SECONDS,
        )
    )


def release_index_lease(document_id: int, generation: int, token: str) -> None:
    try:
        _client().eval(_DELETE_OWNED, 1, _key(document_id, generation, token), token)
    except RedisError:
        logger.warning(
            "Could not release index lease: document_id=%s generation=%s",
            document_id,
            generation,
        )


def missing_index_leases(
    attempts: list[tuple[int, int, str | None]],
) -> set[tuple[int, int, str | None]]:
    if not attempts:
        return set()
    client = _client()
    missing = set()
    for start in range(0, len(attempts), _BATCH_SIZE):
        batch = attempts[start : start + _BATCH_SIZE]
        values = client.mget([_key(*attempt) for attempt in batch])
        missing.update(
            attempt
            for attempt, value in zip(batch, values, strict=True)
            if value is None
        )
    return missing
