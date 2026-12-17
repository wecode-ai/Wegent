# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Fresh database schema for the Rust-owned project workbench service."""

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    Column,
    DateTime,
    Index,
    Integer,
    LargeBinary,
    String,
    Table,
    UniqueConstraint,
)
from sqlalchemy.dialects import mysql

from app.db.base import Base
from app.models.smart_app_marketplace import _AuditTimestampDefault


def _table(name: str, *columns: object) -> Table:
    return Table(
        f"project_workbench_{name}",
        Base.metadata,
        *columns,
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_bin",
    )


def _created_at() -> Column:
    return Column(
        "created_at",
        DateTime().with_variant(mysql.DATETIME(fsp=6), "mysql"),
        server_default=_AuditTimestampDefault(),
    )


def _id() -> Column:
    return Column("id", String(64), primary_key=True)


def _revision() -> Column:
    return Column("revision", BigInteger, nullable=False, server_default="1")


releases = _table(
    "releases",
    _id(),
    Column("app_id", BigInteger, nullable=False),
    Column("version", String(64), nullable=False),
    Column("manifest", JSON, nullable=False),
    Column("digest", String(64), nullable=False),
    Column("scan_status", String(16), nullable=False),
    Column("scan_report", JSON, nullable=False),
    Column("withdrawn", Boolean, nullable=False, server_default="0"),
    _created_at(),
    UniqueConstraint("app_id", "version"),
    Index("ix_workbench_release_page", "app_id", "withdrawn", "version"),
)
assets = _table(
    "assets",
    Column("release_id", String(64), primary_key=True),
    Column("path", String(255), primary_key=True),
    Column(
        "content", LargeBinary().with_variant(mysql.LONGBLOB(), "mysql"), nullable=False
    ),
)
grants = _table(
    "grants",
    Column("project_id", BigInteger, primary_key=True),
    Column("app_id", BigInteger, primary_key=True),
    Column("enabled", Boolean, nullable=False),
    _revision(),
    Index("ix_workbench_grants", "project_id", "enabled", "app_id"),
)
preferences = _table(
    "preferences",
    Column("project_id", BigInteger, primary_key=True, autoincrement=False),
    Column("default_id", String(64), index=True),
)
installations = _table(
    "installations",
    _id(),
    Column("project_id", BigInteger, nullable=False),
    Column("app_id", BigInteger, nullable=False),
    Column("release_id", String(64), nullable=False, index=True),
    Column("config", JSON, nullable=False),
    Column("previous_config", JSON),
    Column("previous_release_id", String(64)),
    Column("enabled", Boolean, nullable=False, server_default="1"),
    Column("archived", Boolean, nullable=False, server_default="0"),
    _revision(),
    Column("position", BigInteger, nullable=False, server_default="0"),
    Index("ix_workbench_order", "project_id", "archived", "position", "id"),
    Index("ix_workbench_app", "project_id", "app_id"),
)
sessions = _table(
    "sessions",
    _id(),
    Column("ticket", String(64), nullable=False, unique=True),
    Column("issue_id", String(64)),
    Column("installation_id", String(64), nullable=False, index=True),
    Column("user_id", Integer, nullable=False),
    _revision(),
    Column("grant_revision", BigInteger, nullable=False),
    Column("expires_at", BigInteger, nullable=False, index=True),
)
data = _table(
    "data",
    Column("installation_id", String(64), primary_key=True),
    Column("subject", String(90), primary_key=True),
    Column("collection", String(100), primary_key=True),
    Column("item_key", String(255), primary_key=True),
    Column("payload", JSON, nullable=False),
    _revision(),
)
links = _table(
    "links",
    _id(),
    Column("project_id", BigInteger, nullable=False),
    Column("installation_id", String(64), nullable=False),
    Column("issue_id", String(64), nullable=False),
    Column("resource_type", String(64), nullable=False),
    Column("resource_id", String(255), nullable=False),
    Column("resource_json", JSON, nullable=False),
    UniqueConstraint("installation_id", "issue_id", "resource_type", "resource_id"),
    Index("ix_workbench_resource", "installation_id", "resource_type", "resource_id"),
    Index("ix_workbench_issue", "project_id", "issue_id"),
)
audit = _table(
    "audit",
    Column("id", BigInteger().with_variant(Integer(), "sqlite"), primary_key=True),
    Column("project_id", BigInteger, nullable=False),
    Column("user_id", Integer, nullable=False),
    Column("event_type", String(64), nullable=False),
    Column("target_id", String(64)),
    _created_at(),
    Index("ix_workbench_audit", "project_id", "id"),
)

operations = _table(
    "operations",
    Column("installation_id", String(64), primary_key=True),
    Column("user_id", BigInteger, primary_key=True),
    Column("operation_key", String(64), primary_key=True),
    Column("digest", String(64), nullable=False),
    Column("status", String(16), nullable=False),
    Column("updated_at", BigInteger, nullable=False),
)
actions = _table(
    "actions",
    _id(),
    Column("installation_id", String(64), nullable=False, index=True),
    Column("user_id", Integer, nullable=False),
    Column("project_id", BigInteger, nullable=False),
    Column("revision", BigInteger, nullable=False),
    Column("grant_revision", BigInteger, nullable=False),
    Column("payload", JSON, nullable=False),
    Column("status", String(32), nullable=False, server_default="pending"),
    _created_at(),
    Index("ix_workbench_pending", "status", "created_at", "id"),
)
