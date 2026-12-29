# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Prepare isolated MySQL prerequisites and inspect committed Kind cache state."""

import json
import os
import re
import sys

from redis import Redis
from sqlalchemy.engine import make_url


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError("Requires isolated MySQL wegent_test")
    from app.db.session import SessionLocal
    from app.models.kind import Kind
    from app.models.task import TaskResource

    data = json.load(sys.stdin)
    name, owner, action = data["name"], data["owner"], data["action"]
    if not re.fullmatch(r"e2e-kind-[a-f0-9]{12}", name):
        raise ValueError("Invalid fixture name")
    scope = dict(user_id=owner, namespace="default")
    with SessionLocal() as db:
        devices = db.query(Kind).filter_by(**scope, kind="Device", name=name)
        tasks = db.query(TaskResource).filter_by(**scope, kind="Task", name=name)
        if action == "device":
            db.add(
                Kind(
                    **scope,
                    kind="Device",
                    name=name,
                    is_active=True,
                    json={
                        "kind": "Device",
                        "metadata": {"name": name},
                        "spec": {"deviceId": name},
                    },
                )
            )
        elif action == "alias":
            doc = devices.one().json
            print(json.dumps([doc[key]["displayName"] for key in ("spec", "metadata")]))
        elif action == "cleanup":
            tasks.delete()
            devices.delete()
        elif action == "running":
            team = db.query(Kind).filter_by(**scope, kind="Team", name=name).one()
            db.add(
                TaskResource(
                    **scope,
                    kind="Task",
                    name=name,
                    json={
                        "kind": "Task",
                        "metadata": {"name": name},
                        "spec": {
                            "teamRef": {"name": team.name, "namespace": "default"}
                        },
                        "status": {"status": "RUNNING"},
                    },
                )
            )
            with Redis.from_url(os.environ["REDIS_URL"]) as cache:
                for kind, key in (("Bot", name), ("Ghost", name + "-ghost")):
                    row = db.query(Kind).filter_by(**scope, kind=kind, name=key).one()
                    payload = {
                        col: getattr(row, col)
                        for col in (
                            "id",
                            "user_id",
                            "kind",
                            "namespace",
                            "name",
                            "json",
                            "is_active",
                        )
                    }
                    payload.update(
                        created_at=row.created_at.isoformat(),
                        updated_at=row.updated_at.isoformat(),
                    )
                    cache.setex(
                        f"kind:v2:data:{kind}:{row.id}", 300, json.dumps(payload)
                    )
                    cache.setex(
                        f"kind:v2:idx:personal:{kind}:{owner}:default:{key}",
                        300,
                        row.id,
                    )
                    if kind == "Ghost":
                        print(json.dumps(row.id))
        elif action == "deleted":
            keys = []
            for kind, key in (("Bot", name), ("Ghost", name + "-ghost")):
                record = data[kind]
                if (
                    db.query(Kind)
                    .filter_by(**scope, kind=kind, name=key, id=record)
                    .count()
                ):
                    raise RuntimeError(f"{kind} row survived deletion")
                keys.extend(
                    [
                        f"kind:v2:data:{kind}:{record}",
                        f"kind:v2:idx:personal:{kind}:{owner}:default:{key}",
                    ]
                )
            with Redis.from_url(os.environ["REDIS_URL"]) as cache:
                print(json.dumps(cache.exists(*keys)))
        else:
            raise ValueError("Unknown fixture action")
        db.commit()


if __name__ == "__main__":
    main()
