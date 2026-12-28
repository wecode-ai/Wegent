"""Hold a real task row lock for the browser project-deletion E2E."""

import json
import os
import sys

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError(
            "Project deletion E2E requires the isolated MySQL wegent_test database"
        )

    fixture = json.loads(sys.stdin.readline())
    with create_engine(url).connect() as db:
        task = db.execute(
            text(
                "SELECT id FROM tasks WHERE id=:task_id AND user_id=:owner_id "
                "AND project_id=:project_id AND kind='Task' FOR UPDATE"
            ),
            {key: int(fixture[key]) for key in ("task_id", "owner_id", "project_id")},
        ).one_or_none()
        if task is None:
            raise RuntimeError("Project deletion lock fixture did not match the task")
        print("locked", flush=True)
        sys.stdin.read()
        db.rollback()


if __name__ == "__main__":
    main()
