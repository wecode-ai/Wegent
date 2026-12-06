"""Populated v1 MySQL data and interrupted-DDL recovery without migration."""

import os
import uuid
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta
from threading import Barrier
from typing import Any

import pytest
import sqlalchemy as sa
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.db.base import Base
from app.models.delivery import (
    CloudProject,
    LoopItem,
    LoopItemActiveAssignment,
    LoopItemComment,
    ProjectChatAgent,
)
from app.models.kind import Kind
from app.models.resource_member import ResourceMember
from app.models.user import User
from app.schemas.base_role import BaseRole
from app.schemas.cloud_project import CloudProjectCreate
from app.schemas.delivery import LoopItemCreate
from app.services.cloud_projects.responses import list_project_responses
from app.services.cloud_projects.service import cloud_project_service
from app.services.collaboration_permissions import collaboration_permission_service
from app.services.issue_assignments import issue_assignment_service
from app.services.loop_items.provider_router import loop_item_provider_router
from app.services.project_chat.service import project_chat_service
from app.services.workspaces.responses import list_workspace_responses
from app.services.workspaces.storage import (
    ensure_resource_grant,
    workspace_kind_payload,
)
from tests.utils.collaboration import authorize_project


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [None, 1])
@pytest.mark.parametrize("change", ["revoke_grant", "restrict_issue"])
async def test_transcript_continuation_observes_committed_permission_changes(
    mysql_url: str, monkeypatch: pytest.MonkeyPatch, version: int | None, change: str
) -> None:
    """A separate writer must invalidate the next chunk under REPEATABLE READ."""
    from app.schemas.runtime_work import RuntimeTranscriptRequest
    from app.services import runtime_work_service
    from app.services.project_chat.session_access import resolve_project_transcript
    from tests.services.test_project_comment_execution import create_scenario
    from tests.services.test_runtime_transcript_transport import (
        packed_transcript_chunks,
    )

    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    Base.metadata.create_all(engine)

    @contextmanager
    def read_session() -> Iterator[Session]:
        with Session(engine, autoflush=False) as db:
            yield db

    monkeypatch.setattr(
        runtime_work_service, "get_db_session", read_session, raising=False
    )
    try:
        with Session(engine, expire_on_commit=False) as setup:
            owner = User(user_name="transcript-owner", password_hash="unused")
            member = User(user_name="transcript-reader", password_hash="unused")
            setup.add_all([owner, member])
            setup.commit()
            scenario = create_scenario(setup, member, owner, monkeypatch)
            scenario.issue.created_by_user_id = owner.id
            setup.commit()
            request = RuntimeTranscriptRequest(
                deviceId="admin-cloud",
                taskId="original-session",
                projectSession={
                    "projectId": str(scenario.project.id),
                    "issueId": scenario.issue.id,
                },
                transcriptProtocolVersion=version,
            )
            caller_id, grant_id, issue_id = (
                member.id,
                scenario.grant.id,
                scenario.issue.id,
            )

        _, packets = packed_transcript_chunks()
        with Session(engine, expire_on_commit=False) as caller:
            assert caller.connection().get_isolation_level() == "REPEATABLE READ"
            resolve_project_transcript(caller, caller_id, request)
            initial_transaction = caller.get_transaction()
            assert initial_transaction is not None

            async def revoke_after_first_packet(**_values: Any) -> dict[str, Any]:
                if scenario.rpc.await_count > 1:
                    return packets[scenario.rpc.await_count - 1]
                with Session(engine) as writer:
                    if change == "revoke_grant":
                        writer.delete(writer.get(ResourceMember, grant_id))
                    else:
                        issue = writer.get(LoopItem, issue_id)
                        issue.metadata_json = {
                            **(issue.metadata_json or {}),
                            "security_level": "related",
                        }
                    writer.commit()
                with Session(engine) as observer:
                    with pytest.raises(HTTPException) as denied:
                        resolve_project_transcript(observer, caller_id, request)
                    assert denied.value.status_code == 404
                assert caller.get_transaction() is initial_transaction
                resolve_project_transcript(caller, caller_id, request)
                return packets[0]

            scenario.rpc.side_effect = revoke_after_first_packet
            with pytest.raises(HTTPException) as denied:
                await runtime_work_service.get_runtime_transcript(
                    db=caller, user_id=caller_id, address=request
                )
            assert denied.value.status_code == 404
            assert scenario.rpc.await_count == 1
            assert caller.get_transaction() is initial_transaction
    finally:
        engine.dispose()


