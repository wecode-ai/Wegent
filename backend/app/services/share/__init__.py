# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Share services package for unified resource sharing.

Provides base share service and resource-specific implementations.
"""

from app.services.external_entity_resolver import register_entity_resolver
from app.services.share.base_service import UnifiedShareService
from app.services.share.knowledge_share_service import (
    KnowledgeShareService,
    knowledge_share_service,
)
from app.services.share.namespace_entity_resolver import (
    NamespaceEntityResolver,
)

# Register the namespace entity resolver for open-source group-level permissions
register_entity_resolver("namespace", NamespaceEntityResolver)

__all__ = [
    "UnifiedShareService",
    "KnowledgeShareService",
    "knowledge_share_service",
]
