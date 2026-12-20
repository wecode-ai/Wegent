"""Board tools must retain authorization without nesting pooled Sessions."""

import json
from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import QueuePool

from app.db.base import Base
from app.mcp_server.auth import MCPAuthInfo, authenticate_mcp_token, create_task_token
from app.mcp_server.context import (
    MCPRequestContext,
    reset_mcp_context,
    set_mcp_context,
)
from app.mcp_server.tools import wework_space
from app.mcp_server.tools.wework_space_batch import dispatch
from app.models.delivery import (
    Delivery,
    DeliveryAsset,
    LoopItem,
    LoopItemAttachment,
    ProjectAutomationRule,
    ProjectAutomationRun,
    ProjectIncomingEvent,
    ProjectIncomingHook,
)
from app.models.loop_item_execution import LoopItemExecution
from app.models.resource_member import ResourceMember
from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.models.user import User
from app.stores.tasks import task_store
from tests.mcp_server.test_wework_space import _creation_rule, _project
from tests.mcp_server.test_wework_space_batch import add_items


@pytest.fixture
def single_connection_board(tmp_path, monkeypatch: pytest.MonkeyPatch):
    engine = create_engine(
        f"sqlite:///{tmp_path / 'batch.sqlite'}",
        poolclass=QueuePool,
        pool_size=1,
        max_overflow=0,
        pool_timeout=0.01,
    )
    factory = sessionmaker(engine, expire_on_commit=False)
    try:
        Base.metadata.create_all(engine)
        with factory() as db:
            users = [
                User(
                    user_name=name,
                    password_hash="unused-test-hash",
                    email=f"{name}@example.com",
                    is_active=True,
                )
                for name in ("candidate-owner", "candidate-outsider")
            ]
            db.add_all(users)
            db.commit()
            owner, outsider = users
            project = _project(db, owner, provider="local")
            board = SimpleNamespace(
                engine=engine,
                factory=factory,
                project=project,
                owner=owner,
                space={"project_store": "backend", "space_id": str(project.id)},
                token=MCPAuthInfo(owner.id, owner.user_name, "user"),
                denied_token=MCPAuthInfo(outsider.id, outsider.user_name, "user"),
            )
        monkeypatch.setattr(wework_space, "SessionLocal", factory)
        yield board
        assert engine.pool.checkedout() == 0
    finally:
        engine.dispose()


def test_assignment_candidates_reuse_one_connection_and_preserve_access(
    single_connection_board,
):
    board = single_connection_board
    expected = wework_space.get_assignment_candidates(
        board.token, board.space["space_id"]
    )
    assert expected["members"] == [
        {
            "id": board.owner.id,
            "name": board.owner.user_name,
            "role": "Maintainer",
            "capability": "",
        }
    ]
    assert expected["robots"] == []
    assert expected["groups"] == []
    for types in (None, ["user"]):
        result = dispatch(
            "batch_get_assignment_candidates",
            board.token,
            {
                "spaces": [board.space, board.space],
                **({"types": types} if types else {}),
            },
        )
        assert result["counts"]["succeeded"] == 2, result
        assert result["counts"]["failed"] == 0
        assert [entry["request_id"] for entry in result["results"]] == ["0", "1"]
        for entry in result["results"]:
            assert entry["space"] == board.space
            assert entry["result"] == (
                expected if types is None else {"members": expected["members"]}
            )
    denied = dispatch(
        "batch_get_assignment_candidates", board.denied_token, {"spaces": [board.space]}
    )
    assert denied["counts"]["failed"] == 1
    assert denied["results"][0]["error"]["code"] == "not_found"
    assert "result" not in denied["results"][0]


