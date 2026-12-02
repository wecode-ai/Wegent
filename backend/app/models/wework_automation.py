# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Migration metadata for the Rust-owned Wework automation tables."""

from sqlalchemy import BigInteger, Boolean, Column, DateTime, Index, String, Table, text
from sqlalchemy.dialects import mysql

from app.db.base import Base

_DATETIME = DateTime().with_variant(mysql.DATETIME(fsp=6), "mysql")
_MYSQL_OPTIONS = {"mysql_engine": "InnoDB", "mysql_charset": "utf8mb4"}

wework_automation_schedules = Table(
    "wework_automation_schedules",
    Base.metadata,
    Column("automation_id", BigInteger, primary_key=True, autoincrement=False),
    Column("user_id", BigInteger, nullable=False),
    Column("device_record_id", BigInteger, nullable=False),
    Column("version", BigInteger, nullable=False, server_default=text("1")),
    Column("execution_version", BigInteger, nullable=False, server_default=text("1")),
    Column("next_run_at", _DATETIME),
    Column("last_run_at", _DATETIME),
    Column("imported_device_id", BigInteger),
    Column(
        "imported_automation_id",
        String(128).with_variant(mysql.VARCHAR(128, collation="utf8mb4_bin"), "mysql"),
    ),
    Index(
        "uq_wework_automation_import",
        "user_id",
        "imported_device_id",
        "imported_automation_id",
        unique=True,
    ),
    Index("ix_wework_automation_user", "user_id", "automation_id"),
    Index("ix_wework_automation_due", "next_run_at", "automation_id"),
    Index("ix_wework_automation_device", "device_record_id", "user_id"),
    **_MYSQL_OPTIONS,
)

wework_automation_runs = Table(
    "wework_automation_runs",
    Base.metadata,
    Column("id", BigInteger, primary_key=True, autoincrement=True),
    Column("automation_id", BigInteger, nullable=False),
    Column("user_id", BigInteger, nullable=False),
    Column("device_record_id", BigInteger, nullable=False),
    Column("device_id", String(255), nullable=False),
    Column("definition_version", BigInteger, nullable=False),
    Column(
        "request_key",
        String(191).with_variant(mysql.VARCHAR(191, collation="utf8mb4_bin"), "mysql"),
        nullable=False,
    ),
    Column("trigger_type", String(16), nullable=False),
    Column("scheduled_for", _DATETIME, nullable=False),
    Column("task_id", String(255)),
    Column("runtime_instance_id", String(255)),
    Column(
        "admission_token",
        String(36).with_variant(
            mysql.CHAR(36, charset="ascii", collation="ascii_bin"), "mysql"
        ),
    ),
    Column("status", String(24), nullable=False),
    Column("reason", String(255)),
    Column("created_at", _DATETIME, nullable=False),
    Column("updated_at", _DATETIME, nullable=False),
    Column("check_after", _DATETIME),
    Index("uq_wework_automation_run", "automation_id", "request_key", unique=True),
    Index("ix_wework_automation_active_run", "automation_id", "status"),
    Index("ix_wework_automation_history", "automation_id", "id"),
    Index("ix_wework_automation_check", "check_after", "id"),
    Index("ix_wework_automation_device_runs", "device_record_id", "status"),
    **_MYSQL_OPTIONS,
)

wework_automation_device_deletions = Table(
    "wework_automation_device_deletions",
    Base.metadata,
    Column("user_id", BigInteger, primary_key=True, autoincrement=False),
    Column(
        "sandbox_id",
        String(191).with_variant(mysql.VARCHAR(191, collation="utf8mb4_bin"), "mysql"),
        primary_key=True,
    ),
    Column("state", String(16), nullable=False),
    Column("backup_verified", Boolean, nullable=False, server_default=text("0")),
    Column("created_at", _DATETIME, nullable=False),
    Column("check_after", _DATETIME),
    Index("ix_wework_automation_delete_check", "check_after"),
    **_MYSQL_OPTIONS,
)
