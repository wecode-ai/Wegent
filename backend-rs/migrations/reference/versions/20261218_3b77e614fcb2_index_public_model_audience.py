"""Index the effective audiences of active public models."""

import json
from pathlib import Path

from alembic import op

revision = "3b77e614fcb2"
down_revision = "d72be4c081af"
branch_labels = None
depends_on = None


def _run(direction: str) -> None:
    connection = op.get_bind()
    if connection.dialect.name != "mysql":
        return
    relative = Path("backend-rs/migrations/revisions/3b77e614fcb2.json")
    source = next(
        root / relative
        for root in Path(__file__).parents
        if (root / relative).is_file()
    )
    for step in json.loads(source.read_text(encoding="utf-8"))[direction]:
        condition = step.get("when")
        if condition and (
            bool(connection.exec_driver_sql(condition["query"]).scalar())
            != condition["nonzero"]
        ):
            continue
        for statement in step["sql"]:
            connection.exec_driver_sql(statement)


def upgrade() -> None:
    _run("upgrade")


def downgrade() -> None:
    _run("downgrade")
