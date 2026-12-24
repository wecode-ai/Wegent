# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for MCP server routing and URL configuration."""

from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import ANY, AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient
from starlette.applications import Starlette
from starlette.responses import JSONResponse, PlainTextResponse
from starlette.routing import Route

from app.core.config import settings
from app.core.rate_limit import ExternalMcpRateLimitStatus
from app.main import create_app
from app.mcp_server import server as mcp_server_module
from app.mcp_server.server import (
    MCP_APP_SPECS,
    ExternalKnowledgeUser,
    _build_external_knowledge_mcp_app,
    _create_knowledge_mcp_app,
    _default_external_auth_handler,
    external_knowledge_mcp_server,
    get_mcp_knowledge_config,
    get_mcp_lifespan_servers,
    knowledge_mcp_server,
    set_external_knowledge_auth_handler,
)
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.models.subtask_context import ContextType, SubtaskContext
from app.services.context.context_service import context_service
from app.services.knowledge.external_document_access import (
    DOWNLOAD_TOKEN_HEADER,
    create_document_download_token,
)


class NonClosingSession:
    def __init__(self, db):
        self._db = db

    def __getattr__(self, name):
        return getattr(self._db, name)

    def close(self):
        pass


@pytest.fixture(autouse=True)
def allow_external_transport_rate_limit():
    with (
        patch(
            "app.mcp_server.external_knowledge_app.check_external_mcp_rate_limit",
            return_value=ExternalMcpRateLimitStatus.ALLOWED,
        ),
        patch(
            "app.mcp_server.external_knowledge_app.check_external_mcp_dimension_rate_limit",
            return_value=ExternalMcpRateLimitStatus.ALLOWED,
        ),
    ):
        yield


async def test_project_group_token_only_reads_task_bound_knowledge(
    test_db, test_user, monkeypatch
):
    import json
    from contextlib import nullcontext

    from app.mcp_server.auth import (
        authenticate_mcp_token,
        create_task_token,
        verify_task_token,
    )
    from app.mcp_server.context import (
        MCPRequestContext,
        reset_mcp_context,
        set_mcp_context,
    )
    from app.mcp_server.tools import knowledge
    from app.models.task import TaskResource
    from tests.mcp_server.test_knowledge_external import _create_kb

    for kb_id, name in [(21, "Assigned"), (22, "Private")]:
        _create_kb(test_db, kb_id, test_user.id, name, datetime(2026, 1, 1))
    task = TaskResource(
        user_id=test_user.id,
        kind="Task",
        name="project-group",
        json={
            "metadata": {
                "labels": {"source": "project_automation", "dispatchRole": "executor"}
            },
            "spec": {"knowledgeBaseRefs": [{"id": 21}]},
        },
    )
    test_db.add(task)
    test_db.flush()
    token = create_task_token(task.id, 1, test_user.id, test_user.user_name)

    def task_snapshot(task_id, scope, *, user_id=None):
        assert task_id == task.id
        assert (scope, user_id) in {("owned", test_user.id), ("regular", None)}
        return task.json

    def task_defaults(task_id, user_id):
        assert (task_id, user_id) == (task.id, test_user.id)
        return [ref["id"] for ref in task.json["spec"]["knowledgeBaseRefs"]]

    monkeypatch.setattr("app.ipc.tasks.snapshot", task_snapshot)
    monkeypatch.setattr("app.ipc.tasks.default_ids", task_defaults)
    signed = verify_task_token(token)
    auth = authenticate_mcp_token(token)
    monkeypatch.setattr("app.db.session.SessionLocal", lambda: nullcontext(test_db))
    monkeypatch.setattr(knowledge, "SessionLocal", lambda: NonClosingSession(test_db))
    context = set_mcp_context(MCPRequestContext(auth, "", "knowledge"))
    try:
        mcp_server_module.ensure_knowledge_tools_registered()
        knowledge_tools = mcp_server_module.knowledge_mcp_server._tool_manager
        catalog = json.loads(
            await knowledge_tools.call_tool("wegent_kb_list_knowledge_bases", {})
        )
        assert [kb["id"] for kb in catalog["items"]] == [21]
        for kb_id, allowed in [(21, True), (22, False)]:
            documents = json.loads(
                await knowledge_tools.call_tool(
                    "wegent_kb_list_documents", {"knowledge_base_id": kb_id}
                )
            )
            assert ("error" not in documents) is allowed
    finally:
        reset_mcp_context(context)


