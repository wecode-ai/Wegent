# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Node-based imports through the Knowledge MCP public tool."""

import asyncio
import json
import threading
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager, nullcontext
from types import SimpleNamespace
from typing import Any, AsyncIterator
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.orm import Session, sessionmaker

from app.mcp_server.auth import TaskTokenInfo
from app.mcp_server.tools import knowledge
from app.models.dingtalk_doc import DingtalkSyncedNode
from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.models.user import User
from app.schemas.knowledge import KnowledgeBaseCreate, KnowledgeFolderCreate
from app.services.knowledge.external_document_providers import (
    DingTalkExternalDocumentProvider,
)
from app.services.knowledge.folder_service import KnowledgeFolderService
from app.services.knowledge.knowledge_service import KnowledgeService

ImportTool = Callable[..., Awaitable[dict[str, Any]]]


@pytest.fixture
def live_docs(monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    info = {
        "success": True,
        "name": "Live document",
        "nodeType": "file",
        "contentType": "ALIDOC",
        "extension": "adoc",
        "updateTime": 1800000001,
    }
    session = SimpleNamespace(users=[], info=info)

    async def call_tool(name: str, arguments: dict[str, Any]) -> SimpleNamespace:
        assert name in {"get_document_info", "get_document_content"}
        return SimpleNamespace(
            isError=False,
            content=[
                SimpleNamespace(
                    type="text",
                    text=json.dumps(
                        session.info
                        if name == "get_document_info"
                        else {"success": True, "markdown": "# Unsynced content"}
                    ),
                )
            ],
        )

    session.call_tool = AsyncMock(side_effect=call_tool)

    @asynccontextmanager
    async def open_session(
        db: Session, user: User, service_id: str
    ) -> AsyncIterator[SimpleNamespace]:
        session.users.append(user.id)
        yield session

    monkeypatch.setattr(
        "app.services.knowledge.external_document_providers.open_dingtalk_session",
        open_session,
    )
    return session


@pytest.fixture
def import_tool(
    test_db: Session, test_user: User, monkeypatch: pytest.MonkeyPatch
) -> ImportTool:
    monkeypatch.setattr(knowledge, "SessionLocal", lambda: nullcontext(test_db))
    token = TaskTokenInfo(
        task_id=1, subtask_id=1, user_id=test_user.id, user_name=test_user.user_name
    )

    async def invoke(
        kb_id: int, node_id: str = "unsynced-node", folder_id: int = 0
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            knowledge.import_dingtalk_document, token, kb_id, node_id, folder_id
        )

    return invoke


async def test_unsynced_document_body_uses_live_metadata(
    test_db: Session, test_user: User, live_docs: SimpleNamespace
) -> None:
    content = await DingTalkExternalDocumentProvider().fetch_content(
        test_db, test_user, "unsynced-node"
    )

    assert content.name == "Live document"
    assert content.content == b"# Unsynced content"
    assert content.metadata["resource_id"] == "unsynced-node"
    assert content.metadata["source_update_time"] == 1800000001
    assert test_db.query(DingtalkSyncedNode).count() == 0
    assert [call.args[0] for call in live_docs.call_tool.await_args_list] == [
        "get_document_info",
        "get_document_content",
    ]


@pytest.mark.parametrize(
    "info",
    [
        {"nodeType": "folder"},
        {"extension": "zip"},
        {"extension": "able"},
        {"extension": "axls"},
        {"name": " "},
        {"success": False, "errorCode": "invalidRequest.resource.notFound"},
        {"success": False, "errorCode": "permissionDenied"},
    ],
)
async def test_invalid_live_metadata_creates_no_placeholder(
    test_db: Session,
    test_user: User,
    live_docs: SimpleNamespace,
    import_tool: ImportTool,
    dispatched: list[int],
    info: dict[str, Any],
) -> None:
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Rejected metadata")
    )
    live_docs.info.update(info)

    result = await import_tool(kb_id)

    assert result["error"]
    assert test_db.query(KnowledgeDocument).count() == 0
    assert test_db.query(DingtalkSyncedNode).count() == 0
    assert dispatched == []


@pytest.mark.parametrize("node_id", ["", " ", "node/name", "node?query", "x" * 256])
async def test_invalid_node_id_rejected_without_mcp_call(
    test_db: Session,
    test_user: User,
    live_docs: SimpleNamespace,
    import_tool: ImportTool,
    node_id: str,
) -> None:
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Invalid ID")
    )

    result = await import_tool(kb_id, node_id)

    assert result["error"]
    live_docs.call_tool.assert_not_awaited()
    assert test_db.query(KnowledgeDocument).count() == 0


async def test_permission_denial_precedes_source_read(
    test_db: Session,
    test_user: User,
    live_docs: SimpleNamespace,
    import_tool: ImportTool,
) -> None:
    owner = User(user_name="private-kb-owner", password_hash="unused-test-hash")
    test_db.add(owner)
    test_db.flush()
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, owner.id, KnowledgeBaseCreate(name="Private KB")
    )

    result = await import_tool(kb_id)

    assert result["error"]
    live_docs.call_tool.assert_not_awaited()
    assert test_db.query(KnowledgeDocument).count() == 0


async def test_invalid_folder_precedes_source_read(
    test_db: Session,
    test_user: User,
    live_docs: SimpleNamespace,
    import_tool: ImportTool,
) -> None:
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Invalid folder")
    )
    other_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Other KB")
    )
    folder = KnowledgeFolderService.create_folder(
        test_db, other_id, test_user.id, KnowledgeFolderCreate(name="Other folder")
    )

    result = await import_tool(kb_id, folder_id=folder.id)

    assert result["error"]
    live_docs.call_tool.assert_not_awaited()
    assert test_db.query(KnowledgeDocument).count() == 0


@pytest.mark.parametrize("auth_mode", ["missing", "oauth"])
async def test_unconfigured_or_unauthorized_docs_leaves_no_document(
    test_db: Session,
    test_user: User,
    import_tool: ImportTool,
    dispatched: list[int],
    auth_mode: str,
) -> None:
    if auth_mode == "oauth":
        from app.services.user_mcp_service import user_mcp_service

        preferences = user_mcp_service.set_provider_service_config(
            test_user.preferences,
            provider_id="dingtalk",
            service_id="docs",
            enabled=True,
            url="https://mcp.example.test/docs",
            auth_mode="oauth",
        )
        test_user.preferences = user_mcp_service.dump_preferences(preferences)
        test_db.commit()
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Missing authorization")
    )

    result = await import_tool(kb_id)

    assert result["error"]
    assert test_db.query(KnowledgeDocument).count() == 0
    assert dispatched == []


async def test_inactive_original_importer_cannot_be_replaced_by_caller(
    test_db: Session,
    test_user: User,
    live_docs: SimpleNamespace,
    import_tool: ImportTool,
    dispatched: list[int],
) -> None:
    kb_id = KnowledgeService.create_knowledge_base(
        test_db, test_user.id, KnowledgeBaseCreate(name="Unavailable importer")
    )
    created = await import_tool(kb_id)
    original = User(
        user_name="inactive-importer", password_hash="unused-test-hash", is_active=False
    )
    test_db.add(original)
    test_db.flush()
    document = test_db.get(KnowledgeDocument, created["id"])
    document.user_id = original.id
    document.index_status = DocumentIndexStatus.SUCCESS
    test_db.commit()

    result = await import_tool(kb_id)

    assert result["error"] == "The original importer is unavailable"
    assert live_docs.users == [test_user.id]
    assert dispatched == [document.id]
    assert document.user_id == original.id
    assert document.index_status == DocumentIndexStatus.SUCCESS
