# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Arrange and verify real external-Issue index rows for Playwright tests."""

import argparse
import os

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection


def manage_index(db: Connection, project_id: str, action: str, present: bool) -> None:
    project = db.execute(
        text(
            """
        SELECT project_key, created_by_user_id, metadata->>'$.task_provider' AS provider
        FROM loop_items WHERE id=:id AND resource_type='project'
    """
        ),
        {"id": project_id},
    ).one()
    if project.provider not in {"github", "gitlab"}:
        raise ValueError("Expected the external E2E project")
    params = {
        "id": f"{project.project_key}-1",
        "project": project_id,
        "owner": project.created_by_user_id,
    }
    item = db.execute(
        text("SELECT cloud_project_id FROM loop_items WHERE id=:id"), params
    ).one_or_none()
    if item and item.cloud_project_id != project_id:
        raise ValueError("Index belongs to another project")
    if action == "seed":
        if item:
            raise ValueError("E2E index already exists")
        if present:
            # Deliberately contradict provider policy. A normal API write cannot create this state.
            db.execute(
                text(
                    """
                INSERT INTO loop_items
                (id,resource_type,cloud_project_id,title,description,created_by_user_id,metadata,created_at,updated_at)
                VALUES (:id,'task',:project,'External Issue index','',:owner,JSON_OBJECT('security_level','open'),NOW(),NOW())
            """
                ),
                params,
            )
    elif action == "check":
        if bool(item) != present:
            raise ValueError("External Issue index presence changed unexpectedly")
    elif action == "cleanup" and item:
        db.execute(
            text(
                "DELETE FROM loop_items WHERE id=:id AND cloud_project_id=:project AND resource_type='task'"
            ),
            params,
        )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["seed", "check", "cleanup"])
    parser.add_argument("project_id")
    parser.add_argument("presence", choices=["present", "absent"])
    args = parser.parse_args()
    if not os.environ.get("DATABASE_URL"):
        parser.error("DATABASE_URL must explicitly select the running E2E database")
    with create_engine(os.environ["DATABASE_URL"]).begin() as db:
        manage_index(db, args.project_id, args.action, args.presence == "present")
