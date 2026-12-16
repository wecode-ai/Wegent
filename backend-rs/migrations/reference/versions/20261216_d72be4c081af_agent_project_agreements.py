"""Index existing project bindings by agent."""

from alembic import op

revision = "d72be4c081af"
down_revision = "c9f6ea420d17"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute(
            "CREATE INDEX idx_agent_projects ON loop_items (resource_type, (CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata,'$.wegent_team_id')) AS CHAR(24))), status, id, cloud_project_id)"
        )


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute("DROP INDEX idx_agent_projects ON loop_items")
