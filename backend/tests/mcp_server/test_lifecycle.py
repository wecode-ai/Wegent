# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""ASGI lifecycle contracts for mounted streamable HTTP MCP servers."""

import json
import uuid
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session, sessionmaker

from app.core.config import settings
from app.mcp_server.server import (
    MCP_APP_SPECS,
    mcp_session_managers_lifespan,
    register_mcp_apps,
)
from app.mcp_server.tools import wework_space
from app.models.delivery import CloudProject, LoopItem
from app.models.kind import Kind
from app.models.user import User
from tests.utils.collaboration import authorize_project

MCP_HEADERS = {
    "Accept": "application/json, text/event-stream",
    "Content-Type": "application/json",
}


def _rpc(
    client: TestClient,
    *,
    request_id: int,
    path: str,
    method: str,
    params: dict[str, object],
    token: str | None = None,
    extra_headers: dict[str, str] | None = None,
) -> dict[str, object]:
    """Send one MCP JSON-RPC request and require a successful HTTP response."""
    headers = {**MCP_HEADERS, **(extra_headers or {})}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    response = client.post(
        path,
        headers=headers,
        json={
            "jsonrpc": "2.0",
            "id": request_id,
            "method": method,
            "params": params,
        },
    )
    assert response.status_code == 200
    return response.json()


def _create_project(db: Session, user: User) -> CloudProject:
    public_id = str(uuid.uuid4())
    project = CloudProject(
        public_id=public_id,
        project_key=f"LIFE{uuid.uuid4().hex[:6].upper()}",
        name="Lifecycle board",
        description="",
        created_by_user_id=user.id,
        storage_prefix=f"projects/{public_id}",
        metadata_json={"task_provider": "local"},
    )
    authorize_project(db, project)
    db.add(project)
    db.commit()
    db.refresh(project)
    return project


