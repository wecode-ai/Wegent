# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Seed a long conversation in the isolated browser test database."""

import json
import os

from sqlalchemy.engine import make_url


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise ValueError(
            "Chat history fixture requires the isolated wegent_test database"
        )

    from app.db.session import SessionLocal
    from app.models.subtask import SubtaskRole, SubtaskStatus
    from app.services.task_fork_history import task_fork_history_resolver
    from app.stores.tasks import subtask_store, task_store

    data = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
    task_id = int(data["task_id"])
    with SessionLocal() as db:
        task = task_store.get_by_id(db, task_id=task_id)
        if task is None or task.json["spec"]["title"] != data["title"]:
            raise ValueError("Expected the chat history test task")
        first_id = task_fork_history_resolver.get_next_message_id(
            db, task_id=task_id, user_id=task.user_id, current_task=task
        )
        marker_prefix = data["marker_prefix"]
        for index in range(data["count"]):
            marker = f"{marker_prefix} message {index:03d}"
            user_message = index % 2 == 0
            subtask_store.create_subtask(
                db,
                user_id=task.user_id,
                task_id=task_id,
                team_id=data["team_id"],
                title=marker,
                bot_ids=[],
                role=SubtaskRole.USER if user_message else SubtaskRole.ASSISTANT,
                prompt=marker if user_message else None,
                result=None if user_message else {"value": marker},
                executor_namespace=None,
                executor_name=None,
                message_id=first_id + index,
                parent_id=None,
                status=SubtaskStatus.COMPLETED,
                progress=100,
                error_message=None,
            )
        db.commit()


if __name__ == "__main__":
    main()
