"""Index team skill substring search.

Revision ID: 319ab98f54f1
Revises: d72be4c081af

Drain writers running earlier application versions before upgrading. The
projection is maintained by the Kind write transaction in the new version.
"""

from alembic import op

from app.db.skill_search_schema import downgrade_search_schema, upgrade_search_schema

revision = "319ab98f54f1"
down_revision = "d72be4c081af"
branch_labels = None
depends_on = None


def upgrade() -> None:
    upgrade_search_schema(op.get_bind())


def downgrade() -> None:
    downgrade_search_schema(op.get_bind())
