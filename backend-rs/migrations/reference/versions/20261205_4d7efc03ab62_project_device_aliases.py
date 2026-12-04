"""Install the indexed device alias projection.

Revision ID: 4d7efc03ab62
Revises: f49df4b74c7d
"""

from alembic import op
from sqlalchemy.engine import Connection

from app.db.mysql_migration_steps import apply_mysql_migration_steps

revision = "4d7efc03ab62"
down_revision = "f49df4b74c7d"
branch_labels = None
depends_on = None


def install_mysql_alias_projection(bind: Connection) -> None:
    apply_mysql_migration_steps(bind, __file__, revision, "upgrade")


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
        apply_mysql_migration_steps(bind, __file__, revision, "downgrade")
    elif bind.dialect.name == "sqlite":
        from app.models.device_identity_alias import remove_sqlite_alias_projection

        remove_sqlite_alias_projection(bind)
