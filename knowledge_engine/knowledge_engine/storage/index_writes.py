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


@dataclass(frozen=True)
class IndexReplacement:
    begin: Callable[[], None]
    before_write: Callable[[], None]
    check_running: Callable[[], None]


@contextmanager
def guard_index_writes(check: Callable[[], None]) -> Iterator[None]:
    token = _write_check.set(check)
    try:
        yield
    finally:
        _write_check.reset(token)


def check_index_write() -> None:
    if check := _write_check.get():
        check()


def index_write_guarded() -> bool:
    return _write_check.get() is not None
