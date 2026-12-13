"""Real MySQL Issue comment atomicity, ordering, and journal contracts."""

from collections.abc import Iterator
from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
import sqlalchemy as sa
from sqlalchemy.orm import Session

from app.db.base import Base
from app.models.kind import Kind
from app.models.user import User
from app.schemas.delivery import LoopItemCreate


@pytest.fixture
def member_comment(
    mysql_url: str, monkeypatch: pytest.MonkeyPatch
) -> Iterator[SimpleNamespace]:
    from app.models.resource_member import ResourceMember
    from app.services.loop_items.service import loop_item_service
    from tests.services.test_loop_item_assignment import _make_project

    monkeypatch.setattr(
        "app.core.async_utils.schedule_async_task", lambda task: task.close()
    )
    pushed = []
    monkeypatch.setattr(
        "app.services.project_chat.issue_comments.push_project_chat_message",
        pushed.append,
    )
    engine = sa.create_engine(mysql_url, isolation_level="READ COMMITTED")
    Base.metadata.create_all(engine)
    try:
        with Session(engine, expire_on_commit=False) as db:
            owner = User(user_name="comment-owner", password_hash="unused")
            member = User(user_name="comment-member", password_hash="unused")
            db.add_all([owner, member])
            db.commit()
            project = _make_project(db, owner)
            item = loop_item_service.create(
                db, project.id, owner.id, LoopItemCreate(title="Member comment")
            )
            grant = ResourceMember.create(
                resource_type="CloudProject",
                resource_id=int(project.id),
                entity_id=str(member.id),
                role="Developer",
                status="approved",
            )
            db.add(grant)
            db.commit()
            request = dict(
                user_id=member.id,
                user_name=member.user_name,
                project_id=str(project.id),
                item_id=item.id,
                body="Member public reply",
            )
            yield SimpleNamespace(
                engine=engine,
                db=db,
                request=request,
                grant_id=grant.id,
                item_id=item.id,
                pushed=pushed,
            )
    finally:
        engine.dispose()


@pytest.mark.parametrize("code", [1213, 1205])
def test_comment_failure_preserves_current_permissions_and_atomicity(
    member_comment: SimpleNamespace, code: int
) -> None:
    from fastapi import HTTPException
    from pymysql.err import OperationalError as MysqlOperationalError
    from sqlalchemy.exc import OperationalError

    from app.models.delivery import StandInCommentEvent
    from app.models.project_chat_message import ProjectChatMessage
    from app.models.resource_member import ResourceMember
    from app.services.project_chat.issue_comments import add_issue_comment

    case = member_comment
    injected = False

    def fail_once(connection, cursor, statement, parameters, context, many):
        nonlocal injected
        if (
            not injected
            and statement.startswith("INSERT INTO loop_items")
            and ("stand_in_comment_event" in str(parameters))
        ):
            injected = True
            raise OperationalError(
                statement,
                parameters,
                MysqlOperationalError(code, "injected write conflict"),
            )

    def revoke(_db):
        with Session(case.engine) as writer:
            writer.delete(writer.get(ResourceMember, case.grant_id))
            writer.commit()

    sa.event.listen(case.engine, "before_cursor_execute", fail_once)
    sa.event.listen(case.db, "after_rollback", revoke, once=True)
    try:
        if code == 1213:
            with pytest.raises(HTTPException) as denied:
                add_issue_comment(case.db, **case.request)
            assert denied.value.status_code == 404
        else:
            with pytest.raises(OperationalError) as failed:
                add_issue_comment(case.db, **case.request)
            assert failed.value.orig.args[0] == 1205
            case.db.rollback()
    finally:
        sa.event.remove(case.engine, "before_cursor_execute", fail_once)
        sa.event.remove(case.db, "after_rollback", revoke)
    assert injected and case.pushed == []
    with Session(case.engine) as observer:
        assert (
            observer.query(ProjectChatMessage).filter_by(task_id=case.item_id).count()
            == 0
        )
        assert observer.query(StandInCommentEvent).count() == 0


