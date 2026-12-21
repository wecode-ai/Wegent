"""Hold a real task row lock for the browser project-deletion E2E."""

import json
import os
import sys

from sqlalchemy.engine import make_url


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError(
            "Project deletion E2E requires the isolated MySQL wegent_test database"
        )

    from app.db.session import SessionLocal
    from app.stores import tasks as task_stores

    fixture = json.loads(sys.stdin.readline())
    with SessionLocal() as db:
        owner_id = int(fixture["owner_id"])
        task = task_stores.task_store.get_by_id_for_update(
            db, task_id=int(fixture["task_id"]), owner_user_id=owner_id
        )
        if (
            task is None
            or task.kind != "Task"
            or task.user_id != owner_id
            or task.project_id != int(fixture["project_id"])
        ):
            raise RuntimeError("Project deletion lock fixture did not match the task")
        print("locked", flush=True)
        sys.stdin.read()
        db.rollback()


if __name__ == "__main__":
    main()
