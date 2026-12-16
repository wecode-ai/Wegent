"""Store project Web releases separately from personal DSH downloads."""

import json
from pathlib import Path

from alembic import op

revision = "e740c65d931b"
down_revision = "c9f6ea420d17"
branch_labels = None
depends_on = None


def _apply(direction: str) -> None:
    path = Path(__file__).resolve().parents[2] / "revisions" / f"{revision}.json"
    for change in json.loads(path.read_text(encoding="utf-8"))[direction]:
        for statement in change["sql"]:
            op.execute(statement)


def upgrade() -> None:
    _apply("upgrade")


def downgrade() -> None:
    _apply("downgrade")
