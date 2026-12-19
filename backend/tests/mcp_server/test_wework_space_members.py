"""Project member tool contracts against real membership and permission services."""

import pytest
from fastapi import HTTPException

from app.mcp_server.tools import wework_space
from app.mcp_server.tools.wework_space_batch import dispatch
from app.models.resource_member import ResourceMember
from tests.mcp_server.test_wework_space import _token
from tests.mcp_server.test_wework_space_batch import board  # noqa: F401


def test_member_tools_preserve_roles_and_restore_inheritance(
    board, test_db, test_admin_user, test_inactive_user
):
    project, token, space = board
    peer = test_admin_user
    target = {"space": space, "user_id": peer.id}
    found = dispatch(
        "search_space_member_candidates",
        token,
        {"space": space, "query": peer.user_name},
    )
    assert [row["id"] for row in found["users"]] == [peer.id]
    assert dispatch("add_space_member", token, target)["role"] == "Developer"
    updated = dispatch(
        "update_space_member",
        token,
        {**target, "role": "Viewer", "capability_description": "Cloud IDE"},
    )
    repeated = dispatch("add_space_member", token, target)
    assert repeated == updated
    with pytest.raises(HTTPException) as denied:
        dispatch("add_space_member", _token(peer), target)
    assert denied.value.status_code == 403
    with pytest.raises(HTTPException) as inactive:
        dispatch(
            "add_space_member", token, {**target, "user_id": test_inactive_user.id}
        )
    assert inactive.value.status_code == 404
    test_db.add(
        ResourceMember.create(
            resource_type="Workspace",
            resource_id=project.workspace_id,
            entity_id=str(peer.id),
            role="Developer",
            status="approved",
        )
    )
    test_db.commit()
    assert dispatch("remove_space_member", token, target)["role"] == "Developer"
    assert dispatch("add_space_member", token, target)["direct_role"] is None
    member = dispatch(
        "update_space_member",
        token,
        {**target, "capability_description": "Inherited duties"},
    )
    assert member["direct_role"] is None
    roster = dispatch("list_space_members", token, {"space": space})
    assert member in roster["members"]
    with pytest.raises(HTTPException) as inherited:
        dispatch("remove_space_member", token, target)
    assert inherited.value.status_code == 409


def test_issue_dispatch_cannot_manage_project_members(board, monkeypatch):
    project, token, space = board
    monkeypatch.setattr(
        wework_space,
        "_board_context",
        lambda *_: {"dispatch_role": "manager", "space_id": space["space_id"]},
    )
    with pytest.raises(HTTPException) as denied:
        dispatch("add_space_member", token, {"space": space, "user_id": token.user_id})
    assert denied.value.detail["code"] == "scope_violation"
    with pytest.raises(HTTPException) as denied:
        wework_space.update_space(
            token, {"version": project.version, "membership_mode": "restricted"}
        )
    assert denied.value.detail["code"] == "scope_violation"


def test_generic_project_edits_keep_project_configuration_separate(board):
    project, token, space = board
    patch = {"version": project.version, "name": "Edited project"}
    for key in ("ai_automation", "execution_environment", "automaticProcessingRules"):
        with pytest.raises(ValueError, match="Unsupported project field"):
            wework_space.update_space(token, {**patch, key: {}}, space["space_id"])
    updated = wework_space.update_space(token, patch, space["space_id"])
    assert updated["name"] == "Edited project"


def test_membership_mode_uses_observed_project_version(board):
    _, token, space = board
    roster = dispatch("list_space_members", token, {"space": space})
    change = {"version": roster["version"], "membership_mode": "restricted"}
    updated = wework_space.update_space(token, change, space["space_id"])
    assert updated["membership_mode"] == "restricted"
    assert updated["version"] > roster["version"]
    with pytest.raises(HTTPException) as stale:
        wework_space.update_space(token, change, space["space_id"])
    assert stale.value.status_code == 409


def test_member_tools_report_invalid_backend_project_id(board):
    _, token, space = board
    with pytest.raises(HTTPException) as invalid:
        dispatch("list_space_members", token, {"space": {**space, "space_id": "abc"}})
    assert invalid.value.detail["code"] == "invalid_request"
