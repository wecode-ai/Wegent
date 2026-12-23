"""Index installed plugin IDs for access revocation, including legacy aliases."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.engine import Connection

revision = "b76c5148a2df"
down_revision = "a48dce2fe173"
branch_labels = None
depends_on = None

_COLUMN = "installed_plugin_id"
_INDEX = "idx_kinds_installed_plugin_id"
_ADD_COLUMN = (
    f"ADD COLUMN {_COLUMN} BIGINT GENERATED ALWAYS AS "
    "(IF(kind='InstalledPlugin', JSON_VALUE(json,'$.spec.pluginId' RETURNING SIGNED), NULL)) "
    f"VIRTUAL INVISIBLE COMMENT '{revision}'"
)
_ADD_INDEX = f"ADD INDEX {_INDEX} ({_COLUMN}, is_active) COMMENT '{revision}'"


def _ddl(change: str) -> str:
    return f"ALTER TABLE kinds {change}, ALGORITHM=INPLACE, LOCK=NONE"


def bootstrap(connection: Connection) -> None:
    """Fresh databases stamp head without running revisions."""
    if connection.dialect.name == "mysql":
        connection.execute(sa.text(_ddl(_ADD_COLUMN)))
        connection.execute(sa.text(_ddl(_ADD_INDEX)))


def _change(kind: str, name: str, add: str | None = None) -> None:
    if op.get_context().dialect.name != "mysql":
        return
    # MySQL can commit each ALTER before the revision stamp. Resume partial
    # upgrades and only remove objects marked by this revision on rollback.
    table = "COLUMNS" if kind == "COLUMN" else "STATISTICS"
    ddl = _ddl(add or f"DROP {kind} {name}").replace("'", "''")
    query = f"""
        SELECT CASE
            WHEN COUNT(*)=0 THEN '{"DO 0" if not add else ddl}'
            WHEN MAX(BINARY {kind}_COMMENT)=BINARY '{revision}'
                THEN '{"DO 0" if add else ddl}'
            ELSE {"NULL" if add else "'DO 0'"}
        END FROM information_schema.{table}
        WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' AND {kind}_NAME='{name}'
    """
    if op.get_context().as_sql:
        op.execute(f"SET @plugin_lookup_ddl = ({query})")
        op.execute("PREPARE plugin_lookup_stmt FROM @plugin_lookup_ddl")
        op.execute("EXECUTE plugin_lookup_stmt")
        op.execute("DEALLOCATE PREPARE plugin_lookup_stmt")
        return
    statement = op.get_bind().execute(sa.text(query)).scalar_one()
    if statement is None:
        raise RuntimeError(f"Conflicting definition for kinds.{name}")
    if statement != "DO 0":
        op.execute(statement)


def upgrade() -> None:
    _change("COLUMN", _COLUMN, _ADD_COLUMN)
    _change("INDEX", _INDEX, _ADD_INDEX)


def downgrade() -> None:
    _change("INDEX", _INDEX)
    _change("COLUMN", _COLUMN)
