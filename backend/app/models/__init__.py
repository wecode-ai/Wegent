# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Register ORM mappings used by knowledge services and their test fixtures."""

from app.models.api_key import APIKey
from app.models.dingtalk_doc import DingtalkSyncedNode
from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument, KnowledgeDocumentExternalSource
from app.models.knowledge_artifact import KnowledgeArtifactRecord
from app.models.namespace import Namespace
from app.models.resource_member import MemberStatus, ResourceMember, ResourceRole
from app.models.share_link import ResourceType, ShareLink
from app.models.subscription import BackgroundExecution
from app.models.subtask import Subtask
from app.models.subtask_context import SubtaskContext
from app.models.system_config import SystemConfig
from app.models.task import TaskResource
from app.models.user import User
from app.models.wiki import WikiContent, WikiGeneration, WikiProject

__all__ = [
    "APIKey",
    "DingtalkSyncedNode",
    "Kind",
    "KnowledgeDocument",
    "KnowledgeDocumentExternalSource",
    "KnowledgeArtifactRecord",
    "Namespace",
    "MemberStatus",
    "ResourceMember",
    "ResourceRole",
    "ResourceType",
    "ShareLink",
    "BackgroundExecution",
    "Subtask",
    "SubtaskContext",
    "SystemConfig",
    "TaskResource",
    "User",
    "WikiContent",
    "WikiGeneration",
    "WikiProject",
]
