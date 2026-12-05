"""Seed the ACP public Shell."""

import json

from alembic import op
from sqlalchemy import text
from sqlalchemy.engine import Connection

revision = "7ef1392c6bd0"
down_revision = "713d5afc0a27"
branch_labels = None
depends_on = None

_SCOPE = "user_id=0 AND kind='Shell' AND name='ACP' AND namespace='default'"


def seed(connection: Connection) -> None:
    payload = {
        "apiVersion": "agent.wecode.io/v1",
        "kind": "Shell",
        "metadata": {
            "name": "ACP",
            "namespace": "default",
            "labels": {"type": "local_engine"},
            "migrationSource": revision,
        },
        "spec": {
            "shellType": "ACP",
            "supportModel": [],
            "baseImage": "ghcr.io/wecode-ai/wegent-executor:latest",
        },
        "status": {"state": "Available"},
    }
    connection.execute(
        text(
            "INSERT INTO kinds "
            "(user_id,kind,name,namespace,json,is_active,created_at,updated_at) "
            "SELECT 0,'Shell','ACP','default',:payload,1,CURRENT_TIMESTAMP,"
            "CURRENT_TIMESTAMP WHERE NOT EXISTS "
            f"(SELECT 1 FROM kinds WHERE {_SCOPE})"
        ),
        {"payload": json.dumps(payload)},
    )


def upgrade() -> None:
    seed(op.get_bind())


def downgrade() -> None:
    bind = op.get_bind()
    marker = "JSON_EXTRACT(json,'$.metadata.migrationSource')"
    if bind.dialect.name != "sqlite":
        marker = f"JSON_UNQUOTE({marker})"
    bind.execute(
        text(f"DELETE FROM kinds WHERE {_SCOPE} AND {marker}=:revision"),
        {"revision": revision},
    )