def test_mounted_wework_space_streamable_http_uses_parent_asgi_lifespan(
    test_db: Session,
    test_user: User,
    test_task_token: str,
    monkeypatch,
) -> None:
    """Mount MCP apps with their shared ASGI lifecycle and exercise transports."""
    project = _create_project(test_db, test_user)
    tool_session_factory = sessionmaker(bind=test_db.get_bind())
    monkeypatch.setattr(wework_space, "SessionLocal", tool_session_factory)
    monkeypatch.setattr(settings, "EXTERNAL_KNOWLEDGE_MCP_ENABLED", False)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        async with mcp_session_managers_lifespan():
            yield

    app = FastAPI(lifespan=lifespan)
    register_mcp_apps(app)
    register_mcp_apps(app, "/api")

    with TestClient(app) as client:
        for request_id, spec in enumerate(MCP_APP_SPECS, start=1):
            transport_path = (
                spec.mount_path
                if spec.transport_path == "/"
                else f"{spec.mount_path}{spec.transport_path}"
            )
            initialized = _rpc(
                client,
                request_id=request_id,
                path=transport_path,
                method="initialize",
                params={
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": {"name": "lifecycle-test", "version": "1"},
                },
                token=test_task_token,
            )
            assert initialized["result"]["serverInfo"]["name"] == spec.service_name

        for name in ("interactive-form-question", "subscription"):
            path = f"/mcp/{name}/sse"
            tools = _rpc(
                client,
                request_id=30,
                path=path,
                method="tools/list",
                params={},
            )["result"]["tools"]
            assert tools
            if name == "interactive-form-question":
                assert {tool["name"] for tool in tools} == {"interactive_form_question"}
            api_response = client.post(
                f"/api{path}",
                headers=MCP_HEADERS,
                json={"jsonrpc": "2.0", "id": 31, "method": "tools/list"},
            )
            if name == "subscription":
                assert api_response.status_code == 200
                assert api_response.json()["result"]["tools"] == tools
                assert {tool["name"] for tool in tools} == {
                    "preview_subscription",
                    "create_subscription",
                    "list_subscriptions",
                    "get_subscription",
                }
                for tool in tools:
                    arguments = {
                        "display_name": "Authentication regression",
                        "trigger_type": "one_time",
                        "prompt_template": "Reminder",
                    }
                    if tool["name"] == "create_subscription":
                        arguments["preview_id"] = "unused-unauthenticated-preview"
                    elif tool["name"] == "list_subscriptions":
                        arguments = {}
                    elif tool["name"] == "get_subscription":
                        arguments = {"subscription_id": 1}
                    result = _rpc(
                        client,
                        request_id=32,
                        path=f"/api{path}",
                        method="tools/call",
                        params={"name": tool["name"], "arguments": arguments},
                    )
                    assert json.loads(result["result"]["content"][0]["text"]) == {
                        "error": "Authentication required"
                    }
            else:
                assert api_response.status_code == 405

        listed = _rpc(
            client,
            request_id=20,
            path="/mcp/wework-space/sse",
            method="tools/list",
            params={},
            token=test_task_token,
        )
        unauthenticated = _rpc(
            client,
            request_id=21,
            path="/mcp/wework-space/sse",
            method="tools/call",
            params={
                "name": "list_board_items",
                "arguments": {"space_id": str(project.id)},
            },
        )
        authenticated = _rpc(
            client,
            request_id=22,
            path="/mcp/wework-space/sse",
            method="tools/call",
            params={
                "name": "list_board_items",
                "arguments": {"space_id": str(project.id)},
            },
            token=test_task_token,
        )
        issue = LoopItem(
            id=f"{project.project_key}-1",
            cloud_project_id=str(project.id),
            sequence_number=1,
            title="Automation comment",
            created_by_user_id=test_user.id,
            status="pending",
            priority="medium",
        )
        device = Kind(
            kind="Device",
            name="lifecycle-automation-device",
            namespace="default",
            user_id=test_user.id,
            is_active=True,
            json={"spec": {"deviceType": "local"}},
        )
        test_db.add_all([issue, device])
        test_db.commit()
        marked_comment = _rpc(
            client,
            request_id=23,
            path="/mcp/wework-space/sse",
            method="tools/call",
            params={
                "name": "batch_add_board_item_comments",
                "arguments": {
                    "operation_key": "lifecycle-automation-comment",
                    "items": [
                        {
                            "request_id": "comment",
                            "target": {
                                "space": {
                                    "project_store": "backend",
                                    "space_id": str(project.id),
                                },
                                "item_id": issue.id,
                            },
                            "body": "Feedback",
                        }
                    ],
                },
            },
            token=test_task_token,
            extra_headers={
                "X-Wework-Automation-Device": device.name,
                "X-Wework-Automation-Task": "unbound-runtime-conversation",
            },
        )
        result = json.loads(marked_comment["result"]["content"][0]["text"])
        assert result["counts"]["succeeded"] == 1, result
        assert result["results"][0]["result"]["generation_source"] == "ai"

    assert {tool["name"] for tool in listed["result"]["tools"]} == {
        "get_current_context",
        "submit_workflow_plan",
        "update_issue_status",
        "send_notification",
        "list_spaces",
        "list_space_members",
        "search_space_member_candidates",
        "add_space_member",
        "update_space_member",
        "remove_space_member",
        "create_space",
        "update_space",
        "list_board_items",
        "search_board_items",
        "describe_space_board",
        "aggregate_board_items",
        "batch_get_board_items",
        "batch_list_board_item_comments",
        "batch_get_assignment_candidates",
        "batch_update_board_items",
        "batch_assign_board_items",
        "get_board_operation",
        "batch_add_board_item_comments",
        "batch_create_board_items",
        "create_board_item",
        "get_board_item",
        "get_assignment_candidates",
        "assign_board_item",
        "update_board_item",
        "add_board_item_comment",
        "list_board_item_comments",
        "list_space_files",
        "read_space_file",
        "list_item_attachments",
        "upload_item_attachment",
        "read_item_attachment",
        "delete_item_attachment",
        "create_delivery",
        "upload_delivery_asset",
        "list_deliveries",
        "read_delivery",
        "download_delivery_asset",
        "finalize_delivery",
        "discard_delivery_draft",
        "reorder_board_items",
    }
    unauthenticated_text = unauthenticated["result"]["content"][0]["text"]
    authenticated_text = authenticated["result"]["content"][0]["text"]
    assert json.loads(unauthenticated_text) == {"error": "Authentication required"}
    assert json.loads(authenticated_text) == []