@pytest.fixture
def creation_board(single_connection_board):
    board = single_connection_board
    with board.factory() as db:
        hook = ProjectIncomingHook(
            id="internal",
            cloud_project_id=board.project.id,
            created_by_user_id=board.owner.id,
            source="wework",
            status="active",
        )
        tagged = _creation_rule(board.project, board.owner)
        tagged.id = "tagged"
        tagged.metadata_json["event_config"] = {
            "tags": ["a", "b"],
            "subscription_id": hook.id,
        }
        db.add_all([hook, tagged, _creation_rule(board.project, board.owner)])
        db.commit()

    reads = []

    def capture(_conn, _cursor, _sql, params, *_args):
        if "automation_rule" in params or "incoming_hook" in params:
            reads.append(params)

    event.listen(board.engine, "before_cursor_execute", capture)
    try:
        yield board, reads
    finally:
        event.remove(board.engine, "before_cursor_execute", capture)


def test_creation_preview_reads_rules_once_and_rechecks_selection_at_commit(
    creation_board,
):
    board, reads = creation_board

    def entry(key, **fields):
        return {
            "request_id": key,
            "space": board.space,
            "item": {"title": key, **fields},
        }

    def preview(token, items):
        reads.clear()
        return dispatch(
            "batch_create_board_items",
            token,
            {"operation_key": "choices", "preview": True, "items": items},
        )["results"]

    selected = entry("choice", tags=["a"], automation_rule_id="tagged")
    assert preview(board.token, [selected])[0]["state"] == "validated"
    assert len(reads) == 2 and "tagged" in reads[0]
    mixed = [
        selected,
        entry("plain"),
        entry("both", tags=["a", "b"]),
        entry("stale", automation_rule_id="tagged"),
    ]
    choice, plain, both, stale = preview(board.token, mixed)
    assert len(reads) == 2
    assert choice["state"] == plain["state"] == "validated"
    assert sorted(row["id"] for row in both["error"]["candidates"]) == [
        "source",
        "tagged",
    ]
    assert stale["error"]["code"] == "automation_selection_stale"
    denied = preview(board.denied_token, mixed)
    assert all(row["error"]["code"] == "not_found" for row in denied)
    assert not reads
    with board.factory() as db:
        db.get(ProjectAutomationRule, "tagged").status = "disabled"
        db.commit()
    request = {"operation_key": "choices", "items": [selected]}
    committed = dispatch("batch_create_board_items", board.token, request)
    assert committed["results"][0]["error"]["code"] == "automation_selection_stale"


async def test_single_creation_exposes_only_authorized_selection_conflicts(
    creation_board,
):
    from app.mcp_server.server import (
        ensure_wework_space_tools_registered,
        wework_space_mcp_server,
    )

    board, reads = creation_board
    ensure_wework_space_tools_registered()

    async def create(token, **fields):
        context = set_mcp_context(MCPRequestContext(token, "", "wework_space"))
        try:
            result = await wework_space_mcp_server._tool_manager.call_tool(
                "create_board_item",
                {
                    "space_id": board.space["space_id"],
                    "item": {"title": "New", **fields},
                },
            )
            return json.loads(result)["error"]
        finally:
            reset_mcp_context(context)

    ambiguous = await create(board.token, tags=["a"])
    assert ambiguous["code"] == "automation_selection_required"
    assert sorted(row["id"] for row in ambiguous["candidates"]) == ["source", "tagged"]
    stale = await create(board.token, automation_rule_id="tagged")
    assert stale["code"] == "automation_selection_stale"
    assert "candidates" not in stale
    reads.clear()
    denied = await create(board.denied_token, tags=["a"])
    assert "candidates" not in denied and not reads
    with board.factory() as db:
        assert db.query(LoopItem).count() == 0
        assert db.query(ProjectIncomingEvent).count() == 0


