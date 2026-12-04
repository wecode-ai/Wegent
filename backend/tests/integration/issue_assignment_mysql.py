"""CI-covered assignment concurrency checks using the application's MySQL engines."""

import asyncio
import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from threading import Barrier

from alembic.config import Config
from alembic.script import ScriptDirectory
from sqlalchemy import create_engine, event, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import Session


def seed(engine: Engine) -> None:
    from app.db.base import Base
    from app.models.delivery import CloudProject, LoopItem, LoopNode
    from app.models.kind import Kind
    from app.models.project import Project
    from app.models.task import TaskResource
    from app.models.user import User

    Base.metadata.create_all(
        engine,
        tables=[
            User.__table__,
            Kind.__table__,
            Project.__table__,
            TaskResource.__table__,
            LoopNode.__table__,
        ],
    )
    migration = ScriptDirectory.from_config(Config("alembic.ini")).get_revision(
        "e2bc368ac419"
    )
    with engine.begin() as connection:
        migration.module.install_mysql_assignment_history_index(connection)
    with Session(engine) as db:
        db.add_all(
            User(id=index, user_name=f"member-{index}", password_hash="unused")
            for index in (1, 2, 3)
        )
        db.add(CloudProject(id="project", name="Assignment concurrency"))
        db.add_all(
            CloudProject(id=f"project-{index}", name=f"Project {index}")
            for index in (1, 2)
        )
        db.flush()
        db.add_all(
            LoopItem(id=key, cloud_project_id="project", title=key)
            for key in ("independent-0", "independent-1", "shared")
        )
        db.commit()


def record(db: Session, issue_id: str, member_id: str = "1") -> bool:
    from app.services.issue_assignments import issue_assignment_service

    _, created = issue_assignment_service.record(
        db,
        project_id="project",
        issue_id=issue_id,
        member_type="user",
        member_id=member_id,
        assigned_by_user_id=1,
        workflow_step=None,
        notify=False,
        trigger="manual",
    )
    return created


def verify_historical_assignment_reads(engine: Engine) -> None:
    """The indexed predicate returns the old MySQL JSON results in the same order."""
    from app.models.delivery import LoopItemComment, loop_datetime_is_unset
    from app.services.issue_assignments import (
        ASSIGNMENT_EVENT_TYPE,
        issue_assignment_service,
    )

    with Session(engine) as db:
        examples = (
            (None, None),
            ({"event_type": None}, None),
            ({"event_type": "assignment"}, None),
            ({"event_type": "assignment "}, None),
            ({"event_type": "Assignment"}, None),
            ({"event_type": ["assignment"]}, None),
            ({"event_type": "assignment"}, datetime(1970, 1, 1, 0, 0, 1)),
            ({"event_type": "assignment"}, datetime(2025, 1, 1)),
        )
        for number, (document, deleted_at) in enumerate(examples):
            db.add(
                LoopItemComment(
                    id=f"historical-comment-{number}",
                    loop_item_id="shared",
                    metadata_json=document,
                    deleted_at=deleted_at,
                )
            )
        db.flush()
        legacy = (
            db.query(LoopItemComment.id)
            .filter(
                LoopItemComment.loop_item_id == "shared",
                loop_datetime_is_unset(LoopItemComment.deleted_at),
                LoopItemComment.metadata_json["event_type"].as_string()
                == ASSIGNMENT_EVENT_TYPE,
            )
            .order_by(LoopItemComment.created_at, LoopItemComment.id)
            .all()
        )
        indexed = issue_assignment_service._assignment_comments(db, ["shared"])
        assert [comment.id for comment in indexed] == [row.id for row in legacy]
        assert len(indexed) == 3
        db.rollback()
    print("MySQL: indexed history preserves historical JSON and soft deletion")


def verify_independent_issues(engine: Engine) -> None:
    """Both absent history reads must finish before either comment is inserted."""
    ready = Barrier(2, timeout=10)

    def synchronize(connection, cursor, statement, parameters, context, many):
        if (
            statement.startswith("SELECT")
            and "loop_items.loop_item_id IN" in statement
            and "FOR UPDATE" in statement
            and not connection.info.get("assignment_barrier_entered")
        ):
            connection.info["assignment_barrier_entered"] = True
            ready.wait()

    def assign(index: int) -> bool:
        with Session(engine) as db:
            created = record(db, f"independent-{index}")
            db.commit()
            return created

    event.listen(engine, "after_cursor_execute", synchronize)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(assign, index) for index in range(2)]
            assert [future.result(timeout=20) for future in futures] == [True, True]
    finally:
        event.remove(engine, "after_cursor_execute", synchronize)
    print("MySQL: independent Issue assignments commit without gap-lock deadlocks")


