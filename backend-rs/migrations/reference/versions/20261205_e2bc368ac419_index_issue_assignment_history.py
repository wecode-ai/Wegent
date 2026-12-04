"""Index assignment history without scanning unrelated Issue comments.

Revision ID: e2bc368ac419
Revises: 4d7efc03ab62
"""

from alembic import op
from sqlalchemy.engine import Connection

from app.db.mysql_migration_steps import apply_mysql_migration_steps

revision = "e2bc368ac419"
down_revision = "4d7efc03ab62"
branch_labels = None
depends_on = None


def install_mysql_assignment_history_index(bind: Connection) -> None:
    apply_mysql_migration_steps(bind, __file__, revision, "upgrade")


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        install_mysql_assignment_history_index(bind)


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "mysql":
        apply_mysql_migration_steps(bind, __file__, revision, "downgrade")
