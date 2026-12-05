# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Bound the public Milvus RPCs used by index cleanup without closing shared aliases."""

import time
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Iterator

_cleanup_deadline: ContextVar[float | None] = ContextVar(
    "milvus_cleanup_deadline", default=None
)


@contextmanager
def cleanup_rpc_deadline(seconds: float) -> Iterator[None]:
    """Share the Runtime deadline with cleanup running in a worker thread."""
    token = _cleanup_deadline.set(time.monotonic() + seconds)
    try:
        yield
    finally:
        _cleanup_deadline.reset(token)


def remaining_cleanup_seconds() -> float | None:
    deadline = _cleanup_deadline.get()
    if deadline is None:
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Milvus document cleanup deadline exceeded")
    return remaining


class CleanupTimeoutClient:
    """Supply a finite timeout even when an upstream wrapper passes None."""

    RPC_METHODS = frozenset(
        {
            "has_collection",
            "describe_collection",
            "list_collections",
            "query",
            "delete",
            "load_collection",
            "drop_collection",
        }
    )

    def __init__(
        self, client: Any, timeout: float | None, *, respect_deadline: bool = False
    ) -> None:
        self._client = client
        self._timeout = timeout
        self._respect_deadline = respect_deadline

    def __getattr__(self, name: str) -> Any:
        method = getattr(self._client, name)
        if name not in self.RPC_METHODS:
            return method

        def bounded(*args: Any, **kwargs: Any) -> Any:
            remaining = remaining_cleanup_seconds() if self._respect_deadline else None
            limits = (kwargs.get("timeout"), self._timeout, remaining)
            finite = [limit for limit in limits if limit]
            if finite:
                kwargs["timeout"] = min(finite)
            if remaining is not None and name == "delete":
                kwargs["retry_on_rate_limit"] = False
            return method(*args, **kwargs)

        return bounded
