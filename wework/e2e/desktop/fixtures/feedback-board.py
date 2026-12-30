# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""The project API generates IDs, but feedback targets a preconfigured ID."""

import json
import os
import sys
import uuid

from fixture_db import fixture_engine
from sqlalchemy import text


def seed(owner_id: int) -> None:
    project_id = int(os.environ["WEWORK_FEEDBACK_PROJECT_ID"])
    public_id = str(uuid.uuid4())
    payload = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "CollaborationWorkspace",
        "metadata": {
            "name": "Fixture",
            "namespace": "default",
            "publicId": str(uuid.uuid4()),
            "createdByUserId": owner_id,
        },
        "spec": {"description": "", "isDefault": False, "executionEnvironment": {}},
        "status": {"state": "active", "version": 1},
    }
    with fixture_engine().begin() as db:
        workspace_id = db.execute(
            text(
                """
            INSERT INTO kinds (kind,name,namespace,user_id,json,is_active,created_at,updated_at)
            VALUES ('CollaborationWorkspace',:name,'default',:owner,:payload,1,NOW(),NOW())
        """
            ),
            dict(
                name=f"fixture-{uuid.uuid4().hex}",
                owner=owner_id,
                payload=json.dumps(payload),
            ),
        ).lastrowid
        db.execute(
            text(
                """
            INSERT INTO loop_items (id,resource_type,public_id,project_key,name,description,
                created_by_user_id,status,next_item_number,storage_prefix,metadata,created_at,updated_at)
            VALUES (:id,'project',:public_id,'FEEDBACK','Desktop feedback','',:owner,
                'active',1,:prefix,JSON_OBJECT('membership_mode','inherit'),NOW(),NOW())
        """
            ),
            dict(
                id=project_id,
                public_id=public_id,
                owner=owner_id,
                prefix=f"projects/{public_id}",
            ),
        )
        db.execute(
            text(
                """
            INSERT INTO resource_members (resource_type,resource_id,entity_type,entity_id,user_id,
                role,status,requested_at,created_at,updated_at)
            VALUES ('CloudProject',:id,'workspace',:space,0,'Owner','approved',NOW(),NOW(),NOW()),
                   ('CloudProject',:id,'user',:owner,:owner,'Maintainer','approved',NOW(),NOW(),NOW())
        """
            ),
            dict(id=project_id, space=workspace_id, owner=owner_id),
        )

        rule = {
            "trigger_type": "event",
            "event_type": "task.created",
            "event_config": {
                "execution_target": "existing_issue",
                "tags": ["feedback"],
            },
            "dispatch_target": {"kind": "human", "id": str(owner_id)},
        }
        db.execute(
            text(
                """
                INSERT INTO loop_items (id,resource_type,cloud_project_id,description,
                    created_by_user_id,status,metadata,created_at,updated_at)
                VALUES (:id,'automation_rule',:project,'Feedback intake',:owner,
                    'enabled',:metadata,NOW(),NOW())
                """
            ),
            dict(
                id=str(uuid.uuid4()),
                project=str(project_id),
                owner=owner_id,
                metadata=json.dumps(rule),
            ),
        )


if __name__ == "__main__":
    seed(int(sys.argv[1]))