async def test_cp13_cp16_dispatch_cannot_inherit_a_later_task_binding(creation_board):
    board, reads = creation_board
    owner = board.owner
    space = board.space["space_id"]
    with board.factory() as db:
        original, sibling = add_items(db, board.project, owner, 2)
        labels = {
            "source": "project_automation",
            "weworkSpaceProjectId": space,
            "weworkSpaceTaskId": original.id,
            "projectGroupExecution": True,
            "projectAutomationSubtaskId": "2",
            "dispatchId": "collaboration-group:one",
            "dispatchRole": "executor",
            "managerAgentId": "leader",
        }
        task = TaskResource(
            user_id=owner.id,
            kind="Task",
            name="dispatch",
            namespace="default",
            json={"metadata": {"labels": labels}},
        )
        db.add(task)
        db.commit()
    token = authenticate_mcp_token(
        create_task_token(
            task.id,
            2,
            owner.id,
            owner.user_name,
            dispatch_id=labels["dispatchId"],
            dispatch_role="executor",
            manager_agent_id="leader",
            project_group_execution=True,
        )
    )
    assert wework_space.get_board_item(token)["id"] == original.id
    with board.factory() as db:
        db.get(TaskResource, task.id).user_id = board.denied_token.user_id
        db.commit()
    with pytest.raises(HTTPException) as foreign:
        wework_space.get_board_item(token)
    assert foreign.value.status_code == 403
    for change in (
        {"dispatchId": "collaboration-group:two", "weworkSpaceTaskId": sibling.id},
        {"projectAutomationSubtaskId": "3"},
        {"dispatchRole": "manager"},
        {"managerAgentId": "other"},
        {"source": "unbound"},
    ):
        with board.factory() as db:
            current = db.get(TaskResource, task.id)
            current.user_id = owner.id
            task_store.update_json(
                db,
                task=current,
                payload={"metadata": {"labels": {**labels, **change}}},
            )
            db.commit()
        with pytest.raises(HTTPException) as denied:
            wework_space.get_board_item(token)
        assert denied.value.status_code == 403
    with board.factory() as db:
        task_store.delete_resource(db, resource=db.get(TaskResource, task.id))
        db.commit()
    reads.clear()
    item = {"title": "Revoked", "automation_rule_id": "source"}
    with pytest.raises(HTTPException) as single:
        await wework_space.create_board_item(token, item, space)
    assert single.value.status_code == 403
    request = {
        "operation_key": "revoked",
        "items": [{"request_id": "one", "item": item, "space": board.space}],
    }
    with pytest.raises(HTTPException) as batch:
        dispatch("batch_create_board_items", token, request)
    assert batch.value.status_code == 403
    assert not reads
    with board.factory() as db:
        assert db.query(LoopItem).count() == 2
        assert db.query(ProjectIncomingEvent).count() == 0
        assert db.query(ProjectAutomationRun).count() == 0


def _managed_dispatch(
    board: SimpleNamespace,
    role: str = "manager",
) -> tuple[list[LoopItem], dict, TaskResource, Subtask, LoopItemExecution]:
    owner = board.owner
    space = board.space["space_id"]
    with board.factory() as db:
        items = add_items(db, board.project, owner, 2)
        assignment = {
            "collaboration_group": {"id": "group"},
            "collaboration_group_assignment_key": "one",
        }
        db.get(LoopItem, items[0].id).metadata_json = assignment
        task = TaskResource(user_id=owner.id, kind="Task", name=role, json={})
        db.add(task)
        db.flush()
        turn = Subtask(
            user_id=owner.id, task_id=task.id, team_id=1, title="Review", bot_ids=[]
        )
        db.add(turn)
        db.flush()
        origin = {
            "dispatch_protocol_version": 2,
            "dispatch_role": role,
            "dispatch_id": "collaboration-group:group:one",
            "manager_agent_id": "lead",
        }
        execution = LoopItemExecution(
            loop_item_id=items[0].id,
            cloud_project_id=space,
            executor_owner_user_id=owner.id,
            backend_task_id=task.id,
            team_id=turn.team_id,
            runtime_task_id=str(task.id),
            execution_environment="wegent",
            status="running",
            execution_payload=json.dumps(
                {
                    "origin_context": origin,
                    "managed_task": {
                        "task_id": task.id,
                        "assistant_subtask_id": turn.id,
                    },
                }
            ),
        )
        db.add(execution)
        db.flush()
        task.json = {
            "metadata": {
                "labels": {
                    "source": "project_automation",
                    "weworkSpaceProjectId": space,
                    "weworkSpaceTaskId": items[0].id,
                    "projectGroupExecution": True,
                    "projectRobotExecutionId": str(execution.id),
                    "projectAutomationTeamId": str(turn.team_id),
                    "projectAutomationSubtaskId": str(turn.id),
                    **(
                        {"projectAutomationManagerSubtaskId": str(turn.id)}
                        if role == "manager"
                        else {"dispatchRole": "executor"}
                    ),
                }
            }
        }
        db.commit()
    return items, assignment, task, turn, execution