@pytest.fixture
def mysql_url() -> Iterator[str]:
    url = sa.engine.make_url(os.environ["COLLABORATION_PERMISSION_MYSQL_TEST_URL"])
    assert url.get_backend_name() == "mysql" and url.host in {"127.0.0.1", "localhost"}
    database = f"collaboration_permissions_test_{uuid.uuid4().hex}"
    admin = sa.create_engine(url.set(database="mysql"), isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as db:
            db.exec_driver_sql(f"CREATE DATABASE `{database}`")
            try:
                yield url.set(database=database).render_as_string(hide_password=False)
            finally:
                db.exec_driver_sql(f"DROP DATABASE `{database}`")
    finally:
        admin.dispose()


def test_my_work_legacy_and_explicit_ordering_page_on_mysql(mysql_url: str) -> None:
    from app.services.issue_assignments import issue_assignment_service
    from app.services.loop_items.service import loop_item_service
    from tests.services.test_loop_item_assignment import _make_project
    from tests.services.test_my_work_pagination import add_items

    engine = sa.create_engine(mysql_url)
    Base.metadata.create_all(engine)
    try:
        with Session(engine, expire_on_commit=False) as db:
            owner = User(user_name="my-work-owner", password_hash="unused")
            db.add(owner)
            db.commit()
            project = _make_project(db, owner)
            items = add_items(db, project, owner.id, 2)
            for order in (
                None,
                "recent",
                "attention",
                "activity",
                "priority",
                "assignment",
            ):
                first, cursor = loop_item_service.list_my_work_page(
                    db, owner.id, limit=1, order=order
                )
                assert cursor is not None
                second, final_cursor = loop_item_service.list_my_work_page(
                    db, owner.id, limit=1, cursor=cursor, order=order
                )
                assert [row["id"] for row in first + second] == [
                    item.id for item in reversed(items)
                ]
                assert final_cursor is None

            # The unpaginated project projection can send a scope larger than
            # MySQL's thread stack can parse as one flat UNION.
            issue_ids = [item.id for item in items] + [
                f"absent-issue-{index}" for index in range(10_000)
            ]
            assignments = issue_assignment_service.active_for_issues(db, issue_ids)
            assert assignments == dict.fromkeys(issue_ids, [])
    finally:
        engine.dispose()


@pytest.mark.parametrize("legacy_dates", [False, True])
def test_issue_comment_journal_uses_database_clock_in_utc_session(
    mysql_url: str, monkeypatch: pytest.MonkeyPatch, legacy_dates: bool
) -> None:
    from hashlib import sha256

    from app.models.delivery import StandInCommentEvent, StandInCommentStream
    from app.schemas.issue_activity_comment import AutomationPublicationSource
    from app.services.loop_items.service import loop_item_service
    from app.services.project_chat.issue_comments import add_issue_comment
    from tests.services.test_loop_item_assignment import _make_project

    monkeypatch.setattr("app.core.async_utils.schedule_async_task", lambda *args: None)
    monkeypatch.setattr(
        "app.services.project_chat.issue_comments.push_project_chat_message",
        lambda *args: None,
    )
    engine = sa.create_engine(
        mysql_url,
        connect_args={"init_command": "SET time_zone = '+00:00'"},
    )
    try:
        Base.metadata.create_all(engine)
        if legacy_dates:
            with engine.begin() as connection:
                connection.exec_driver_sql(
                    "ALTER TABLE loop_items MODIFY due_at DATETIME(6) NOT NULL, "
                    "MODIFY deleted_at DATETIME(6) NOT NULL"
                )
        with Session(engine, expire_on_commit=False) as db:
            owner = User(user_name="journal-owner", password_hash="unused")
            db.add(owner)
            db.commit()
            project = _make_project(db, owner)
            item = loop_item_service.create(
                db, project.id, owner.id, LoopItemCreate(title="Comment journal")
            )
            device = Kind(
                kind="Device",
                name="comment-journal-device",
                namespace="default",
                user_id=owner.id,
                is_active=True,
                json={"spec": {"deviceType": "local"}},
            )
            db.add(device)
            db.commit()
            assert (
                db.execute(sa.text("SELECT @@session.time_zone")).scalar_one()
                == "+00:00"
            )
            before_comment = db.execute(sa.text("SELECT UTC_TIMESTAMP(6)")).scalar_one()
            db.commit()
            request = dict(
                user_id=owner.id,
                user_name=owner.user_name,
                project_id=str(project.id),
                item_id=item.id,
                body="Ready for review",
                client_message_id="journal-comment",
            )
            stream_ids = {
                sha256(f"stand-in-comment-stream:issue:{item.id}".encode()).hexdigest(),
                sha256(
                    f"stand-in-comment-stream:project:{project.id}".encode()
                ).hexdigest(),
            }
            journal_queries = []

            def count_journal_sql(
                conn, cursor, statement, parameters, context, executemany
            ):
                if "loop_items" in statement and any(
                    stream_id in str(parameters) for stream_id in stream_ids
                ):
                    journal_queries.append(statement)

            sa.event.listen(engine, "before_cursor_execute", count_journal_sql)
            try:
                result = add_issue_comment(db, **request)
                assert len(journal_queries) == 3
                journal_queries.clear()
                automated = add_issue_comment(
                    db,
                    **{**request, "client_message_id": "journal-automated"},
                    automation_source=AutomationPublicationSource(
                        device_id=device.name, task_id="comment-journal-task"
                    ),
                )
                assert len(journal_queries) == 3
            finally:
                sa.event.remove(engine, "before_cursor_execute", count_journal_sql)
            assert add_issue_comment(db, **request)["id"] == result["id"]
            events = (
                db.query(StandInCommentEvent)
                .filter(
                    StandInCommentEvent.metadata_json["commentId"].as_string()
                    == result["id"]
                )
                .all()
            )
            assert len(events) == 2
            following = (
                db.query(StandInCommentEvent)
                .filter(
                    StandInCommentEvent.metadata_json["commentId"].as_string()
                    == automated["id"]
                )
                .all()
            )
            assert len(following) == 2
            cursors = {event.parent_id: event.sort_order for event in events}
            assert all(event.metadata_json["automationDepth"] == 0 for event in events)
            assert all(
                event.sort_order == cursors[event.parent_id] + 1
                and event.metadata_json["automationDepth"] == 1
                for event in following
            )
            streams = (
                db.query(StandInCommentStream)
                .filter(StandInCommentStream.id.in_(stream_ids))
                .all()
            )
            assert len(streams) == 2
            assert all(
                stream.next_item_number == cursors[stream.id] + 2 for stream in streams
            )
            expected_unset = datetime(1970, 1, 1, 0, 0, 1) if legacy_dates else None
            assert all(
                row.due_at == expected_unset and row.deleted_at == expected_unset
                for row in streams + events + following
            )
            # Both the Issue and project journals encode the configured UTC+8
            # datetime convention even when the writer's MySQL session is UTC.
            after_comment = db.execute(sa.text("SELECT UTC_TIMESTAMP(6)")).scalar_one()
            tolerance = timedelta(seconds=1)
            for event in events + following:
                created_utc = event.created_at - timedelta(hours=8)
                assert (
                    before_comment - tolerance
                    <= created_utc
                    <= after_comment + tolerance
                )
    finally:
        engine.dispose()


def test_manager_decision_completes_dispatch_after_concurrent_heartbeat(
    mysql_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The decision must use a current read, including under REPEATABLE READ."""
    from app.models.loop_item_execution import LoopItemExecution
    from app.schemas.delivery import LoopItemUpdate
    from app.services.collaboration_manager_decisions import (
        apply_collaboration_manager_decision,
    )
    from app.services.loop_items.service import loop_item_service
    from tests.services.test_loop_item_assignment import (
        _collaboration_group,
        _make_project,
    )

    monkeypatch.setattr("app.core.async_utils.schedule_async_task", lambda *args: None)
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    try:
        Base.metadata.create_all(engine)
        with Session(engine, expire_on_commit=False) as db:
            owner = User(user_name="manager-owner", password_hash="unused")
            db.add(owner)
            db.commit()
            project = _make_project(db, owner)
            group, manager, _member = _collaboration_group(db, project, owner)
            monkeypatch.setattr(
                "app.services.workspaces.service.workspace_service.list_project_collaboration_groups",
                lambda *args, **kwargs: [group],
            )
            item = loop_item_service.create(
                db, project.id, owner.id, LoopItemCreate(title="Concurrent decision")
            )
            loop_item_service.update(
                db,
                item.id,
                owner.id,
                LoopItemUpdate(version=item.version, assignee_group_id=group["id"]),
            )
            dispatch = db.query(LoopItemExecution).filter_by(loop_item_id=item.id).one()
            assert db.connection().get_isolation_level() == "REPEATABLE READ"
            old_version = dispatch.version
            with Session(engine) as heartbeat:
                heartbeat.query(LoopItemExecution).filter_by(id=dispatch.id).update(
                    {LoopItemExecution.version: LoopItemExecution.version + 1},
                    synchronize_session=False,
                )
                heartbeat.commit()
            assert db.get(LoopItemExecution, dispatch.id).version == old_version

            decision = dict(
                project_id=project.id,
                item_id=item.id,
                user_id=owner.id,
                dispatch_id=dispatch.runtime_origin_context["dispatch_id"],
                manager_agent_id=manager.id,
                idempotency_key="review-work",
                target_status="in_review",
                reason="Work is ready for review",
            )
            apply_collaboration_manager_decision(db, **decision)
            db.refresh(dispatch)
            assert dispatch.status == "completed"
            assert dispatch.termination_reason == "manager_status_decision"
            assert item.status == "in_review"
            completed_version = dispatch.version
            apply_collaboration_manager_decision(db, **decision)
            db.refresh(dispatch)
            assert dispatch.version == completed_version
    finally:
        engine.dispose()


def test_concurrent_issue_creation_refreshes_preloaded_project_sequence(
    mysql_url: str,
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add(User(id=1, user_name="project-owner", password_hash="unused"))
            db.add(
                Kind(
                    id=11,
                    kind="CollaborationWorkspace",
                    name="space-11",
                    namespace="default",
                    user_id=1,
                    is_active=True,
                    json=workspace_kind_payload(
                        name="space-11",
                        description="",
                        namespace="default",
                        public_id=str(uuid.uuid4()),
                        is_default=False,
                    ),
                )
            )
            db.commit()
            project = cloud_project_service.create(
                db, 1, CloudProjectCreate(name="Concurrent Issues", workspace_id="11")
            )
            project_id, project_key = project.id, project.project_key

        ready = Barrier(2, timeout=10)

        def create_issue(index: int) -> str:
            with Session(engine, autoflush=False) as db:
                project = cloud_project_service.get(db, project_id, 1)
                user = db.get(User, 1)
                assert project.next_item_number == 1
                ready.wait()
                created = loop_item_provider_router.create(
                    db, project, user, LoopItemCreate(title=f"Issue {index}")
                )
                return created.internal_item.id

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(create_issue, index) for index in range(2)]
            item_ids = [future.result(timeout=30) for future in futures]
        with Session(engine) as db:
            assert set(item_ids) == {f"{project_key}-1", f"{project_key}-2"}
            assert db.get(CloudProject, project_id).next_item_number == 3
            assert (
                db.query(LoopItem).filter_by(cloud_project_id=project_id).count() == 2
            )
    finally:
        engine.dispose()


def test_independent_issues_initialize_assignments_without_gap_locks(
    mysql_url: str,
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add(User(id=1, user_name="project-owner", password_hash="unused"))
            db.add(
                Kind(
                    id=11,
                    kind="CollaborationWorkspace",
                    name="space-11",
                    namespace="default",
                    user_id=1,
                    is_active=True,
                    json=workspace_kind_payload(
                        name="space-11",
                        description="",
                        namespace="default",
                        public_id=str(uuid.uuid4()),
                        is_default=False,
                    ),
                )
            )
            db.commit()
            project_ids = [
                cloud_project_service.create(
                    db,
                    1,
                    CloudProjectCreate(name=f"Independent {index}", workspace_id="11"),
                ).id
                for index in range(2)
            ]

        inserting = Barrier(2, timeout=10)

        def synchronize(
            _db: sa.Connection,
            _cursor: Any,
            statement: str,
            _params: Any,
            context: Any,
            _many: bool,
        ) -> None:
            if not statement.startswith("INSERT INTO loop_items"):
                return
            values = context.compiled_parameters[0]
            if values.get("resource_type") == "comment":
                # Both real transactions reach their first assignment insert.
                inserting.wait()

        def create_issue(project_id: str) -> str:
            with Session(engine, autoflush=False) as db:
                project = cloud_project_service.get(db, project_id, 1)
                user = db.get(User, 1)
                created = loop_item_provider_router.create(
                    db, project, user, LoopItemCreate(title="Independent Issue")
                )
                return created.internal_item.id

        sa.event.listen(engine, "before_cursor_execute", synchronize)
        try:
            with ThreadPoolExecutor(max_workers=2) as pool:
                futures = [pool.submit(create_issue, key) for key in project_ids]
                issue_ids = [future.result(timeout=30) for future in futures]
        finally:
            sa.event.remove(engine, "before_cursor_execute", synchronize)

        with Session(engine) as db:
            for issue_id in issue_ids:
                event = db.query(LoopItemComment).filter_by(loop_item_id=issue_id).one()
                assert event.metadata_json["action"] == "assign"
                assert event.metadata_json["target_type"] == "human"
                assert event.metadata_json["target_id"] == "1"
                rows = (
                    db.query(LoopItemActiveAssignment)
                    .filter_by(parent_id=issue_id)
                    .all()
                )
                assert len(rows) == 2
                assert {row.loop_item_id for row in rows if row.loop_item_id} == {
                    event.id
                }
                assert db.get(LoopItem, issue_id).assignee_user_id == 1
    finally:
        engine.dispose()


def test_existing_issue_assignments_refresh_prelock_repeatable_read_snapshot(
    mysql_url: str,
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    try:
        Base.metadata.create_all(engine)
        with Session(engine) as db:
            db.add_all(
                User(id=key, user_name=f"member-{key}", password_hash="unused")
                for key in (1, 2, 3)
            )
            project = CloudProject(
                id="1",
                public_id=str(uuid.uuid4()),
                project_key="ASSIGN",
                name="Assignment history",
                created_by_user_id=1,
            )
            db.add(project)
            db.flush()
            db.add(
                LoopItem(
                    id="ASSIGN-1",
                    cloud_project_id=project.id,
                    title="Concurrent assignment",
                    created_by_user_id=1,
                    assignee_user_id=1,
                )
            )
            db.flush()
            issue_assignment_service.record(
                db,
                project_id=project.id,
                issue_id="ASSIGN-1",
                member_type="human",
                member_id="1",
                assigned_by_user_id=1,
                workflow_step=None,
                notify=False,
                trigger="default",
                initial_assignment=True,
            )
            db.commit()

        snapshot_ready = Barrier(2, timeout=10)

        def reassign(member_id: int) -> None:
            with Session(engine, autoflush=False) as db:
                assert (
                    db.query(LoopItemComment).filter_by(loop_item_id="ASSIGN-1").count()
                    == 1
                )
                snapshot_ready.wait()
                issue_assignment_service.record(
                    db,
                    project_id="1",
                    issue_id="ASSIGN-1",
                    member_type="human",
                    member_id=str(member_id),
                    assigned_by_user_id=1,
                    workflow_step=None,
                    notify=False,
                    trigger="manual",
                )
                db.commit()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(reassign, key) for key in (2, 3)]
            for future in futures:
                future.result(timeout=30)
        with Session(engine) as db:
            active = issue_assignment_service.active_for_issue(db, "ASSIGN-1")
            assert len(active) == 1
            assert active[0].member_id in {"2", "3"}
            comments = (
                db.query(LoopItemComment).filter_by(loop_item_id="ASSIGN-1").all()
            )
            retired = [
                row.metadata_json["assignment_event_id"]
                for row in comments
                if row.metadata_json["action"] == "unassign"
            ]
            assert len(comments) == 5
            assert len(retired) == len(set(retired)) == 2
            rows = (
                db.query(LoopItemActiveAssignment).filter_by(parent_id="ASSIGN-1").all()
            )
            assert len(rows) == 2
            assert {row.loop_item_id for row in rows if row.loop_item_id} == {
                active[0].id
            }
    finally:
        engine.dispose()


def test_independent_project_creation_does_not_lock_absent_parent_grants(
    mysql_url: str,
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        db.add(User(id=1, user_name="project-owner", password_hash="unused"))
        for workspace_id in (11, 12):
            db.add(
                Kind(
                    id=workspace_id,
                    kind="CollaborationWorkspace",
                    name=f"space-{workspace_id}",
                    namespace="default",
                    user_id=1,
                    is_active=True,
                    json=workspace_kind_payload(
                        name=f"space-{workspace_id}",
                        description="",
                        namespace="default",
                        public_id=str(uuid.uuid4()),
                        is_default=False,
                    ),
                )
            )
        db.commit()

    ready = Barrier(2, timeout=10)

    def synchronize(
        _db: sa.Connection,
        _cursor: Any,
        statement: str,
        _params: Any,
        context: Any,
        _many: bool,
    ) -> None:
        if not statement.startswith("INSERT INTO resource_members"):
            return
        values = context.compiled_parameters[0] if context.compiled_parameters else {}
        if (
            values.get("resource_type") == "CloudProject"
            and values.get("entity_type") == "workspace"
        ):
            ready.wait()

    def create_project(workspace_id: int) -> str:
        with Session(engine) as db:
            project = cloud_project_service.create(
                db,
                1,
                CloudProjectCreate(
                    name="Concurrent project", workspace_id=str(workspace_id)
                ),
            )
            parent = (
                db.query(ResourceMember)
                .filter_by(
                    resource_type="CloudProject",
                    resource_id=int(project.id),
                    entity_type="workspace",
                    entity_id=str(workspace_id),
                )
                .one()
            )
            assert parent.role == "Owner" and parent.status == "approved"
            assert collaboration_permission_service.check(
                db, 1, "execute", project.id
            ).allowed
            return project.id

    sa.event.listen(engine, "before_cursor_execute", synchronize)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(create_project, workspace_id) for workspace_id in (11, 12)
            ]
            assert len({future.result(timeout=20) for future in futures}) == 2
    finally:
        sa.event.remove(engine, "before_cursor_execute", synchronize)
        engine.dispose()


def test_initial_assignments_in_independent_projects_do_not_lock_empty_ranges(
    mysql_url: str,
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    Base.metadata.create_all(engine)
    with Session(engine) as db:
        owner = User(id=1, user_name="assignment-owner", password_hash="unused")
        db.add(owner)
        db.flush()
        project_ids = []
        for index in range(2):
            project = CloudProject(
                public_id=str(uuid.uuid4()),
                project_key=f"ASSIGN{index}",
                name=f"Assignment {index}",
                created_by_user_id=1,
                metadata_json={},
            )
            authorize_project(db, project)
            project_ids.append(project.id)
        db.commit()

    ready = Barrier(2, timeout=10)

    def synchronize(_db, _cursor, statement, _params, context, _many) -> None:
        if not statement.startswith("INSERT INTO loop_items"):
            return
        values = context.compiled_parameters[0] if context.compiled_parameters else {}
        if values.get("resource_type") == "comment":
            ready.wait()

    def create_issue(project_id: str) -> str:
        with Session(engine, autoflush=False) as db:
            project = cloud_project_service.get(db, project_id, 1)
            user = db.get(User, 1)
            result = loop_item_provider_router.create(
                db, project, user, LoopItemCreate(title="Concurrent first assignment")
            )
            return result.internal_item.id

    # Independent Issues must both reach their first assignment insert without
    # waiting for a range lock held by the other transaction.
    sa.event.listen(engine, "before_cursor_execute", synchronize)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(create_issue, project_id) for project_id in project_ids
            ]
            errors = [future.exception(timeout=30) for future in futures]
            assert not any(errors), f"Concurrent first assignments failed: {errors!r}"
            issue_ids = [future.result(timeout=30) for future in futures]
        with Session(engine) as db:
            comments = (
                db.query(LoopItemComment)
                .filter(LoopItemComment.loop_item_id.in_(issue_ids))
                .all()
            )
            assert len(comments) == 2
            assert all(
                comment.metadata_json["target_id"] == "1" for comment in comments
            )
            rows = (
                db.query(LoopItemActiveAssignment)
                .filter(LoopItemActiveAssignment.parent_id.in_(issue_ids))
                .all()
            )
            assert len(rows) == 4
            assert {row.loop_item_id for row in rows if row.loop_item_id} == {
                comment.id for comment in comments
            }
    finally:
        sa.event.remove(engine, "before_cursor_execute", synchronize)
        engine.dispose()


@pytest.mark.parametrize("same_identity", [False, True])
def test_concurrent_resource_grants_do_not_lock_absent_rows(
    mysql_url: str, same_identity: bool
) -> None:
    engine = sa.create_engine(mysql_url, isolation_level="REPEATABLE READ")
    ResourceMember.__table__.create(engine)
    ready = Barrier(2, timeout=10)

    def synchronize(_db, _cursor, statement, _params, _context, _many) -> None:
        if statement.startswith("INSERT INTO resource_members"):
            ready.wait()

    def authorize(resource_id: int) -> int:
        with Session(engine) as db:
            # Authentication and permission checks can establish an older snapshot.
            assert db.query(ResourceMember.id).count() == 0
            grant = ensure_resource_grant(
                db,
                workspace_id=11,
                resource_type="Team",
                resource_id=resource_id,
                added_by_user_id=1,
                role=BaseRole.Developer,
            )
            grant_id = grant.id
            db.commit()
            return grant_id

    sa.event.listen(engine, "before_cursor_execute", synchronize)
    try:
        identities = (101, 101 if same_identity else 102)
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(authorize, identity) for identity in identities]
            ids = [future.result(timeout=20) for future in futures]
        assert len(set(ids)) == (1 if same_identity else 2)
        with Session(engine) as db:
            grants = db.query(ResourceMember).all()
            assert len(grants) == len(set(identities))
            assert {grant.resource_id for grant in grants} == set(identities)
            assert all(
                grant.role == "Developer"
                and grant.status == "approved"
                and grant.entity_type == "workspace"
                and grant.entity_id == "11"
                and grant.user_id == 0
                for grant in grants
            )
    finally:
        sa.event.remove(engine, "before_cursor_execute", synchronize)
        engine.dispose()


@pytest.mark.parametrize("interrupted_ddl", [False, True])
def test_populated_v1_database_preserves_records_and_both_backend_writers(
    mysql_url, interrupted_ddl
):
    engine = sa.create_engine(mysql_url)
    Base.metadata.create_all(engine)
    if interrupted_ddl:
        with engine.begin() as db:
            db.exec_driver_sql("ALTER TABLE loop_items ADD workspace_id INT NULL")
            db.exec_driver_sql(
                "ALTER TABLE loop_items ADD membership_mode VARCHAR(16) NOT NULL DEFAULT 'inherit'"
            )
            db.exec_driver_sql(
                "CREATE TABLE collaboration_permission_migration_backup (id INT PRIMARY KEY, entity VARCHAR(32), entity_id VARCHAR(64), `values` JSON)"
            )
    with Session(engine) as db:
        owner = User(user_name="legacy-owner", password_hash="unused", is_active=True)
        outsider = User(
            user_name="legacy-outsider", password_hash="unused", is_active=True
        )
        db.add_all([owner, outsider])
        db.flush()
        space = Kind(
            kind="CollaborationWorkspace",
            name="Legacy space",
            namespace="default",
            user_id=owner.id,
            is_active=True,
            json=workspace_kind_payload(
                name="Legacy space",
                description="",
                namespace="default",
                public_id=str(uuid.uuid4()),
                is_default=False,
            ),
        )
        db.add(space)
        db.flush()
        project = CloudProject(
            id="1001",
            name="Existing project",
            created_by_user_id=owner.id,
            public_id=str(uuid.uuid4()),
            project_key="LEGACY",
            metadata_json={"tags": ["keep"]},
        )
        db.add(project)
        db.flush()
        db.add_all(
            [
                ResourceMember.create(
                    resource_type="Workspace",
                    resource_id=space.id,
                    entity_id=str(owner.id),
                    role="Owner",
                    status="approved",
                ),
                ResourceMember.create(
                    resource_type="CloudProject",
                    resource_id=1001,
                    entity_type="workspace",
                    entity_id=str(space.id),
                    role="Owner",
                    status="approved",
                ),
                ResourceMember.create(
                    resource_type="CloudProject",
                    resource_id=1001,
                    entity_id=str(owner.id),
                    role="Owner",
                    status="approved",
                ),
            ]
        )
        agent = ProjectChatAgent(
            cloud_project_id=project.id,
            name="Legacy Agent",
            created_by_user_id=owner.id,
            metadata_json={"runtime": "codex", "visibility": "creator_admin"},
        )
        db.add(agent)
        db.commit()
        db.refresh(owner)
        db.refresh(outsider)
        db.refresh(project)
        original = [
            dict(row)
            for row in db.execute(sa.select(ResourceMember.__table__)).mappings()
        ]
        statements = []

        def capture(_db, _cursor, statement, _params, context, _many):
            # SQLAlchemy renders a SELECT with a CTE using the WITH prefix.
            compiled = context.compiled
            statements.append(
                (statement, compiled is not None and compiled.statement.is_select)
            )

        sa.event.listen(engine, "before_cursor_execute", capture)
        try:
            projects = list_project_responses(db, owner)
            assert len(statements) == 4
            spaces = list_workspace_responses(db, owner.id)
            assert len(projects) == len(spaces) == 1
            assert projects[0].access_role == "Maintainer"
            assert spaces[0].project_count == 1
            assert list_project_responses(db, outsider) == []
            assert project.membership_mode == "inherit"
            management = collaboration_permission_service.check(
                db, owner.id, "manage", project.id
            )
            assert management.allowed and management.role == BaseRole.Maintainer
            agents = project_chat_service.list_agents(
                db, user_id=owner.id, project_id=project.id
            )
            assert len(agents) == 1 and agents[0].can_use
            assert collaboration_permission_service.check(
                db, owner.id, "execute", project.id
            ).allowed
        finally:
            sa.event.remove(engine, "before_cursor_execute", capture)
        assert not [statement for statement, read_only in statements if not read_only]
        assert [
            dict(row)
            for row in db.execute(sa.select(ResourceMember.__table__)).mappings()
        ] == original
        created = cloud_project_service.create(
            db,
            owner.id,
            CloudProjectCreate(
                name="Created by new backend",
                workspace_id=str(space.id),
                membership_mode="restricted",
            ),
        )
        old_parent = (
            db.query(ResourceMember)
            .filter_by(
                resource_type="CloudProject",
                resource_id=int(created.id),
                entity_type="workspace",
                status="approved",
            )
            .one()
        )
        assert old_parent.entity_id == str(space.id) and old_parent.role == "Owner"
        legacy_second = CloudProject(
            id="1002",
            name="Later v1 creation",
            created_by_user_id=owner.id,
            public_id=str(uuid.uuid4()),
            project_key="LEGACY2",
            metadata_json={"tags": []},
        )
        db.add(legacy_second)
        db.flush()
        db.add(
            ResourceMember.create(
                resource_type="CloudProject",
                resource_id=1002,
                entity_type="workspace",
                entity_id=str(space.id),
                role="Owner",
                status="approved",
            )
        )
        db.commit()
        db.refresh(owner)
        statements.clear()
        sa.event.listen(engine, "before_cursor_execute", capture)
        try:
            projects = list_project_responses(db, owner)
        finally:
            sa.event.remove(engine, "before_cursor_execute", capture)
        assert len(statements) == 4
        assert not [statement for statement, read_only in statements if not read_only]
        assert {row.id for row in projects} == {
            "1001",
            "1002",
            created.id,
        }
        assert db.get(CloudProject, "1001").metadata_json == {"tags": ["keep"]}
    engine.dispose()
