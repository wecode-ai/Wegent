# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Check Python handlers and the migration gateway fallback contract."""

from importlib import import_module
from pathlib import Path

import pytest
from fastapi.routing import APIRoute

from app.api.api import api_router

ROOT = Path(__file__).resolve().parents[4]


def _canonical_route_path(path: str) -> str:
    """Normalize Rust and FastAPI path parameters for ownership checks."""

    return "/".join(_canonical_route_segment(segment) for segment in path.split("/"))


def _canonical_route_segment(segment: str) -> str:
    if segment.startswith(":"):
        return "{}"
    if segment.startswith("*"):
        return "{*:path}"
    if segment.startswith("{") and segment.endswith("}"):
        parameter = segment[1:-1]
        return "{*:path}" if parameter.endswith(":path") else "{}"
    return segment


PYTHON_ROUTES = {
    (method, _canonical_route_path(route.path))
    for route in api_router.routes
    if isinstance(route, APIRoute)
    for method in route.methods
}


@pytest.mark.parametrize(
    ("path", "expected"),
    [
        ("/tasks/:task_id", "/tasks/{}"),
        ("/tasks/{id}", "/tasks/{}"),
        ("/tasks/{id:int}", "/tasks/{}"),
        ("/quota/*path", "/quota/{*:path}"),
        ("/quota/{proxy_path:path}", "/quota/{*:path}"),
        ("/models/decisions", "/models/decisions"),
    ],
)
def test_route_path_canonicalization(path: str, expected: str) -> None:
    assert _canonical_route_path(path) == expected


@pytest.mark.parametrize(
    ("module", "names"),
    [
        ("deliveries", ("list_issue_assignments", "list_loop_item_tasks")),
        ("internal.robot_queue", ("emit_runtime_rpc",)),
        ("loop_item_executions", ("execution_statuses",)),
        ("wework_transcripts", ("release_lease_endpoint",)),
        ("groups", ("list_groups",)),
        (
            "adapter.attachments",
            ("upload_attachment", "get_attachment", "download_attachment"),
        ),
        ("cloud_projects", ("list_cloud_project_members",)),
        ("kind.skills", ("list_unified_skills", "UnifiedSkillResponse")),
        ("connector_runtime", ("list_connector_tools",)),
        ("connector_apps", ("refresh_connector_connection",)),
        (
            "internal.workspace_archives",
            ("restore_sandbox_workspace", "SandboxRestoreResponse"),
        ),
        ("projects", ("list_projects",)),
        ("adapter.tasks", ("get_tasks",)),
        ("workspaces", ("list_workspaces",)),
    ],
)
def test_retired_handler_bodies_are_removed(
    module: str, names: tuple[str, ...]
) -> None:
    endpoint = import_module(f"app.api.endpoints.{module}")
    for name in names:
        assert not hasattr(
            endpoint, name
        ), f"Retired Python handler {module}.{name} returned"


def test_url_metadata_cleanup_preserves_shared_ssrf_validation() -> None:
    from app.services import url_metadata

    assert not (ROOT / "backend/app/api/endpoints/utils.py").exists()
    assert not hasattr(url_metadata, "fetch_url_metadata")
    assert callable(url_metadata._validate_url_for_ssrf)


def test_execution_callback_retains_shared_python_implementation() -> None:
    from app.api.endpoints.internal import callback

    assert ("POST", "/internal/callback") not in PYTHON_ROUTES
    assert callable(callback.handle_callback)
    route = next(
        route
        for route in api_router.routes
        if isinstance(route, APIRoute)
        and route.path == "/internal/callback/batch"
        and "POST" in route.methods
    )
    assert route.endpoint is callback.handle_batch_callback
    assert route.response_model is callback.CallbackResponse


@pytest.mark.parametrize(
    ("method", "removed_from_python"),
    [
        ("GET", True),
        ("POST", True),
        ("DELETE", False),
        ("OPTIONS", False),
        ("HEAD", False),
    ],
)
def test_subscription_mcp_python_methods(
    method: str, removed_from_python: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from fastapi import FastAPI

    from app.core.config import settings
    from app.mcp_server.server import register_mcp_apps

    monkeypatch.setattr(settings, "EXTERNAL_KNOWLEDGE_MCP_ENABLED", False)
    app = FastAPI()
    register_mcp_apps(app, "/api")
    mount = next(route for route in app.routes if route.path == "/api/mcp/subscription")
    transport = next(route for route in mount.app.routes if route.path == "/sse")
    assert (method in transport.methods) is not removed_from_python


@pytest.mark.parametrize(
    "path",
    [
        "/knowledge/documents/{document_id}/content",
        "/knowledge/documents",
        "/knowledge-bases/{knowledge_base_id}/document-protection",
        "/knowledge-bases/{knowledge_base_id}/folders",
        "/knowledge-bases/{kb_id}/documents/{doc_id}/detail",
        "/knowledge-bases/{knowledge_base_id}/artifacts",
        "/wiki/connections",
        "/share/KnowledgeBase/{resource_id}/my-permission",
    ],
)
def test_restored_knowledge_routes_have_python_owner(path):
    assert ("GET", _canonical_route_path(path)) in PYTHON_ROUTES


def test_external_knowledge_mount_file_methods():
    from app.mcp_server.external_knowledge_app import build_external_knowledge_mcp_app

    app = build_external_knowledge_mcp_app("/api/mcp/knowledge-external")
    route = next(route for route in app.routes if route.path.endswith("/file"))
    assert route.methods == {"GET", "HEAD"}


@pytest.mark.parametrize("suffix", ["chat-agents", "board-snapshot", "files"])
def test_project_alias_keeps_python_ownership(suffix: str) -> None:
    assert ("GET", "/v1/projects/{}/" + suffix) in PYTHON_ROUTES
    assert ("GET", "/v1/cloud-projects/{}/" + suffix) not in PYTHON_ROUTES


@pytest.mark.parametrize(
    "fallback,legacy,registered",
    [(True, False, False), (False, False, True), (True, True, True)],
)
def test_standalone_route_preserves_other_methods(
    monkeypatch, fallback, legacy, registered
):
    from fastapi import APIRouter

    from app.api.router import standalone_route
    from app.core.config import settings

    monkeypatch.setenv("WEGENT_PYTHON_FALLBACK", "1" if fallback else "0")
    monkeypatch.setattr(settings, "LEGACY_API_ONLY", legacy)
    router = APIRouter()

    @standalone_route(router.get("/resource"))
    def migrated():
        return True

    @router.post("/resource")
    def retained():
        return True

    assert migrated() and retained()
    assert {method for route in router.routes for method in route.methods} == (
        {"GET", "POST"} if registered else {"POST"}
    )
