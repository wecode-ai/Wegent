"""Add transactional project coordination source storage."""

from alembic import op
from sqlalchemy import text
from sqlalchemy.engine import Connection

revision = "4c0fb7b48c93"
down_revision = "bc18e753f209"
branch_labels = None
depends_on = None

_CREATE = (
    "CREATE TABLE IF NOT EXISTS project_coordination_clock (project_id "
    "VARCHAR(64) NOT NULL, last_seq BIGINT NOT NULL DEFAULT 0, PRIMARY KEY "
    "(project_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
    "CREATE TABLE IF NOT EXISTS project_coordination_changes (project_id "
    "VARCHAR(64) NOT NULL, source_kind VARCHAR(16) NOT NULL, entity_id "
    "VARCHAR(64) NOT NULL, issue_id VARCHAR(64) NOT NULL, seq BIGINT NOT "
    "NULL, removed BOOLEAN NOT NULL, PRIMARY KEY "
    "(project_id,source_kind,entity_id), UNIQUE KEY "
    "uq_project_coordination_seq (project_id,seq)) ENGINE=InnoDB DEFAULT "
    "CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
)


def ensure_schema(connection: Connection) -> None:
    if connection.dialect.name == "mysql":
        for statement in _CREATE:
            connection.execute(text(statement))


def upgrade() -> None:
    ensure_schema(op.get_bind())


def downgrade() -> None:
    if op.get_bind().dialect.name == "mysql":
        op.execute("DROP TABLE IF EXISTS project_coordination_changes")
        op.execute("DROP TABLE IF EXISTS project_coordination_clock")