def test_post_commit_failure_does_not_replay_comment_write(
    member_comment: SimpleNamespace, monkeypatch: pytest.MonkeyPatch
) -> None:
    from pymysql.err import OperationalError as MysqlOperationalError
    from sqlalchemy.exc import OperationalError

    from app.models.delivery import StandInCommentEvent
    from app.models.project_chat_message import ProjectChatMessage
    from app.services.project_chat.issue_comments import add_issue_comment

    def fail_after_commit(*_args, **_kwargs):
        raise OperationalError(None, None, MysqlOperationalError(1213, "after commit"))

    case = member_comment
    monkeypatch.setattr(
        "app.services.project_chat.service.publish_loop_item_changed", fail_after_commit
    )
    with pytest.raises(OperationalError):
        add_issue_comment(case.db, **case.request)
    assert case.pushed == []
    with Session(case.engine) as observer:
        assert (
            observer.query(ProjectChatMessage).filter_by(task_id=case.item_id).count()
            == 1
        )
        assert observer.query(StandInCommentEvent).count() == 2


@pytest.mark.parametrize("failure_stage", ["journal", "commit"])
def test_deadlock_rebuilds_one_atomic_comment_transaction(
    mysql_url: str, monkeypatch: pytest.MonkeyPatch, failure_stage: str
) -> None:
    from pymysql.err import OperationalError as MysqlOperationalError
    from sqlalchemy.exc import OperationalError

    from app.models.delivery import LoopItem, StandInCommentEvent
    from app.models.project_chat_message import ProjectChatMessage
    from app.schemas.delivery import LoopItemCreate
    from app.services.loop_items.service import loop_item_service
    from app.services.project_chat.issue_comments import add_issue_comment
    from tests.services.test_loop_item_assignment import _make_project

    monkeypatch.setattr("app.core.async_utils.schedule_async_task", lambda *args: None)
    pushed, changed = [], []
    monkeypatch.setattr(
        "app.services.project_chat.issue_comments.push_project_chat_message",
        pushed.append,
    )
    monkeypatch.setattr(
        "app.services.project_chat.service.publish_loop_item_changed",
        lambda db, **values: changed.append(values["item"].id),
    )
    engine = sa.create_engine(mysql_url, isolation_level="READ COMMITTED")
    Base.metadata.create_all(engine)
    injected = False

    def fail_once(connection, cursor, statement, parameters, context, many):
        nonlocal injected
        journal = statement.startswith("INSERT INTO loop_items") and (
            "stand_in_comment_event" in str(parameters)
        )
        commit = statement.startswith("UPDATE loop_items SET metadata=")
        if not injected and (journal if failure_stage == "journal" else commit):
            injected = True
            raise OperationalError(
                statement, parameters, MysqlOperationalError(1213, "injected deadlock")
            )

    try:
        with Session(engine, expire_on_commit=False) as db:
            owner = User(user_name="journal-retry-owner", password_hash="unused")
            db.add(owner)
            db.commit()
            project = _make_project(db, owner)
            item = loop_item_service.create(
                db, project.id, owner.id, LoopItemCreate(title="Atomic comment")
            )
            version = item.version
            changed.clear()
            sa.event.listen(engine, "before_cursor_execute", fail_once)
            try:
                result = add_issue_comment(
                    db,
                    user_id=owner.id,
                    user_name=owner.user_name,
                    project_id=str(project.id),
                    item_id=item.id,
                    body="One public reply",
                )
            finally:
                sa.event.remove(engine, "before_cursor_execute", fail_once)
            assert injected
            assert len(pushed) == 1 and pushed[0]["messageId"] == result["id"]
            assert changed == [item.id]
            with Session(engine) as observer:
                assert (
                    observer.query(ProjectChatMessage)
                    .filter_by(
                        project_id=str(project.id),
                        task_id=item.id,
                        content="One public reply",
                    )
                    .count()
                    == 1
                )
                assert (
                    observer.query(StandInCommentEvent)
                    .filter(
                        StandInCommentEvent.metadata_json["commentId"].as_string()
                        == result["id"]
                    )
                    .count()
                    == 2
                )
                assert observer.get(LoopItem, item.id).version == version + 1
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
