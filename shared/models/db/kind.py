# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Kubernetes-style CRD models for cloud-native agent management.
"""

from datetime import datetime, timezone

from sqlalchemy import (
    BINARY,
    JSON,
    Boolean,
    Column,
    Computed,
    DateTime,
    Index,
    Integer,
    String,
    func,
)
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.sql.expression import ColumnElement

from .base import Base


class _PluginAuthTargetHash(ColumnElement):
    """An internal MySQL lookup key; SQLite retains ordinary Kind behavior."""

    inherit_cache = True
    type = BINARY(32)


@compiles(_PluginAuthTargetHash)
def _compile_plugin_auth_target_hash(element, compiler, **kwargs) -> str:
    return "NULL"


@compiles(_PluginAuthTargetHash, "mysql")
def _compile_mysql_plugin_auth_target_hash(element, compiler, **kwargs) -> str:
    return (
        "CASE WHEN kind=_utf8mb4'ConnectorConnection' "
        "AND namespace=_utf8mb4'plugin-auth' THEN CAST(UNHEX(SHA2(CAST(JSON_ARRAY("
        "JSON_EXTRACT(json,_utf8mb4'$.spec.sourceIdentity'),"
        "JSON_EXTRACT(json,_utf8mb4'$.spec.connectorSlug')) "
        "AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32)) ELSE NULL END"
    )


class Kind(Base):
    """Unified Kind model for all Kubernetes-style resources."""

    __tablename__ = "kinds"
    __mapper_args__ = {"exclude_properties": ["plugin_auth_target_hash"]}

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, nullable=False)
    kind = Column(String(50), nullable=False, index=True)
    name = Column(String(100), nullable=False)
    namespace = Column(String(100), nullable=False, default="default")
    json = Column(JSON, nullable=False)
    is_active = Column(Boolean, default=True)
    # Use the database clock (NOW() evaluated in the session time zone) so
    # kinds stay on the same basis as other tables instead of a hardcoded UTC.
    created_at = Column(DateTime, default=func.now())
    updated_at = Column(
        DateTime,
        default=func.now(),
        onupdate=func.now(),
    )

    __table_args__ = (
        # Table metadata owns fresh-schema DDL without exposing an ORM attribute.
        Column(
            "plugin_auth_target_hash",
            BINARY(32),
            Computed(_PluginAuthTargetHash(), persisted=False),
        ),
        Index(
            "idx_plugin_auth_target",
            "user_id",
            "plugin_auth_target_hash",
            "is_active",
        ).ddl_if(dialect="mysql"),
        # Composite index for user's own resources query:
        # SELECT * FROM kinds WHERE user_id=? AND kind=? AND namespace=? AND is_active=1
        Index(
            "ix_kinds_user_kind_ns_active", "user_id", "kind", "namespace", "is_active"
        ),
        # Composite index for group resources query:
        # SELECT * FROM kinds WHERE kind=? AND namespace=? AND is_active=1
        Index("ix_kinds_kind_ns_active", "kind", "namespace", "is_active"),
        # Exact resource-name lookups across users, including admin device APIs.
        Index(
            "idx_kinds_name_kind_ns_active", "name", "kind", "namespace", "is_active"
        ),
        {
            "sqlite_autoincrement": True,
            "mysql_engine": "InnoDB",
            "mysql_charset": "utf8mb4",
            "mysql_collate": "utf8mb4_unicode_ci",
        },
    )
