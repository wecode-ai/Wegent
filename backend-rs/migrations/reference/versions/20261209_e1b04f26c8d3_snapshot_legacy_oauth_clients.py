"""Snapshot stored dynamic OAuth clients without changing user grants."""

import json
from pathlib import Path

from alembic import op

revision = "e1b04f26c8d3"
down_revision = "d91c4a7e2b50"
branch_labels = None
depends_on = None


def upgrade() -> None:
    manifest = Path(__file__).resolve().parents[2] / "revisions" / f"{revision}.json"
    for action in json.loads(manifest.read_text())["upgrade"]:
        for statement in action["sql"]:
            op.execute(statement)


def downgrade() -> None:
    # Refreshed grants may already reference these IDs. Older code ignores them.
    pass
