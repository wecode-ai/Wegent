# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Prepare real Redis and MySQL state for the admin device E2E scenario."""

import json
import os
import sys
from secrets import randbelow
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from redis import Redis
from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection, make_url


def claim_execution(db: Connection, device, task_id: str, route: str) -> None:
    """Seed an already claimed local execution, without dispatching live work."""
    project = str(randbelow(9_000_000_000_000_000_000) + 1)
    workspace = db.execute(
        text(
            """
        INSERT INTO kinds(user_id,kind,namespace,name,json,is_active,created_at,updated_at)
        VALUES (:owner,'CollaborationWorkspace','default',:name,:payload,1,NOW(),NOW())
    """
        ),
        {
            "owner": device.user_id,
            "name": task_id,
            "payload": json.dumps(
                {
                    "apiVersion": "agent.wecode.io/v1",
                    "kind": "CollaborationWorkspace",
                    "metadata": {
                        "name": task_id,
                        "publicId": str(uuid4()),
                        "namespace": "default",
                        "createdByUserId": device.user_id,
                    },
                    "spec": {
                        "description": "",
                        "isDefault": False,
                        "executionEnvironment": {},
                    },
                    "status": {"state": "active", "version": 1},
                }
            ),
        },
    ).lastrowid
    params = dict(
        project=project,
        workspace=workspace,
        task=task_id,
        owner=device.user_id,
        route=route,
        instance=device.instance,
        device=device.id,
        item=str(uuid4()),
    )
    db.execute(
        text(
            """
        INSERT INTO loop_items(id,resource_type,name,description,created_by_user_id,status,next_item_number,metadata,created_at,updated_at)
        VALUES (:project,'project',:task,'',:owner,'active',1,JSON_OBJECT('membership_mode','inherit'),NOW(),NOW())
    """
        ),
        params,
    )
    db.execute(
        text(
            """
        INSERT INTO loop_items(id,resource_type,cloud_project_id,title,description,created_by_user_id,status,created_at,updated_at)
        VALUES (:item,'task',:project,:task,'',:owner,'in_progress',NOW(),NOW())
    """
        ),
        params,
    )
    db.execute(
        text(
            """
        INSERT INTO resource_members(resource_type,resource_id,entity_type,entity_id,user_id,role,status,requested_at,created_at,updated_at)
        VALUES ('CloudProject',:project,'workspace',:workspace,0,'Owner','approved',NOW(),NOW(),NOW()),
               ('CloudProject',:project,'user',:owner,:owner,'Maintainer','approved',NOW(),NOW(),NOW()),
               ('Device',:device,'workspace',:workspace,0,'Developer','approved',NOW(),NOW(),NOW()),
               ('Device',:device,'project',:project,0,'Developer','approved',NOW(),NOW(),NOW())
    """
        ),
        params,
    )
    db.execute(
        text(
            """
        INSERT INTO loop_item_executions(cloud_project_id,loop_item_id,assigner_user_id,executor_owner_user_id,
            execution_device_id,execution_environment,runtime_device_id,runtime_instance_id,runtime_task_id,
            status,claimed_at,heartbeat_at,lease_expires_at,error_message,execution_payload)
        VALUES (:project,:item,:owner,:owner,:route,'local',:route,:instance,:task,
            'claimed',NOW(),NOW(),DATE_ADD(NOW(), INTERVAL 5 MINUTE),'','')
    """
        ),
        params,
    )
    # The browser verifies the real API refuses deletion while this lease is active.
    assert (
        db.execute(
            text(
                """
        SELECT count(*) FROM resource_members WHERE status='approved' AND (
            (resource_type='CloudProject' AND resource_id=:project AND
                ((entity_type='user' AND entity_id=:owner AND role='Maintainer')
                OR (entity_type='workspace' AND entity_id=:workspace AND role='Owner')))
            OR (resource_type='Device' AND resource_id=:device AND role='Developer' AND
                ((entity_type='project' AND entity_id=:project)
                OR (entity_type='workspace' AND entity_id=:workspace))))
    """
            ),
            params,
        ).scalar_one()
        == 4
    )


def clear_execution(db: Connection, device, task_id: str, route: str) -> None:
    row = db.execute(
        text(
            """
        SELECT e.id, p.id AS project, m.entity_id AS workspace
        FROM loop_item_executions e JOIN loop_items p ON p.id=e.cloud_project_id
        JOIN resource_members m ON m.resource_type='CloudProject' AND m.resource_id=CAST(p.id AS UNSIGNED)
            AND m.entity_type='workspace' AND m.status='approved'
        WHERE e.executor_owner_user_id=:owner AND e.runtime_device_id=:route
            AND e.runtime_task_id=:task AND p.name=:task AND p.resource_type='project'
    """
        ),
        dict(owner=device.user_id, route=route, task=task_id),
    ).one()
    params = dict(
        id=row.id,
        project=row.project,
        workspace=row.workspace,
        device=device.id,
        task=task_id,
    )
    db.execute(text("DELETE FROM loop_item_executions WHERE id=:id"), params)
    db.execute(
        text(
            """
        DELETE FROM resource_members WHERE (resource_type='CloudProject' AND resource_id=:project)
            OR (resource_type='Device' AND resource_id=:device AND (
                (entity_type='project' AND entity_id=:project) OR (entity_type='workspace' AND entity_id=:workspace)))
    """
        ),
        params,
    )
    db.execute(text("DELETE FROM loop_items WHERE id=:project AND name=:task"), params)
    db.execute(
        text(
            "DELETE FROM kinds WHERE id=:workspace AND kind='CollaborationWorkspace' AND name=:task"
        ),
        params,
    )


def run_action(data: dict[str, Any]) -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if (
        url.host not in {"localhost", "127.0.0.1", "mysql"}
        or url.database != "wegent_test"
    ):
        raise RuntimeError("Expected the isolated E2E MySQL database")

    suffix = str(UUID(data["suffix"]))
    device_id = f"e2e-admin-delete-{suffix}"
    runtime_id = f"runtime-{suffix}"
    with create_engine(url).begin() as db:
        device = db.execute(
            text(
                """
            SELECT id,user_id,json->>'$.spec.runtimeInstanceId' AS instance FROM kinds
            WHERE id=:id AND kind='Device' AND namespace='default' AND name=:name
        """
            ),
            {"id": data["record_id"], "name": device_id},
        ).one()
        assert device.instance == runtime_id
        route = f"app-record-{device.id}"
        action = data["action"]
        if action == "expire":
            redis_url = os.environ["REDIS_URL"]
            if urlsplit(redis_url).hostname not in {"localhost", "127.0.0.1", "redis"}:
                raise RuntimeError("Expected the isolated E2E Redis server")
            with Redis.from_url(redis_url) as redis:
                redis.pexpire(f"device:online:{device.user_id}:{route}", 0)
            return
        if action == "claim_execution":
            claim_execution(db, device, device_id, route)
        elif action == "clear_execution":
            clear_execution(db, device, device_id, route)
        else:
            raise ValueError(f"Unknown fixture action {action}")


def main() -> None:
    if sys.argv[1:] == ["--serve"]:
        for line in sys.stdin:
            run_action(json.loads(line))
            print('admin-device-fixture:{"ok":true}', flush=True)
    else:
        run_action(json.load(sys.stdin))


if __name__ == "__main__":
    main()