def _managed_token(
    board: SimpleNamespace, task: TaskResource, turn: Subtask
) -> MCPAuthInfo:
    owner = board.owner
    token = authenticate_mcp_token(
        create_task_token(
            task.id, turn.id, owner.id, owner.user_name, project_group_execution=True
        )
    )
    assert token is not None
    return token


def _assert_one_live_turn_per_batch(
    board: SimpleNamespace,
    token: MCPAuthInfo,
    items: list[LoopItem],
) -> None:
    reads = []

    def capture(_conn, _cursor, sql, *_):
        if "FROM subtasks " in sql or "FROM tasks " in sql:
            reads.append(sql)

    event.listen(board.engine, "before_cursor_execute", capture)
    try:
        for targets in ((items[:1], items) if len(items) > 1 else (items,)):
            reads.clear()
            assert details(board, token, targets)["counts"]["succeeded"] == len(targets)
            assert len(reads) == 2
    finally:
        event.remove(board.engine, "before_cursor_execute", capture)


def test_managed_dispatch_checks_one_live_turn_per_batch_transaction(
    single_connection_board,
):
    board = single_connection_board
    items, assignment, task, turn, execution = _managed_dispatch(board)
    token = _managed_token(board, task, turn)
    _assert_one_live_turn_per_batch(board, token, items)

    with board.factory() as db:
        db.get(LoopItemExecution, execution.id).loop_item_id = items[1].id
        db.commit()
    with pytest.raises(HTTPException) as changed:
        wework_space.get_board_item(token)
    assert changed.value.status_code == 403
    with board.factory() as db:
        db.get(LoopItemExecution, execution.id).loop_item_id = items[0].id
        db.get(LoopItem, items[0].id).metadata_json = {
            **assignment,
            "collaboration_group_assignment_key": "two",
        }
        db.commit()
    with pytest.raises(HTTPException) as reassigned:
        wework_space.get_board_item(token)
    assert reassigned.value.status_code == 403
    with board.factory() as db:
        db.get(LoopItem, items[0].id).metadata_json = assignment
        db.get(Subtask, turn.id).status = SubtaskStatus.CANCELLED
        db.commit()
    with pytest.raises(HTTPException) as cancelled:
        wework_space.get_board_item(token)
    assert cancelled.value.status_code == 403


def _pipeline_handoff(
    board: SimpleNamespace,
    task: TaskResource,
    first: Subtask,
) -> tuple[Subtask, str]:
    with board.factory() as db:
        db.get(Subtask, first.id).status = SubtaskStatus.COMPLETED
        fields = dict(
            user_id=board.owner.id, task_id=task.id, team_id=first.team_id, bot_ids=[]
        )
        prompt = Subtask(
            **fields,
            title="Handoff",
            role=SubtaskRole.USER,
            message_id=2,
            status=SubtaskStatus.COMPLETED,
        )
        current = Subtask(**fields, title="Review", message_id=3)
        db.add_all([prompt, current])
        db.commit()
    return current, f"{first.id}:{prompt.id}:{current.id}"


