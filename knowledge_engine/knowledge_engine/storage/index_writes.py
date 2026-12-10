# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Guard each storage batch of a document replacement."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

_write_check: ContextVar[Callable[[], None] | None] = ContextVar(
    "index_write_check", default=None
)
_replacement_generation: ContextVar[int | None] = ContextVar(
    "index_replacement_generation", default=None
)
INDEX_GENERATION_METADATA_KEY = "_wegent_index_generation"


@dataclass(frozen=True)
class IndexReplacement:
    begin: Callable[[], None]
    before_write: Callable[[], None]
    check_running: Callable[[], None]
    generation: int | None = None


@contextmanager
def guard_index_writes(
    check: Callable[[], None], *, generation: int | None = None
) -> Iterator[None]:
    token = _write_check.set(check)
    generation_token = _replacement_generation.set(generation)
    try:
        yield
    finally:
        _replacement_generation.reset(generation_token)
        _write_check.reset(token)


def check_index_write() -> None:
    if check := _write_check.get():
        check()


def index_write_guarded() -> bool:
    return _write_check.get() is not None


def index_replacement_generation() -> int | None:
    return _replacement_generation.get()
