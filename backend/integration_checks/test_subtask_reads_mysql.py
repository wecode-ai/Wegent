# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

import os
from collections.abc import Iterator
from uuid import uuid4

import pytest
from sqlalchemy import Engine, create_engine, event, select, update
from sqlalchemy.engine import make_url
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.models.subtask import Subtask, SubtaskRole, SubtaskStatus
from app.models.task import TaskResource
from app.stores.tasks.sqlalchemy_subtask_store import SqlAlchemySubtaskStore


@pytest.fixture
def mysql_engine() -> Iterator[Engine]:
    url = make_url(os.environ["SUBTASK_TEST_MYSQL_URL"])
    schema = f"subtask_reads_{uuid4().hex}"
    admin = create_engine(url, isolation_level="AUTOCOMMIT")
    engine = create_engine(url.set(database=schema), isolation_level="READ COMMITTED")
    try:
        with admin.connect() as connection:
            connection.exec_driver_sql(f"CREATE DATABASE `{schema}`")
        Subtask.__table__.create(engine)
        TaskResource.__table__.create(engine)
        yield engine
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.exec_driver_sql(f"DROP DATABASE IF EXISTS `{schema}`")
        admin.dispose()


def _subtask(
    subtask_id: int,
    message_id: int,
    *,
    role: SubtaskRole = SubtaskRole.ASSISTANT,
    status: SubtaskStatus = SubtaskStatus.COMPLETED,
    result: dict[str, str] | None = None,
) -> Subtask:
    return Subtask(
        id=subtask_id,
        task_id=7,
        user_id=8,
        team_id=1,
        title="message",
        bot_ids=[],
        role=role,
        message_id=message_id,
        status=status,
        result=result,
    )


def test_latest_assistant_uses_one_read_committed_snapshot(
    mysql_engine: Engine,
) -> None:
    with Session(mysql_engine) as seed:
        seed.add(_subtask(96, 1))
        seed.commit()

    store = SqlAlchemySubtaskStore()
    with Session(mysql_engine) as reader, mysql_engine.begin() as writer:
        connection = reader.connection()
        assert connection.get_isolation_level() == "READ COMMITTED"
        assert connection.exec_driver_sql("SELECT CONNECTION_ID()").scalar() != (
            writer.exec_driver_sql("SELECT CONNECTION_ID()").scalar()
        )
        reads: list[str] = []

        def delete_after_first_read(_conn, _cur, sql, _params, _context, _many):
            reads.append(sql)
            if len(reads) == 1:
                updated = writer.execute(
                    update(Subtask)
                    .where(Subtask.id == 96)
                    .values(status=SubtaskStatus.DELETE)
                )
                assert updated.rowcount == 1
                writer.commit()

        event.listen(connection, "after_cursor_execute", delete_after_first_read)
        try:
            latest = store.get_latest_assistant_by_statuses(
                reader, task_id=7, statuses=[SubtaskStatus.COMPLETED]
            )
        finally:
            event.remove(connection, "after_cursor_execute", delete_after_first_read)

        # The commit comes between the old ID and payload reads. A single read
        # may see the prior COMPLETED version, but never the newer DELETE.
        assert latest is not None
        assert (latest.id, latest.status) == (96, SubtaskStatus.COMPLETED)
        assert len(reads) == 1
        assert (
            store.get_latest_assistant_by_statuses(
                reader, task_id=7, statuses=[SubtaskStatus.COMPLETED]
            )
            is None
        )


def test_latest_assistant_for_update_refreshes_and_locks(mysql_engine: Engine) -> None:
    with Session(mysql_engine) as seed:
        seed.add(_subtask(96, 1))
        seed.commit()

    with Session(mysql_engine) as reader, Session(mysql_engine) as writer:
        cached = reader.get(Subtask, 96)
        assert cached is not None
        writer.execute(update(Subtask).where(Subtask.id == 96).values(prompt="updated"))
        writer.commit()
        assert cached.prompt is None

        latest = SqlAlchemySubtaskStore().get_latest_assistant_by_statuses(
            reader, task_id=7, statuses=[SubtaskStatus.COMPLETED], for_update=True
        )
        assert latest is cached
        assert latest.prompt == "updated"

        locking_read = select(Subtask.id).where(Subtask.id == 96)
        with pytest.raises(OperationalError) as error:
            writer.execute(locking_read.with_for_update(nowait=True))
        assert error.value.orig.args[0] == 3572  # ER_LOCK_NOWAIT
        writer.rollback()
        reader.rollback()
        assert writer.scalar(locking_read.with_for_update(nowait=True)) == 96


def test_subtask_reads_handle_large_payloads_with_small_sort_buffer(
    mysql_engine: Engine,
) -> None:
    payload = {"value": "x" * 1_000_000}
    with Session(mysql_engine) as seed:
        seed.add(TaskResource(id=7, user_id=8, kind="Task", name="task", json={}))
        seed.add_all(
            [
                _subtask(91, 9, result=payload),
                _subtask(96, 9, result=payload),
                _subtask(97, 10, status=SubtaskStatus.DELETE, result=payload),
                _subtask(98, 11, role=SubtaskRole.USER, result=payload),
                _subtask(99, 8, result=payload),
            ]
        )
        seed.commit()

    store = SqlAlchemySubtaskStore()
    with Session(mysql_engine) as db:
        db.connection().exec_driver_sql("SET SESSION sort_buffer_size = 32768")
        db.connection().exec_driver_sql(
            "SET SESSION optimizer_switch = 'derived_merge=on'"
        )
        latest = store.get_latest_assistant_by_statuses(
            db, task_id=7, statuses=[SubtaskStatus.COMPLETED], owner_user_id=8
        )
        assert latest is not None and latest.id == 96
        assert latest.result == payload
        assert "contexts" not in latest.__dict__
        assert (
            store.get_latest_assistant_by_statuses(
                db, task_id=7, statuses=[SubtaskStatus.COMPLETED], owner_user_id=9
            )
            is None
        )

        rows = store.list_by_task_desc(db, task_id=7, owner_user_id=8)
        assert [row.id for row in rows] == [98, 97, 96, 91, 99]
        assert all(
            row.result == payload and "contexts" not in row.__dict__ for row in rows
        )
