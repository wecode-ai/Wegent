"""Index direct and inherited Ghost references."""

import sqlalchemy as sa
from alembic import op

revision = "a6ce3f190bd2"
down_revision = "e2f6c951a40b"
branch_labels = None
depends_on = None

_INDEX = "ix_kinds_ghost_reference"
_NAME = "referenced_ghost_name"
_NAMESPACE = "referenced_ghost_namespace"
_EXPRESSIONS = {
    _NAME: (
        "SUBSTR(CASE WHEN kind = 'Bot' "
        "AND LOWER(JSON_TYPE(json -> '$.spec.ghostRef.name')) IN ('string', 'text') "
        "THEN json ->> '$.spec.ghostRef.name' WHEN kind = 'Ghost' "
        "AND LOWER(JSON_TYPE(json -> '$.spec.baseGhostRef.name')) IN ('string', 'text') "
        "THEN json ->> '$.spec.baseGhostRef.name' END, 1, 101)"
    ),
    _NAMESPACE: (
        "SUBSTR(COALESCE(CASE kind "
        "WHEN 'Bot' THEN json ->> '$.spec.ghostRef.namespace' "
        "WHEN 'Ghost' THEN json ->> '$.spec.baseGhostRef.namespace' "
        "END, 'default'), 1, 101)"
    ),
}


def upgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        for name, expression in _EXPRESSIONS.items():
            op.add_column(
                "kinds", sa.Column(name, sa.String(101), sa.Computed(expression))
            )
        op.create_index(_INDEX, "kinds", ["kind", _NAME, _NAMESPACE])
        return
    columns = ", ".join(
        f"ADD COLUMN {name} VARCHAR(101) GENERATED ALWAYS AS ({expression})"
        for name, expression in _EXPRESSIONS.items()
    )
    op.execute(
        f"ALTER TABLE kinds {columns}, ADD INDEX {_INDEX} (kind, {_NAME}, {_NAMESPACE})"
    )


def downgrade() -> None:
    if op.get_context().dialect.name == "sqlite":
        op.drop_index(_INDEX, table_name="kinds")
        op.drop_column("kinds", _NAMESPACE)
        op.drop_column("kinds", _NAME)
        return
    op.execute(
        f"ALTER TABLE kinds DROP INDEX {_INDEX}, DROP COLUMN {_NAMESPACE}, DROP COLUMN {_NAME}"
    )