def _create_external_document_with_attachment(
    test_db,
    test_user,
    *,
    knowledge_base_id: int = 31,
    file_name: str = "report.pdf",
    mime_type: str = "application/pdf",
    file_extension: str = ".pdf",
    storage_key: str = "attachments/report.pdf",
):
    attachment = SubtaskContext(
        subtask_id=0,
        user_id=test_user.id,
        context_type=ContextType.ATTACHMENT.value,
        name=file_name,
        status="ready",
        binary_data=b"",
        image_base64="",
        extracted_text="report",
        text_length=6,
        type_data={
            "original_filename": file_name,
            "file_extension": file_extension,
            "file_size": 11,
            "mime_type": mime_type,
            "storage_backend": "mysql",
            "storage_key": storage_key,
        },
    )
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=knowledge_base_id,
        attachment_id=attachment.id,
        name=file_name,
        file_extension=file_extension.lstrip("."),
        file_size=11,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
    )
    test_db.add(document)
    test_db.commit()
    return document


def test_default_external_knowledge_auth_uses_api_key_owner(
    test_api_key,
    test_db,
    test_user,
):
    raw_key, api_key_record = test_api_key
    original_last_used = datetime(2026, 1, 1, 8, 0, 0)
    api_key_record.last_used_at = original_last_used
    test_db.commit()
    request = mcp_server_module.Request(
        {
            "type": "http",
            "headers": [(b"x-user-name", b"mallory")],
        }
    )

    with patch("app.db.session.SessionLocal", return_value=NonClosingSession(test_db)):
        user = _default_external_auth_handler(raw_key, request)

    test_db.refresh(api_key_record)
    assert user == ExternalKnowledgeUser(
        id=test_user.id,
        user_name=test_user.user_name,
        document_download_exempt=True,
    )
    assert api_key_record.last_used_at == original_last_used


def test_external_knowledge_mcp_rejects_missing_authentication():
    fake_streamable_app = Starlette(
        routes=[Route("/", lambda request: PlainTextResponse("ok"), methods=["GET"])]
    )

    with patch.object(
        external_knowledge_mcp_server,
        "streamable_http_app",
        return_value=fake_streamable_app,
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)
        response = client.get("/sse")

    assert response.status_code == 401
    assert response.json() == {
        "error": "Authentication required",
        "code": "unauthorized",
    }


def test_external_knowledge_mcp_transport_is_rate_limited():
    fake_streamable_app = Starlette(
        routes=[Route("/", lambda request: PlainTextResponse("ok"), methods=["GET"])]
    )

    with (
        patch.object(settings, "EXTERNAL_KNOWLEDGE_MCP_RATE_LIMIT_ENABLED", True),
        patch(
            "app.mcp_server.external_knowledge_app.check_external_mcp_rate_limit",
            side_effect=[
                ExternalMcpRateLimitStatus.ALLOWED,
                ExternalMcpRateLimitStatus.LIMITED,
            ],
        ) as rate_limit_check,
        patch(
            "app.mcp_server.external_knowledge_app.external_mcp_rate_limit_retry_after",
            return_value=37,
        ),
        patch.object(
            external_knowledge_mcp_server,
            "streamable_http_app",
            return_value=fake_streamable_app,
        ),
        patch(
            "app.mcp_server.server._external_auth_handler",
            return_value=ExternalKnowledgeUser(id=7, user_name="alice"),
        ),
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)

        first_response = client.get("/sse", headers={"Authorization": "Bearer wg-test"})
        second_response = client.get(
            "/sse", headers={"Authorization": "Bearer wg-test"}
        )

    assert first_response.status_code == 200
    assert second_response.status_code == 429
    assert second_response.json() == {
        "error": "Rate limit exceeded",
        "code": "rate_limited",
    }
    assert second_response.headers["retry-after"] == "37"
    assert rate_limit_check.call_count == 2


def test_external_knowledge_document_file_downloads_with_short_lived_token(
    test_db,
    test_user,
):
    document = _create_external_document_with_attachment(test_db, test_user)
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=document.id,
        disposition="inline",
    )

    with (
        patch("app.db.session.SessionLocal", return_value=NonClosingSession(test_db)),
        patch(
            "app.services.knowledge.external_document_access.KnowledgeService.get_knowledge_base",
            return_value=(
                SimpleNamespace(json={"spec": {}}, namespace="default"),
                True,
            ),
        ),
        patch.object(
            context_service, "get_attachment_binary_data", return_value=b"%PDF bytes"
        ),
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)
        response = client.get(
            f"/documents/{document.id}/file",
            headers={DOWNLOAD_TOKEN_HEADER: token},
        )

    assert response.status_code == 200
    assert response.content == b"%PDF bytes"
    assert response.headers["content-type"] == "application/pdf"
    assert response.headers["content-disposition"].startswith("inline;")
    assert response.headers["x-content-type-options"] == "nosniff"


