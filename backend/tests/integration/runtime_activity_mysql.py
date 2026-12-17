"""CI-covered MySQL checks for concurrent Runtime activity projection."""

import os
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event, get_ident
from unittest.mock import patch

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import Session

from alembic import command
from alembic.config import Config
from app.core.config import settings
from app.models.delivery import CloudProject, LoopItem
from app.models.loop_item_execution import LoopItemExecution
from app.models.project_chat_message import ProjectChatMessage
from app.services.loop_item_executions.runtime_identity import execution_runtime_task_id
from app.services.loop_item_executions.service import loop_item_execution_service
from app.services.project_chat.service import project_chat_service


def verify_reply_runtime_lock_order(
    engine: Engine, with_execution: bool, transition: str = "runtime"
) -> None:
    """A reply holding Issue must not deadlock with an incoming runtime event."""
    task_id = f"lock-order-{with_execution}-{transition}"
    with Session(engine, expire_on_commit=False) as setup:
        if setup.get(CloudProject, "project-1") is None:
            setup.add(CloudProject(id="project-1", name="Lock order project"))
            setup.flush()
        setup.add(LoopItem(id=task_id, cloud_project_id="project-1", title=task_id))
        setup.add(
            ProjectChatMessage(
                message_id=task_id,
                project_id="project-1",
                task_id=task_id,
                sender_type="agent",
                sender_id="agent",
                runtime_device_id="runtime-device",
                runtime_task_id=task_id,
                status="streaming",
                content="",
            )
        )
        run = (
            LoopItemExecution(
                loop_item_id=task_id,
                cloud_project_id="project-1",
                status={"accept": "claimed", "reject": "pending_approval"}.get(
                    transition, "running"
                ),
                executor_owner_user_id=1,
            )
            if with_execution
            else None
        )
        if run is not None:
            setup.add(run)
        setup.commit()
        execution_id = run.id if run is not None else None
    held, runtime_waiting = Event(), Event()
    runtime_thread = []

    def observe(_connection, _cursor, statement, _parameters, _context, _many):
        if (
            runtime_thread
            and get_ident() == runtime_thread[0]
            and "FROM loop_items" in statement
            and "FOR UPDATE" in statement
        ):
            runtime_waiting.set()

    def reply():
        with Session(engine) as db:
            db.query(LoopItem).filter_by(id=task_id).with_for_update().one()
            held.set()
            assert runtime_waiting.wait(10), "Runtime never reached its Issue lock"
            if execution_id:
                db.query(LoopItemExecution).filter_by(
                    id=execution_id
                ).with_for_update().one()
            row = project_chat_service._streaming_activity_for_runtime(
                db, "runtime-device", task_id
            )
            row.content += "reply"
            db.commit()

    def runtime():
        runtime_thread.append(get_ident())
        assert held.wait(10)
        with Session(engine) as db:
            if transition == "terminal":
                assert loop_item_execution_service._transition_terminal(
                    db,
                    execution_id=execution_id,
                    terminal_status="cancelled",
                    note=None,
                    content=None,
                    commit=False,
                )
            elif transition == "accept":
                run = db.get(LoopItemExecution, execution_id)
                assert loop_item_execution_service.accept_runtime_and_open_activity(
                    db,
                    execution_id=execution_id,
                    runtime_device_id="runtime-device",
                    runtime_task_id=execution_runtime_task_id(run),
                    prompt=None,
                )
            elif transition == "reject":
                assert loop_item_execution_service.reject(
                    db, execution_id=execution_id, user_id=1
                )
            elif execution_id:
                assert loop_item_execution_service._lock_runtime_event_execution(
                    db, execution_id=execution_id, event_seq=1
                )
            row = project_chat_service._streaming_activity_for_runtime(
                db, "runtime-device", task_id
            )
            db.query(LoopItem).filter_by(id=task_id).with_for_update().one()
            row.content += "runtime"
            db.commit()

    event.listen(engine, "before_cursor_execute", observe)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(reply), pool.submit(runtime)]
            for future in futures:
                future.result(timeout=20)
    finally:
        event.remove(engine, "before_cursor_execute", observe)
    with Session(engine) as db:
        assert (
            db.query(ProjectChatMessage).filter_by(message_id=task_id).one().content
            == "replyruntime"
        )
        if transition in {"terminal", "reject"}:
            assert db.get(LoopItemExecution, execution_id).status == "cancelled"
    print(
        "MySQL: reply/runtime lock order is serialized "
        f"with_execution={with_execution} transition={transition}"
    )


def verify_independent_runtime_tasks(engine: Engine) -> None:
    """Absent runtime events must not gap-lock another task's first activity."""
    ready = Barrier(2, timeout=10)

    def open_activity(index: int) -> None:
        task_id = f"member-{index}"
        with Session(engine, autoflush=False) as db:
            assert (
                project_chat_service._streaming_activity_for_runtime(
                    db,
                    "runtime-device",
                    task_id,
                    device_ids=["runtime-device", "app-record-1"],
                )
                is None
            )
            ready.wait()
            db.add(
                ProjectChatMessage(
                    message_id=task_id,
                    client_message_id=task_id,
                    project_id="project-1",
                    task_id="ISSUE-1",
                    sender_type="agent",
                    sender_id=task_id,
                    runtime_device_id="runtime-device",
                    runtime_task_id=task_id,
                    status="streaming",
                    content="",
                )
            )
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(open_activity, index) for index in range(2)]
        for future in futures:
            future.result(timeout=20)
    with Session(engine) as db:
        assert db.query(ProjectChatMessage).count() == 2
    print("MySQL: independent first activities persist without absent-row gap locks")


