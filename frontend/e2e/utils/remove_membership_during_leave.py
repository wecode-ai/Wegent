"""Commit a concurrent removal only once the leave request reaches its write."""

import os
import sys
import time

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url


def main(task_id: int, member_id: int) -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError("Concurrent removal requires the isolated wegent_test DB")

    # The plain membership check can read the committed row while the subsequent
    # UPDATE blocks on our uncommitted DELETE. Commit to exercise the 404 branch.
    with create_engine(url).begin() as db:
        result = db.execute(
            text(
                "DELETE FROM resource_members WHERE resource_type='Task' "
                "AND resource_id=:task AND entity_type='user' AND entity_id=:member "
                "AND status='approved' AND copied_resource_id=0"
            ),
            {"task": task_id, "member": str(member_id)},
        )
        if result.rowcount != 1:
            raise RuntimeError("Expected one approved task member")
        print("locked", flush=True)
        blocked = text(
            "SELECT 1 FROM performance_schema.data_lock_waits w "
            "JOIN performance_schema.threads t ON t.THREAD_ID=w.BLOCKING_THREAD_ID "
            "WHERE t.PROCESSLIST_ID=CONNECTION_ID() LIMIT 1"
        )
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            if db.scalar(blocked):
                return
            time.sleep(0.025)
        raise TimeoutError("Leave request did not wait for the membership row")


if __name__ == "__main__":
    main(int(sys.argv[1]), int(sys.argv[2]))
