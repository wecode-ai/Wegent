"""Index device reconciliation by native execution state."""

from alembic import op
from sqlalchemy import inspect, text
from sqlalchemy.engine import Connection

revision = "bc18e753f209"
down_revision = "7ef1392c6bd0"
branch_labels = None
depends_on = None

_TABLE = "loop_item_executions"
_COLUMN = "reconciliation_state"
_INDEX = "idx_exec_reconciliation"
_ONLINE = ", ALGORITHM=INPLACE, LOCK=NONE"


def ensure_schema(connection: Connection) -> None:
    if connection.dialect.name != "mysql":
        return
    inspector = inspect(connection)
    if not any(column["name"] == _COLUMN for column in inspector.get_columns(_TABLE)):
        connection.execute(
            text(
                "ALTER TABLE loop_item_executions "
                "ADD COLUMN reconciliation_state TINYINT GENERATED ALWAYS AS ("
                "CASE WHEN status NOT IN ('running','claimed','cancel_requested') "
                "OR runtime_task_id='' OR CAST(COALESCE(JSON_UNQUOTE("
                "CASE WHEN JSON_TYPE(JSON_EXTRACT(IF(JSON_VALID(execution_payload),"
                "execution_payload,'{}'),'$.runtime_selection'))='OBJECT' "
                "THEN JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,"
                "'{}'),'$.runtime_selection.executor_kind') "
                "ELSE JSON_EXTRACT(IF(JSON_VALID(execution_payload),execution_payload,"
                "'{}'),'$.executor_kind') END),'') AS BINARY) = CAST("
                "'collaboration_group_dispatch' AS BINARY) THEN 0 "
                "WHEN sync_state='stale' OR (status='claimed' "
                "AND observed_state='accepted') THEN 2 ELSE 1 END"
                ") VIRTUAL" + _ONLINE
            )
        )
    if not any(index["name"] == _INDEX for index in inspector.get_indexes(_TABLE)):
        connection.execute(
            text(
                "ALTER TABLE loop_item_executions ADD INDEX idx_exec_reconciliation "
                "(executor_owner_user_id,runtime_device_id,reconciliation_state,id)"
                + _ONLINE
            )
        )


def upgrade() -> None:
    ensure_schema(op.get_bind())


def downgrade() -> None:
    connection = op.get_bind()
    if connection.dialect.name != "mysql":
        return
    inspector = inspect(connection)
    if any(index["name"] == _INDEX for index in inspector.get_indexes(_TABLE)):
        op.execute("ALTER TABLE loop_item_executions DROP INDEX " + _INDEX + _ONLINE)
    if any(column["name"] == _COLUMN for column in inspector.get_columns(_TABLE)):
        op.execute("ALTER TABLE loop_item_executions DROP COLUMN " + _COLUMN + _ONLINE)