def verify_existing_activity_serialization(engine: Engine) -> None:
    """Concurrent stream updates must still read the row after its owner commits."""
    ready = Barrier(2, timeout=10)

    def append_result(value: str) -> None:
        with Session(engine, autoflush=False) as db:
            # Establish the same pre-lock snapshot used by request authorization.
            previous = (
                db.query(ProjectChatMessage).filter_by(message_id="member-0").one()
            )
            ready.wait()
            row = project_chat_service._streaming_activity_for_runtime(
                db, "runtime-device", "member-0"
            )
            assert row is not None
            assert row.id == previous.id
            row.content += value
            db.commit()

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(append_result, value) for value in ("A", "B")]
        for future in futures:
            future.result(timeout=20)
    with Session(engine) as db:
        row = db.query(ProjectChatMessage).filter_by(message_id="member-0").one()
        assert row.content in {"AB", "BA"}, row.content
    print("MySQL: existing stream updates retain row serialization and both results")


def verify_final_content_after_concurrent_history(
    engine: Engine, identity: str
) -> None:
    """A stale event transaction must observe the history winner before repair."""
    task_id = f"continued-member-{identity}"
    with Session(engine, expire_on_commit=False) as setup:
        execution = LoopItemExecution(
            loop_item_id="ISSUE-1",
            cloud_project_id="project-1",
            runtime_device_id="runtime-device",
            runtime_task_id=task_id,
            status="running",
            last_event_seq=10,
        )
        setup.add(execution)
        setup.flush()
        activity = ProjectChatMessage(
            message_id=f"{task_id}-reply",
            client_message_id=f"{task_id}-reply",
            trigger_message_id=f"{task_id}-user",
            project_id="project-1",
            task_id="ISSUE-1",
            sender_type="agent",
            sender_id="worker",
            sender_name="Worker",
            runtime_device_id="runtime-device",
            runtime_task_id=task_id,
            status="streaming",
            content="",
            metadata_json={
                "execution_id": execution.id,
                **({} if identity == "client" else {"runtime_turn_id": "turn-2"}),
            },
        )
        setup.add(activity)
        setup.commit()
        activity_id, execution_id = activity.id, execution.id
    with Session(engine, expire_on_commit=False, autoflush=False) as event_db:
        observed = event_db.get(ProjectChatMessage, activity_id)
        assert observed is not None and observed.status == "streaming"
        with Session(engine) as history_db:
            root = history_db.get(LoopItemExecution, execution_id)
            root.status = "completed"
            completed = history_db.get(ProjectChatMessage, activity_id)
            completed.status = "completed"
            completed.metadata_json = {
                **completed.metadata_json,
                "run_status": "completed",
                "runtime_turn_id": "turn-2",
                "runtime_completed_at": 1000,
            }
            history_db.commit()
        projected = project_chat_service.project_runtime_event(
            event_db,
            device_id="runtime-device",
            runtime_task_id=task_id,
            event_name="response.completed",
            payload={
                "subtaskId": "old-turn" if identity == "wrong_turn" else "turn-2",
                "clientUserMessageId": f"{task_id}-user",
                "eventSeq": 10 if identity == "old_sequence" else 12,
                "data": {"text": "The continued member's complete answer"},
            },
        )
        accepted = identity in {"bound", "client"}
        if accepted:
            assert (
                projected is not None
            ), "Concurrent history must not discard final text"
            assert projected[0].content == "The continued member's complete answer"
        else:
            assert projected is None
    with Session(engine) as verify:
        expected = "The continued member's complete answer" if accepted else ""
        assert verify.get(ProjectChatMessage, activity_id).content == expected
        assert verify.get(LoopItemExecution, execution_id).last_event_seq == (
            12 if accepted else 10
        )
    print(
        f"MySQL: concurrent history completion identity={identity} accepted={accepted}"
    )


def main() -> None:
    url = make_url(os.environ["RUNTIME_ACTIVITY_TEST_MYSQL_URL"])
    if url.get_backend_name() != "mysql" or url.host not in {
        "mysql",
        "127.0.0.1",
        "localhost",
    }:
        raise ValueError("Only an explicitly configured local/CI MySQL is allowed")
    database = "test_runtime_activity_" + uuid.uuid4().hex
    admin = create_engine(url.set(database=None), isolation_level="AUTOCOMMIT")
    engine = None
    created = False
    try:
        with admin.connect() as connection:
            connection.exec_driver_sql(f"CREATE DATABASE `{database}`")
            created = True
        target = url.set(database=database)
        # Runtime projection also writes to tables owned by the migrations.
        with patch.object(
            settings, "DATABASE_URL", target.render_as_string(hide_password=False)
        ):
            command.upgrade(Config("alembic.ini"), "head")
        engine = create_engine(target, isolation_level="REPEATABLE READ")
        verify_independent_runtime_tasks(engine)
        verify_existing_activity_serialization(engine)
        for with_execution in (False, True):
            verify_reply_runtime_lock_order(engine, with_execution)
        for transition in ("terminal", "accept", "reject"):
            verify_reply_runtime_lock_order(
                engine, with_execution=True, transition=transition
            )
        for identity in ("bound", "client", "wrong_turn", "old_sequence"):
            verify_final_content_after_concurrent_history(engine, identity)
    finally:
        if engine is not None:
            engine.dispose()
        if created:
            with admin.connect() as connection:
                connection.exec_driver_sql(f"DROP DATABASE `{database}`")
        admin.dispose()


if __name__ == "__main__":
    main()