def verify_same_issue(engine: Engine) -> None:
    """Pre-lock snapshots cannot duplicate an assignment of the same member."""
    from app.models.user import User
    from app.services.issue_assignments import issue_assignment_service

    ready = Barrier(2, timeout=10)

    def assign() -> bool:
        with Session(engine) as db:
            assert db.query(User.id).filter_by(id=1).scalar() == 1
            ready.wait()
            created = record(db, "shared")
            db.commit()
            return created

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(assign) for _ in range(2)]
        assert sorted(future.result(timeout=20) for future in futures) == [False, True]
    with Session(engine) as db:
        assignments = issue_assignment_service.active_for_issue(db, "shared")
        assert len(assignments) == 1
        assert assignments[0].member_id == "1"
    print("MySQL: the Issue row lock preserves assignment deduplication")


def verify_reassignment_and_rollback(engine: Engine) -> None:
    """A pre-existing snapshot sees committed reassignment; rollback preserves it."""
    from app.models.delivery import LoopItemActiveAssignment, LoopItemComment
    from app.models.user import User
    from app.services.issue_assignments import issue_assignment_service

    with Session(engine) as first:
        assert first.query(User.id).filter_by(id=1).scalar() == 1
        with Session(engine) as second:
            assert record(second, "shared", "2")
            second.commit()
        assert record(first, "shared", "1")
        first.commit()
    with Session(engine) as db:
        assignments = issue_assignment_service.active_for_issue(db, "shared")
        assert len(assignments) == 1
        assert assignments[0].member_id == "1"
        original_event = assignments[0].id
        original_count = db.query(LoopItemComment).count()
        assert record(db, "shared", "2")
        db.rollback()
    with Session(engine) as db:
        assignments = issue_assignment_service.active_for_issue(db, "shared")
        assert [assignment.id for assignment in assignments] == [original_event]
        assert db.query(LoopItemComment).count() == original_count
        index = db.query(LoopItemActiveAssignment).filter_by(parent_id="shared").all()
        assert sorted(row.loop_item_id for row in index if row.loop_item_id) == [
            original_event
        ]
    print("MySQL: reassignment stays current and rollback retains events and index")


async def verify_async_isolation() -> None:
    from app.db.session import get_async_engine

    engine = get_async_engine()
    try:
        async with engine.connect() as connection:
            result = await connection.exec_driver_sql("SELECT @@transaction_isolation")
            assert result.scalar_one() == "READ-COMMITTED"
    finally:
        await engine.dispose()
    print("MySQL: the asynchronous engine uses the same committed-read policy")


def verify_independent_initial_assignments(engine: Engine) -> None:
    """Force both first-comment inserts to overlap without retries."""
    from app.models.delivery import LoopItem, LoopItemActiveAssignment
    from app.services.issue_assignments import issue_assignment_service

    ready = Barrier(2, timeout=10)

    def synchronize(connection, cursor, statement, parameters, context, executemany):
        if (
            statement.startswith("INSERT INTO loop_items")
            and parameters.get("resource_type") == "comment"
        ):
            ready.wait()

    def create(index: int) -> None:
        with Session(engine, autoflush=False) as db:
            issue = LoopItem(
                id=f"ISSUE-{index}",
                cloud_project_id=f"project-{index}",
                title="Concurrent first assignment",
                status="pending",
                created_by_user_id=1,
            )
            db.add(issue)
            db.flush()
            issue_assignment_service.record(
                db,
                project_id=issue.cloud_project_id,
                issue_id=issue.id,
                member_type="human",
                member_id="1",
                assigned_by_user_id=1,
                workflow_step=None,
                notify=True,
                trigger="default",
                initial_assignment=True,
            )
            db.commit()

    event.listen(engine, "before_cursor_execute", synchronize)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(create, index) for index in (1, 2)]
            for future in futures:
                future.result(timeout=20)
    finally:
        event.remove(engine, "before_cursor_execute", synchronize)
    with Session(engine) as db:
        active = issue_assignment_service.active_for_issues(db, ["ISSUE-1", "ISSUE-2"])
        assert all(len(events) == 1 for events in active.values())
        assert all(events[0].member_id == "1" for events in active.values())
        assert (
            db.query(LoopItemActiveAssignment)
            .filter(LoopItemActiveAssignment.parent_id.in_(["ISSUE-1", "ISSUE-2"]))
            .count()
            == 4
        )
    print("MySQL: independent first assignments and their indexes commit concurrently")