@pytest.mark.parametrize("role", ["manager", "member"])
def test_managed_pipeline_binds_current_assistant_before_and_after_acceptance(
    single_connection_board,
    role: str,
) -> None:
    board = single_connection_board
    items, _, task, first, execution = _managed_dispatch(board, role)
    old = _managed_token(board, task, first)
    current, marker = _pipeline_handoff(board, task, first)
    token = _managed_token(board, task, current)
    labels = dict(task.json["metadata"]["labels"])
    if role == "manager":
        labels["projectAutomationManagerSubtaskId"] = str(current.id)

    def persist(**changes: str) -> None:
        with board.factory() as db:
            task_store.update_json(
                db,
                task=db.get(TaskResource, task.id),
                payload={
                    "metadata": {"labels": {**labels, **changes}},
                    "spec": {"currentStage": 1},
                    "status": {"status": "RUNNING"},
                },
            )
            db.commit()

    persist(pipelinePendingHandoff=marker)
    assert wework_space.get_board_item(token)["id"] == items[0].id
    with board.factory() as db:
        db.get(Subtask, current.id).status = SubtaskStatus.RUNNING
        db.commit()
    persist()
    assert wework_space.get_current_context(token)["dispatch_role"] == (
        "manager" if role == "manager" else "executor"
    )
    _assert_one_live_turn_per_batch(
        board, token, items if role == "manager" else items[:1]
    )
    if role == "member":
        with pytest.raises(HTTPException, match="scope_violation"):
            wework_space.get_board_item(token, item_id=items[1].id)
        with pytest.raises(HTTPException, match="scope_violation"):
            wework_space.list_board_items(token)

    for change in (
        {"projectAutomationSubtaskId": str(current.id)},
        {"projectAutomationTeamId": "2"},
        {"weworkSpaceProjectId": "other"},
        {"pipelinePendingHandoff": f"{first.id}:2:{first.id}"},
        {"projectAutomationManagerSubtaskId": str(first.id)},
        {"dispatchRole": "manager" if role == "member" else "executor"},
    ):
        persist(**change)
        with pytest.raises(HTTPException, match="scope_violation"):
            wework_space.get_board_item(token)
    persist()
    with board.factory() as db:
        db.get(LoopItemExecution, execution.id).status = "cancel_requested"
        db.commit()
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.get_board_item(token)
    with board.factory() as db:
        db.get(LoopItemExecution, execution.id).status = "running"
        db.get(Subtask, first.id).status = SubtaskStatus.RUNNING
        db.get(Subtask, current.id).status = SubtaskStatus.CANCELLED
        db.commit()
    for expired in (old, token):
        with pytest.raises(HTTPException, match="scope_violation"):
            wework_space.get_board_item(expired)


def section_items(board):
    with board.factory() as db:
        parent, child = add_items(db, board.project, board.owner, 2)
        child.parent_id = parent.id
        for item in (parent, child):
            db.add(
                LoopItemAttachment(
                    id=f"attachment-{item.id}",
                    loop_item_id=item.id,
                    cloud_project_id=str(board.project.id),
                    display_name="evidence.txt",
                    content_type="text/plain",
                    size_bytes=8,
                    sha256="a" * 64,
                    created_by_user_id=board.owner.id,
                )
            )
            db.add(
                Delivery(
                    id=f"delivery-{item.id}",
                    loop_item_id=item.id,
                    cloud_project_id=str(board.project.id),
                    title="Delivered evidence",
                    created_by_user_id=board.owner.id,
                    status="delivered",
                    delivered_at=datetime(2026, 1, 1),
                    metadata_json={},
                )
            )
        db.commit()
        return parent, child


def details(board, token, items):
    return dispatch(
        "batch_get_board_items",
        token,
        {
            "items": [
                {
                    "request_id": item.id,
                    "target": {"space": board.space, "item_id": item.id},
                }
                for item in items
            ],
            "include": ["permissions", "attachment_metadata", "delivery_summaries"],
        },
    )


