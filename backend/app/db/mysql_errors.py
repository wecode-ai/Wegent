"""Classify MySQL failures with unambiguous transaction rollback semantics."""

from sqlalchemy.exc import OperationalError


def is_mysql_deadlock(error: Exception) -> bool:
    return (
        isinstance(error, OperationalError)
        and bool(error.orig.args)
        and error.orig.args[0] == 1213
    )
