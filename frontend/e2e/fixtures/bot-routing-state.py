# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Seed pre-policy Bot documents and read back persisted routing in isolated CI."""

import json
import os
import re

from sqlalchemy.engine import make_url
from sqlalchemy.orm.attributes import flag_modified


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    data = json.loads(os.environ["WEGENT_ISOLATED_DATABASE_REQUEST"])
    prefix = data["prefix"]
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise ValueError("Requires isolated MySQL wegent_test")
    if not re.fullmatch(r"e2e-routing-[0-9]+", prefix):
        raise ValueError("Unexpected routing fixture")

    from app.db.session import SessionLocal
    from app.models.kind import Kind
    from app.models.task import TaskResource

    scope = dict(namespace="default", user_id=data["owner"], is_active=True)
    with SessionLocal() as db:
        if data["action"] == "rejected":
            task = (
                db.query(TaskResource)
                .filter_by(kind="Task", **scope)
                .filter(
                    TaskResource.json["spec"]["teamRef"]["name"].as_string()
                    == prefix + "-denied"
                )
                .one()
            )
            print(json.dumps({"id": task.id, "status": task.json["status"]["status"]}))
            return

        for role in ("leader", "worker", "denied"):
            bot = (
                db.query(Kind)
                .filter_by(kind="Bot", name=f"{prefix}-{role}", **scope)
                .one()
            )
            spec = bot.json["spec"]
            if data["action"] != "seed":
                print(
                    json.dumps(
                        {
                            key: spec.get(key)
                            for key in ("execution_policy", "model_policy", "modelRef")
                        }
                    )
                )
                return
            spec["execution_policy"] = {"mode": "user_select"}
            spec["model_policy"] = data["policies"][role]
            spec["modelRef"] = (
                {"name": prefix + "-expired", "namespace": "default"}
                if role == "leader"
                else None
            )
            if role == "worker":
                spec["agent_config"] = {
                    "env": {
                        "model": "openai",
                        "model_id": "obsolete-worker",
                        "api_key": "mock-stale",
                    }
                }
            flag_modified(bot, "json")
        db.commit()


if __name__ == "__main__":
    main()