def test_optional_sections_reuse_one_connection_and_preserve_nonmember_denial(
    single_connection_board,
):
    board = single_connection_board
    items = section_items(board)
    expected = {
        item.id: {
            "attachment_metadata": wework_space.list_item_attachments(
                board.token, board.space["space_id"], item.id
            ),
            "delivery_summaries": wework_space.list_deliveries(
                board.token, board.space["space_id"], item.id
            ),
        }
        for item in items
    }
    result = details(board, board.token, items)
    assert result["counts"]["succeeded"] == 2
    for entry in result["results"]:
        sections = entry["result"]["sections"]
        assert sections["permissions"]["state"] == "complete"
        for name in ("attachment_metadata", "delivery_summaries"):
            assert sections[name]["state"] == "complete", result
            assert sections[name]["value"] == expected[entry["request_id"]][name]
            assert len(sections[name]["value"]) == 1
    denied = details(board, board.denied_token, items)
    assert denied["counts"]["failed"] == 2
    assert all(entry["error"]["code"] == "not_found" for entry in denied["results"])
    assert all("result" not in entry for entry in denied["results"])


def child_token(
    board, child, monkeypatch: pytest.MonkeyPatch, actor: MCPAuthInfo | None = None
) -> MCPAuthInfo:
    monkeypatch.setattr(
        wework_space,
        "_board_context",
        lambda *_: {
            "space_id": board.space["space_id"],
            "item_id": child.id,
            "dispatch_role": "executor",
        },
    )
    actor = actor or board.token
    return MCPAuthInfo(actor.user_id, actor.user_name, "task", task_id=1, subtask_id=2)


def test_optional_sections_keep_executor_parent_attachment_denial(
    single_connection_board, monkeypatch
):
    board = single_connection_board
    parent, child = section_items(board)
    token = child_token(board, child, monkeypatch)
    result = details(board, token, [parent, child])
    assert result["counts"]["succeeded"] == 2
    parent_sections = result["results"][0]["result"]["sections"]
    assert parent_sections["attachment_metadata"] == {"state": "unavailable"}
    assert parent_sections["delivery_summaries"]["state"] == "complete"
    assert (
        parent_sections["delivery_summaries"]["value"][0]["id"]
        == f"delivery-{parent.id}"
    )
    child_sections = result["results"][1]["result"]["sections"]
    assert child_sections["attachment_metadata"]["state"] == "complete"
    assert (
        child_sections["attachment_metadata"]["value"][0]["id"]
        == f"attachment-{child.id}"
    )
    assert child_sections["delivery_summaries"]["state"] == "complete"


async def test_single_issue_tools_recheck_the_direct_parent_and_reject_management(
    single_connection_board, monkeypatch: pytest.MonkeyPatch
) -> None:
    board = single_connection_board
    with board.factory() as db:
        ancestor, parent, child, sibling = add_items(db, board.project, board.owner, 4)
        parent.parent_id = ancestor.id
        sibling.parent_id = child.parent_id = parent.id
        db.commit()
    token = child_token(board, child, monkeypatch)
    assert wework_space.get_board_item(token)["id"] == child.id
    assert wework_space.get_board_item(token, item_id=parent.id)["id"] == parent.id
    assert wework_space.list_board_item_comments(token, item_id=parent.id) == []
    for target in (ancestor, sibling):
        with pytest.raises(HTTPException, match="scope_violation"):
            wework_space.get_board_item(token, item_id=target.id)
    for target in (child, parent, sibling):
        with pytest.raises(HTTPException, match="scope_violation"):
            await wework_space.update_board_item(
                token, {"version": 1, "title": "Forbidden"}, item_id=target.id
            )
        with pytest.raises(HTTPException, match="scope_violation"):
            await wework_space.assign_board_item(
                token, "user", str(board.owner.id), item_id=target.id
            )
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.list_board_items(token)
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.add_board_item_comment(token, "Denied", item_id=parent.id)
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.list_item_attachments(token, item_id=parent.id)
    with board.factory() as db:
        for target in (child, parent, sibling):
            assert db.get(LoopItem, target.id).version == 1
        db.get(LoopItem, child.id).parent_id = sibling.id
        db.commit()
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.get_board_item(token, item_id=parent.id)
    assert wework_space.get_board_item(token, item_id=sibling.id)["id"] == sibling.id
    assert wework_space.get_current_context(token)["item_id"] == child.id


