# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Kubernetes-style CRD models for cloud-native agent management.
"""

from datetime import datetime, timezone

from sqlalchemy import (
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

from .base import Base


class Kind(Base):
    """Unified Kind model for all Kubernetes-style resources."""

    __tablename__ = "kinds"
    # Generated keys serve Ghost reference queries. Ordinary Kind reads and
    # writes also run against earlier schema revisions during recovery.
    __mapper_args__ = {
        "exclude_properties": ("referenced_ghost_name", "referenced_ghost_namespace")
    }

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, nullable=False)
    kind = Column(String(50), nullable=False, index=True)
    name = Column(String(100), nullable=False)
    namespace = Column(String(100), nullable=False, default="default")
    json = Column(JSON, nullable=False)
    referenced_ghost_name = Column(
        String(101),
        Computed(
            "SUBSTR(CASE WHEN kind = 'Bot' "
            "AND LOWER(JSON_TYPE(json -> '$.spec.ghostRef.name')) IN ('string', 'text') "
            "THEN json ->> '$.spec.ghostRef.name' WHEN kind = 'Ghost' "
            "AND LOWER(JSON_TYPE(json -> '$.spec.baseGhostRef.name')) IN ('string', 'text') "
            "THEN json ->> '$.spec.baseGhostRef.name' END, 1, 101)"
        ),
    )
    referenced_ghost_namespace = Column(
        String(101),
        Computed(
            "SUBSTR(COALESCE(CASE kind "
            "WHEN 'Bot' THEN json ->> '$.spec.ghostRef.namespace' "
            "WHEN 'Ghost' THEN json ->> '$.spec.baseGhostRef.namespace' "
            "END, 'default'), 1, 101)"
        ),
    )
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
        # Composite index for user's own resources query:
        # SELECT * FROM kinds WHERE user_id=? AND kind=? AND namespace=? AND is_active=1
        Index(
            "ix_kinds_user_kind_ns_active", "user_id", "kind", "namespace", "is_active"
        ),
        # Composite index for group resources query:
        # SELECT * FROM kinds WHERE kind=? AND namespace=? AND is_active=1
        Index("ix_kinds_kind_ns_active", "kind", "namespace", "is_active"),
        Index(
            "ix_kinds_ghost_reference",
            "kind",
            "referenced_ghost_name",
            "referenced_ghost_namespace",
        ),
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
