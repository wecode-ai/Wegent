"""A transactionally maintained read index; Kind JSON remains authoritative."""

from sqlalchemy import BINARY, DDL, Column, Index, Integer, Table, event

TABLE = "plugin_auth_local_grant_index"
TRIGGERS = tuple(
    f"trg_plugin_auth_grant_{action}" for action in ("insert", "update", "delete")
)


def target_hash(document: str) -> str:
    return (
        "CAST(UNHEX(SHA2(CAST(JSON_ARRAY("
        f"JSON_EXTRACT({document},_utf8mb4'$.spec.sourceIdentity'),"
        f"JSON_EXTRACT({document},_utf8mb4'$.spec.connectorSlug')) "
        "AS CHAR CHARACTER SET utf8mb4),256)) AS BINARY(32))"
    )


def _grant(document: str) -> str:
    return (
        f"JSON_EXTRACT({document},CONCAT(_utf8mb4'$.spec.localGrants.',"
        "JSON_QUOTE(grantee.principal)))"
    )


def _select(document: str, identifier: str, user: str) -> str:
    return (
        f"SELECT {identifier},UNHEX(SHA2(CAST(grantee.principal AS CHAR "
        f"CHARACTER SET utf8mb4),256)),{user},{target_hash(document)} "
        "FROM JSON_TABLE(COALESCE(JSON_KEYS("
        f"JSON_EXTRACT({document},_utf8mb4'$.spec.localGrants')),JSON_ARRAY()),"
        "'$[*]' COLUMNS(principal LONGTEXT PATH '$')) AS grantee "
        f"WHERE JSON_TYPE({_grant(document)})=_utf8mb4'BOOLEAN' "
        f"AND {_grant(document)}=CAST(_utf8mb4'true' AS JSON)"
    )


def _insert() -> str:
    return (
        "IF NEW.kind='ConnectorConnection' AND NEW.namespace='plugin-auth' "
        "AND NEW.is_active=1 AND "
        "JSON_UNQUOTE(JSON_EXTRACT(NEW.json,'$.spec.status'))='connected' THEN "
        f"INSERT INTO {TABLE}(connection_kind_id,principal_hash,user_id,target_hash) "
        f"{_select('NEW.json', 'NEW.id', 'NEW.user_id')}; END IF;"
    )


def trigger_statements() -> tuple[str, ...]:
    relevant = (
        "'$.spec.sourceIdentity','$.spec.connectorSlug',"
        "'$.spec.status','$.spec.localGrants'"
    )
    unchanged = " AND ".join(
        f"(OLD.{field}<=>NEW.{field})"
        for field in ("id", "user_id", "kind", "namespace", "is_active")
    )
    unchanged += (
        f" AND (JSON_EXTRACT(OLD.json,{relevant})"
        f"<=>JSON_EXTRACT(NEW.json,{relevant}))"
    )
    return (
        f"CREATE TRIGGER {TRIGGERS[0]} AFTER INSERT ON kinds FOR EACH ROW "
        f"BEGIN {_insert()} END",
        f"CREATE TRIGGER {TRIGGERS[1]} AFTER UPDATE ON kinds FOR EACH ROW BEGIN "
        "IF ((OLD.kind='ConnectorConnection' AND OLD.namespace='plugin-auth') OR "
        "(NEW.kind='ConnectorConnection' AND NEW.namespace='plugin-auth')) "
        f"AND NOT ({unchanged}) THEN "
        f"DELETE FROM {TABLE} WHERE connection_kind_id=OLD.id; {_insert()} "
        "END IF; END",
        f"CREATE TRIGGER {TRIGGERS[2]} AFTER DELETE ON kinds FOR EACH ROW BEGIN "
        "IF OLD.kind='ConnectorConnection' AND OLD.namespace='plugin-auth' THEN "
        f"DELETE FROM {TABLE} WHERE connection_kind_id=OLD.id; END IF; END",
    )


def backfill_statement() -> str:
    query = _select("k.json", "k.id", "k.user_id")
    query = query.replace("FROM JSON_TABLE(", "FROM kinds k JOIN JSON_TABLE(", 1)
    query += (
        " AND k.kind='ConnectorConnection' AND k.namespace='plugin-auth' "
        "AND k.is_active=1 "
        "AND JSON_UNQUOTE(JSON_EXTRACT(k.json,'$.spec.status'))='connected' "
        "ORDER BY k.id FOR UPDATE OF k "
        "ON DUPLICATE KEY UPDATE user_id=VALUES(user_id),target_hash=VALUES(target_hash)"
    )
    return (
        f"INSERT INTO {TABLE}(connection_kind_id,principal_hash,user_id,target_hash) "
        + query
    )


def bootstrap_preflight() -> tuple[str, ...]:
    # A failed privilege check leaves no Wegent sentinel table. Fresh bootstrap
    # can be retried after authorized database administration restores privileges.
    probe = "plugin_auth_grant_bootstrap_probe"
    return (
        f"DROP TABLE IF EXISTS {probe}",
        f"CREATE TABLE {probe} (id INTEGER NOT NULL PRIMARY KEY) ENGINE=InnoDB",
        f"CREATE TRIGGER trg_plugin_auth_grant_bootstrap_probe AFTER INSERT ON {probe} "
        "FOR EACH ROW BEGIN END",
        f"DROP TABLE {probe}",
    )


def register(kind: Table) -> Table:
    kind.metadata.info["mysql_before_create"] = bootstrap_preflight()
    for statement in bootstrap_preflight():
        event.listen(
            kind.metadata, "before_create", DDL(statement).execute_if(dialect="mysql")
        )
    lookup = Table(
        TABLE,
        kind.metadata,
        Column("connection_kind_id", Integer, primary_key=True),
        Column("principal_hash", BINARY(32), primary_key=True),
        Column("user_id", Integer, nullable=False),
        Column("target_hash", BINARY(32), nullable=False),
        Index(
            "idx_plugin_auth_local_grant",
            "user_id",
            "target_hash",
            "principal_hash",
            "connection_kind_id",
        ),
        info={"mysql_after_create": trigger_statements()},
        mysql_engine="InnoDB",
        mysql_charset="utf8mb4",
        mysql_collate="utf8mb4_unicode_ci",
    )
    lookup.add_is_dependent_on(kind)
    for statement in trigger_statements():
        event.listen(lookup, "after_create", DDL(statement).execute_if(dialect="mysql"))
    for trigger in TRIGGERS:
        event.listen(
            lookup,
            "before_drop",
            DDL(f"DROP TRIGGER IF EXISTS {trigger}").execute_if(dialect="mysql"),
        )
    return lookup