def test_parent_relationship_cannot_restore_revoked_issue_visibility(
    single_connection_board, monkeypatch: pytest.MonkeyPatch
) -> None:
    board = single_connection_board
    parent, child = section_items(board)
    token = child_token(board, child, monkeypatch, board.denied_token)
    with board.factory() as db:
        db.add(
            ResourceMember.create(
                resource_type="CloudProject",
                resource_id=int(board.project.id),
                entity_id=str(token.user_id),
                role="Developer",
                status="approved",
            )
        )
        db.commit()
    assert wework_space.get_board_item(token, item_id=parent.id)["id"] == parent.id
    with board.factory() as db:
        db.get(LoopItem, parent.id).metadata_json = {"security_level": "related"}
        db.commit()
    with pytest.raises(HTTPException) as denied:
        wework_space.get_board_item(token, item_id=parent.id)
    assert denied.value.status_code == 404
    assert details(board, token, [parent])["results"][0]["state"] == "failed"
    assert wework_space.get_board_item(token)["id"] == child.id


def test_parent_delivery_requires_explicit_target_and_matching_asset(
    single_connection_board, monkeypatch: pytest.MonkeyPatch
) -> None:
    board = single_connection_board
    parent, child = section_items(board)
    token = child_token(board, child, monkeypatch)
    delivery_id = f"delivery-{parent.id}"
    with board.factory() as db:
        db.get(Delivery, delivery_id).markdown_object_key = "parent.md"
        for issue in (parent, child):
            db.add(
                DeliveryAsset(
                    id=f"asset-{issue.id}",
                    delivery_id=f"delivery-{issue.id}",
                    object_key=f"{issue.id}.txt",
                    kind="file",
                    relative_path="result.txt",
                    display_name="result.txt",
                    content_type="text/plain",
                    size_bytes=8,
                    sha256="a" * 64,
                )
            )
        db.commit()
    monkeypatch.setattr(
        wework_space.delivery_service.storage, "get_bytes", lambda key, _: key.encode()
    )
    with pytest.raises(ValueError, match="Delivery not found"):
        wework_space.read_delivery(token, delivery_id)
    detail = wework_space.read_delivery(token, delivery_id, item_id=parent.id)
    assert detail["markdown"] == "parent.md"
    asset = wework_space.download_delivery_asset(
        token, delivery_id, f"asset-{parent.id}", item_id=parent.id
    )
    assert asset["content_text"] == f"{parent.id}.txt"
    with pytest.raises(ValueError, match="Delivery asset not found"):
        wework_space.download_delivery_asset(
            token, delivery_id, f"asset-{child.id}", item_id=parent.id
        )
    with pytest.raises(HTTPException, match="scope_violation"):
        wework_space.discard_delivery_draft(token, delivery_id, item_id=parent.id)


def test_optional_section_failure_retains_other_section_coverage(
    single_connection_board, monkeypatch
):
    board = single_connection_board
    parent, _ = section_items(board)

    def unavailable(*_args):
        raise RuntimeError("Attachment source unavailable")

    monkeypatch.setattr(wework_space, "_item_attachments", unavailable)
    result = details(board, board.token, [parent])
    assert result["counts"]["succeeded"] == 1
    sections = result["results"][0]["result"]["sections"]
    assert sections["attachment_metadata"] == {"state": "unavailable"}
    assert sections["permissions"]["state"] == "complete"
    assert sections["delivery_summaries"]["state"] == "complete"
    assert sections["delivery_summaries"]["value"][0]["id"] == f"delivery-{parent.id}"
