"""Install the indexed device alias projection.

Revision ID: 4d7efc03ab62
Revises: f49df4b74c7d
"""

import json
from pathlib import Path

from alembic import op
from sqlalchemy.engine import Connection

revision = "4d7efc03ab62"
down_revision = "f49df4b74c7d"
branch_labels = None
depends_on = None


def _apply_mysql_steps(bind: Connection, direction: str) -> None:
    path = Path(__file__).resolve().parents[2] / "revisions" / f"{revision}.json"
    steps = json.loads(path.read_text(encoding="utf-8"))[direction]
    for step in steps:
        when = step.get("when")
        if when is not None:
            nonzero = bool(bind.exec_driver_sql(when["query"]).scalar_one())
            if nonzero != when["nonzero"]:
                continue
        for statement in step["sql"]:
            bind.exec_driver_sql(statement)


def install_mysql_alias_projection(bind: Connection) -> None:
    _apply_mysql_steps(bind, "upgrade")


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        install_mysql_alias_projection(bind)
    elif bind.dialect.name == "sqlite":
        from app.models.device_identity_alias import install_sqlite_alias_projection

        install_sqlite_alias_projection(bind)


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        _apply_mysql_steps(bind, "downgrade")
    elif bind.dialect.name == "sqlite":
        from app.models.device_identity_alias import remove_sqlite_alias_projection

        remove_sqlite_alias_projection(bind)