def verify_existing_assignment_serialization(engine: Engine) -> None:
    """A pre-lock snapshot must not hide another committed reassignment."""
    from app.models.delivery import LoopItem, LoopItemActiveAssignment
    from app.services.issue_assignments import issue_assignment_service

    ready = Barrier(2, timeout=10)

    def assign(member_id: str) -> None:
        with Session(engine, autoflush=False) as db:
            assert db.get(LoopItem, "ISSUE-1") is not None
            ready.wait()
            issue_assignment_service.record(
                db,
                project_id="project-1",
                issue_id="ISSUE-1",
                member_type="human",
                member_id=member_id,
                assigned_by_user_id=1,
                workflow_step=None,
                notify=True,
                trigger="manual",
            )
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(assign, member) for member in ("2", "3")]
        for future in futures:
            future.result(timeout=20)
    with Session(engine) as db:
        active = issue_assignment_service.active_for_issue(db, "ISSUE-1")
        assert len(active) == 1
        assert active[0].member_id in {"2", "3"}
        assert db.query(LoopItemActiveAssignment).count() == 4
    print("MySQL: existing Issue assignments retain serialized current reads")


def verify_independent_reassignments(engine: Engine) -> None:
    """An unrelated uncommitted history must not block reassignment."""
    from app.models.delivery import LoopItem
    from app.services.issue_assignments import issue_assignment_service

    # Sparse comments among many Issue rows reproduce the index-merge plan
    # that waited on another Issue's history in the platform E2E suite.
    with Session(engine) as db:
        db.add_all(
            LoopItem(id=f"sparse-{index}", cloud_project_id="project", title="Sparse")
            for index in range(2000)
        )
        db.add_all(
            LoopItem(id=key, cloud_project_id="project", title=key)
            for key in ("reassign-0", "reassign-1")
        )
        db.commit()
        assert record(db, "reassign-0")
        assert record(db, "reassign-1")
        db.commit()
    with Session(engine) as holder, Session(engine) as independent:
        assert record(holder, "reassign-0", "2")
        independent.execute(text("SET SESSION innodb_lock_wait_timeout = 2"))
        assert record(independent, "reassign-1", "2")
        independent.commit()
        holder.rollback()
    with Session(engine) as db:
        active = issue_assignment_service.active_for_issues(
            db, ["reassign-0", "reassign-1"]
        )
        assert [event.member_id for event in active["reassign-0"]] == ["1"]
        assert [event.member_id for event in active["reassign-1"]] == ["2"]
    print("MySQL: unrelated uncommitted histories do not block reassignment")


def main() -> None:
    url = make_url(os.environ["ISSUE_ASSIGNMENT_TEST_MYSQL_URL"])
    if url.get_backend_name() != "mysql" or url.host not in {
        "mysql",
        "127.0.0.1",
        "localhost",
    }:
        raise ValueError("Only an explicitly configured local/CI MySQL is allowed")
    database = "test_issue_assignment_" + uuid.uuid4().hex
    admin = create_engine(url.set(database=None), isolation_level="AUTOCOMMIT")
    engine = None
    created = False
    try:
        with admin.connect() as connection:
            connection.exec_driver_sql(f"CREATE DATABASE `{database}`")
            created = True
        # Configure before importing application modules so both real factories run.
        os.environ["DATABASE_URL"] = url.set(database=database).render_as_string(
            hide_password=False
        )
        from app.db.session import engine

        seed(engine)
        verify_historical_assignment_reads(engine)
        # Retain the upstream regression at MySQL's default isolation as well.
        repeatable_engine = engine.execution_options(isolation_level="REPEATABLE READ")
        verify_independent_initial_assignments(repeatable_engine)
        verify_existing_assignment_serialization(repeatable_engine)
        verify_independent_issues(engine)
        verify_same_issue(engine)
        verify_reassignment_and_rollback(engine)
        verify_independent_reassignments(engine)
        with engine.connect() as connection:
            assert (
                connection.exec_driver_sql(
                    "SELECT @@transaction_isolation"
                ).scalar_one()
                == "READ-COMMITTED"
            )
        asyncio.run(verify_async_isolation())
    finally:
        if engine is not None:
            engine.dispose()
        if created:
            with admin.connect() as connection:
                connection.exec_driver_sql(f"DROP DATABASE `{database}`")
        admin.dispose()


if __name__ == "__main__":
    main()
