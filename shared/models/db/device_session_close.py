# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from sqlalchemy import Column, DateTime, Index, Integer, String, Table
from sqlalchemy.dialects import mysql

from .base import Base
from .types import big_integer_id_type

device_session_closes = Table(
    "device_session_closes",
    Base.metadata,
    Column("user_id", Integer, primary_key=True, autoincrement=False),
    Column(
        "device_id",
        String(255).with_variant(mysql.VARCHAR(255, collation="utf8mb4_bin"), "mysql"),
        primary_key=True,
    ),
    Column("task_id", big_integer_id_type(), primary_key=True, autoincrement=False),
    Column(
        "retry_at",
        DateTime().with_variant(mysql.DATETIME(fsp=6), "mysql"),
        nullable=False,
    ),
    Index("idx_device_session_close_due", "retry_at"),
    mysql_engine="InnoDB",
    mysql_charset="utf8mb4",
)