def test_external_knowledge_document_file_rejects_expired_download_token(
    test_user,
):
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=1,
        disposition="inline",
        expires_seconds=-1,
    )
    app = _build_external_knowledge_mcp_app()
    client = TestClient(app)

    response = client.get(
        "/documents/1/file",
        headers={DOWNLOAD_TOKEN_HEADER: token},
    )

    assert response.status_code == 401
    assert response.json() == {
        "error": "Invalid or expired download token",
        "code": "unauthorized",
    }


def test_external_knowledge_document_file_rejects_tampered_download_token(
    test_user,
):
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=1,
        disposition="inline",
    )
    app = _build_external_knowledge_mcp_app()
    client = TestClient(app)

    response = client.get(
        "/documents/1/file",
        headers={DOWNLOAD_TOKEN_HEADER: f"{token}x"},
    )

    assert response.status_code == 401
    assert response.json() == {
        "error": "Invalid or expired download token",
        "code": "unauthorized",
    }


def test_external_knowledge_document_file_rechecks_permission_after_token_issue(
    test_db,
    test_user,
):
    document = _create_external_document_with_attachment(test_db, test_user)
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=document.id,
        disposition="inline",
    )

    with (
        patch("app.db.session.SessionLocal", return_value=NonClosingSession(test_db)),
        patch(
            "app.services.knowledge.external_document_access.KnowledgeService.get_knowledge_base",
            return_value=(object(), False),
        ),
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)
        response = client.get(
            f"/documents/{document.id}/file",
            headers={DOWNLOAD_TOKEN_HEADER: token},
        )

    assert response.status_code == 403
    assert response.json() == {
        "error": "Access denied to this document",
        "code": "forbidden",
    }


def test_external_knowledge_document_file_reports_missing_binary_after_token_issue(
    test_db,
    test_user,
):
    document = _create_external_document_with_attachment(test_db, test_user)
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=document.id,
        disposition="inline",
    )

    with (
        patch("app.db.session.SessionLocal", return_value=NonClosingSession(test_db)),
        patch(
            "app.services.knowledge.external_document_access.KnowledgeService.get_knowledge_base",
            return_value=(
                SimpleNamespace(json={"spec": {}}, namespace="default"),
                True,
            ),
        ),
        patch.object(context_service, "get_attachment_binary_data", return_value=None),
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)
        response = client.get(
            f"/documents/{document.id}/file",
            headers={DOWNLOAD_TOKEN_HEADER: token},
        )

    assert response.status_code == 404
    assert response.json() == {
        "error": "Document file is unavailable",
        "code": "file_unavailable",
    }


def test_external_knowledge_document_file_rejects_inline_for_non_previewable_file(
    test_db,
    test_user,
):
    document = _create_external_document_with_attachment(
        test_db,
        test_user,
        file_name="archive.zip",
        mime_type="application/zip",
        file_extension=".zip",
        storage_key="attachments/archive.zip",
    )
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=document.id,
        disposition="inline",
    )

    with (
        patch("app.db.session.SessionLocal", return_value=NonClosingSession(test_db)),
        patch(
            "app.services.knowledge.external_document_access.KnowledgeService.get_knowledge_base",
            return_value=(
                SimpleNamespace(json={"spec": {}}, namespace="default"),
                True,
            ),
        ),
    ):
        app = _build_external_knowledge_mcp_app()
        client = TestClient(app)
        response = client.get(
            f"/documents/{document.id}/file",
            headers={DOWNLOAD_TOKEN_HEADER: token},
        )

    assert response.status_code == 415
    assert response.json() == {
        "error": "Document file is not previewable",
        "code": "unsupported_media_type",
    }


def test_external_knowledge_document_file_rejects_missing_download_token():
    app = _build_external_knowledge_mcp_app()
    client = TestClient(app)

    response = client.get("/documents/1/file")

    assert response.status_code == 401
    assert response.json() == {
        "error": "Invalid or expired download token",
        "code": "unauthorized",
    }


def test_external_knowledge_document_file_rejects_token_document_mismatch(test_user):
    token = create_document_download_token(
        user_id=test_user.id,
        document_id=2,
        disposition="inline",
    )
    app = _build_external_knowledge_mcp_app()
    client = TestClient(app)

    response = client.get(
        "/documents/1/file",
        headers={DOWNLOAD_TOKEN_HEADER: token},
    )

    assert response.status_code == 401
    assert response.json() == {
        "error": "Invalid or expired download token",
        "code": "unauthorized",
    }
