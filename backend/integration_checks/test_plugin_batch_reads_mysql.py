"""The same read-contract cases against an isolated real MySQL database."""

import json
import os
import threading
import time
import uuid
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.plugin_marketplace import Plugin, PluginDeviceInstallation
from app.models.plugin_publication import (
    PluginPublicationCheck,
    PluginPublicationRequest,
    PluginPublicationRevision,
)
from app.models.user import User
from app.services.connector_connections import (
    CONNECTOR_CONNECTION_KIND,
    CONNECTOR_CONNECTION_NAMESPACE,
    connector_connection_service,
)
from integration_checks.plugin_auth_fixtures import context, sessions  # noqa: F401
from tests.services.plugin_batch_read_cases import (
    coalescing_case,
    installation_budget_case,
    installation_edge_case,
    publication_broken_reference_case,
    publication_budget_case,
    snapshot_case,
)


@pytest.fixture
def batch_db():
    url = make_url(os.environ["PLUGIN_AUTH_MYSQL_TEST_URL"])
    assert url.get_backend_name() == "mysql" and url.host in {"127.0.0.1", "localhost"}
    assert url.database == "plugin_auth_test", "Use the disposable CI database server"
    name = f"plugin_batch_{uuid.uuid4().hex}"
    admin = create_engine(url.set(database="mysql"), isolation_level="AUTOCOMMIT")
    with admin.connect() as connection:
        connection.execute(text(f"CREATE DATABASE {name}"))
    engine = create_engine(url.set(database=name))
    try:
        for model in [
            User,
            Kind,
            Plugin,
            PluginDeviceInstallation,
            PluginPublicationRequest,
            PluginPublicationRevision,
            PluginPublicationCheck,
        ]:
            model.__table__.create(engine)
        with Session(engine) as db:
            yield db
    finally:
        engine.dispose()
        with admin.connect() as connection:
            connection.execute(text(f"DROP DATABASE {name}"))
        admin.dispose()


@pytest.mark.parametrize("count", [0, 1, 20, 100])
@pytest.mark.parametrize("device", [None, "host-1", "missing", "   "])
def test_installation_budget_mysql(batch_db, count, device):
    installation_budget_case(batch_db, count, device)


@pytest.mark.parametrize("count", [0, 1, 20, 100])
@pytest.mark.parametrize("admin", [True, False])
def test_publication_budget_mysql(batch_db, count, admin):
    publication_budget_case(batch_db, count, admin)


@pytest.mark.parametrize(
    "case",
    [
        installation_edge_case,
        snapshot_case,
        publication_broken_reference_case,
        coalescing_case,
    ],
)
def test_projection_edges_mysql(batch_db, case):
    case(batch_db)


def test_connector_grant_batch_does_not_scan_unrelated_history_mysql(
    batch_db: Session,
) -> None:
    db = batch_db
    user_id = 7
    selected = ["first-app", "second-app"]

    def insert_grants(names: Iterable[str]) -> None:
        db.add_all(
            Kind(
                user_id=user_id,
                kind=CONNECTOR_CONNECTION_KIND,
                namespace=CONNECTOR_CONNECTION_NAMESPACE,
                name=name,
                json={},
                is_active=True,
            )
            for name in names
        )
        db.commit()

    def measured_lookup() -> int:
        thread = db.scalar(
            text(
                "SELECT THREAD_ID FROM performance_schema.threads "
                "WHERE PROCESSLIST_ID = CONNECTION_ID()"
            )
        )
        statement_stats = text(
            "SELECT COUNT_STAR, SUM_ROWS_EXAMINED "
            "FROM performance_schema.events_statements_summary_by_thread_by_event_name "
            "WHERE THREAD_ID = :thread AND EVENT_NAME = 'statement/sql/select'"
        )
        with db.get_bind().connect() as observer:
            before = observer.execute(statement_stats, {"thread": thread}).one()
            connections = connector_connection_service.list_for_apps(
                db, user_id=user_id, slugs=selected
            )
            after = observer.execute(statement_stats, {"thread": thread}).one()
        assert set(connections) == set(selected)
        assert after[0] - before[0] == 1
        return int(after[1] - before[1])

    insert_grants(selected)
    initial_rows = measured_lookup()
    insert_grants(f"unrelated-{index:04d}" for index in range(800))
    assert 2 <= initial_rows <= 4
    assert measured_lookup() == initial_rows


NATIVE_STATUS_SQL = (
    Path(__file__).resolve().parents[2]
    / "backend-rs/plugin-runtime/src/plugin_account_auth/local_http/state/status_discovery.sql"
).read_text()


def test_fresh_kind_metadata_supports_native_status_without_exposing_internal_key(
    context,
):
    """Metadata bootstrap must provide the same lookup key as native migrations."""
    source = json.dumps({"pluginKey": "fresh-旧版\\source"}, ensure_ascii=False)
    slug = "test"
    payload = {
        "spec": {
            "sourceIdentity": source,
            "connectorSlug": slug,
            "status": "connected",
            "localGrants": {"fresh-desktop-key": True},
            "credential": {"opaque": "legacy-fixture"},
        }
    }
    with context.sessions.begin() as db:
        row = Kind(
            user_id=context.user_id,
            kind="ConnectorConnection",
            namespace="plugin-auth",
            name="fresh-native-status",
            json=payload,
        )
        db.add(row)
        db.flush()
        connection_id = row.id
        row.json = {**payload, "metadata": {"legacy_updated": True}}
        for position in range(64):
            db.add(
                Kind(
                    user_id=context.user_id,
                    kind="ConnectorConnection",
                    namespace="plugin-auth",
                    name=f"fresh-unrelated-{position}",
                    json={
                        "spec": {
                            "sourceIdentity": f"unrelated-{position}",
                            "connectorSlug": slug,
                            "status": "connected",
                            "localGrants": {"fresh-desktop-key": True},
                        }
                    },
                )
            )
    with context.sessions() as db:
        row = db.get(Kind, connection_id)
        assert row.json == {**payload, "metadata": {"legacy_updated": True}}
        assert "plugin_auth_target_hash" not in vars(row)
        assert not hasattr(row, "plugin_auth_target_hash")
        connection = db.connection()
        extra = connection.scalar(
            text(
                "SELECT EXTRA FROM information_schema.COLUMNS "
                "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' "
                "AND COLUMN_NAME='plugin_auth_target_hash'"
            )
        )
        assert "VIRTUAL GENERATED" in extra
        assert (
            connection.scalar(
                text(
                    "SELECT COUNT(*) FROM information_schema.STATISTICS "
                    "WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='kinds' "
                    "AND INDEX_NAME='idx_plugin_auth_target'"
                )
            )
            == 4
        )
        query = NATIVE_STATUS_SQL.replace("?", "%s")
        parameters = (
            context.user_id,
            source,
            slug,
            "fresh-desktop-key",
            '$.spec.localGrants."fresh-desktop-key"',
        )
        selected = connection.exec_driver_sql(query, parameters).mappings().one()
        assert selected["id"] == connection_id
        assert selected["name"] == "fresh-native-status"
        assert set(selected) == {"id", "name", "json", "is_active"}
        plan = connection.exec_driver_sql(
            "EXPLAIN ANALYZE " + query, parameters
        ).scalar_one()
        lookup = next(
            line
            for line in plan.splitlines()
            if "index lookup" in line.lower() and "idx_plugin_auth_local_grant" in line
        )
        assert float(lookup.rsplit("rows=", 1)[1].split()[0]) == 1


def test_native_grant_read_index_tracks_legacy_writes_and_transaction_rollback(context):
    """Old writers update only Kind JSON; derived rows must share that transaction."""
    from shared.models.db.plugin_auth_lookup import backfill_statement

    payload = {
        "spec": {
            "sourceIdentity": "legacy-index",
            "connectorSlug": "test",
            "status": "connected",
            "localGrants": {
                "true": True,
                "false": False,
                "null": None,
                "number": 1,
                "string": "true",
                '中文\\quoted"': True,
            },
        }
    }
    with context.sessions.begin() as db:
        row = Kind(
            user_id=context.user_id,
            kind="ConnectorConnection",
            namespace="plugin-auth",
            name="legacy-read-index",
            json=payload,
        )
        db.add(row)
        db.flush()
        identifier = row.id

    def principals(db):
        return set(
            db.execute(
                text(
                    "SELECT HEX(principal_hash) FROM plugin_auth_local_grant_index "
                    "WHERE connection_kind_id=:id"
                ),
                {"id": identifier},
            ).scalars()
        )

    import hashlib

    expected = {
        hashlib.sha256(key.encode()).hexdigest().upper()
        for key in ("true", '中文\\quoted"')
    }
    with context.sessions() as db:
        assert principals(db) == expected
        # Re-running the locked backfill neither duplicates grants nor changes JSON.
        db.execute(text(backfill_statement()))
        db.commit()
        assert principals(db) == expected
        assert db.get(Kind, identifier).json == payload
        for column, value in (
            ("is_active", 0),
            ("namespace", "other"),
            ("kind", "OtherKind"),
        ):
            db.execute(
                text(f"UPDATE kinds SET {column}=:value WHERE id=:id"),
                {"value": value, "id": identifier},
            )
            assert principals(db) == set()
            db.rollback()
            assert principals(db) == expected
        db.execute(
            text(
                "UPDATE kinds SET json=JSON_SET(json,'$.spec.status','disconnected') WHERE id=:id"
            ),
            {"id": identifier},
        )
        assert principals(db) == set()
        db.commit()
        db.execute(
            text(
                "UPDATE kinds SET json=JSON_SET(json,'$.spec.status','connected', '$.spec.localGrants',JSON_OBJECT('replacement',CAST('true' AS JSON))) WHERE id=:id"
            ),
            {"id": identifier},
        )
        assert principals(db) == {hashlib.sha256(b"replacement").hexdigest().upper()}
        db.commit()
        db.execute(text("DELETE FROM kinds WHERE id=:id"), {"id": identifier})
        assert principals(db) == set()
        db.rollback()
        assert len(principals(db)) == 1
        db.commit()


def test_grant_backfill_waits_for_source_write_and_cannot_restore_revoked_grants(
    context,
):
    """A migration locking read must observe a concurrent old writer's committed revoke."""
    from shared.models.db.plugin_auth_lookup import backfill_statement

    with context.sessions.begin() as db:
        row = Kind(
            user_id=context.user_id,
            kind="ConnectorConnection",
            namespace="plugin-auth",
            name="backfill-revoke",
            json={
                "spec": {
                    "sourceIdentity": "backfill",
                    "connectorSlug": "test",
                    "status": "connected",
                    "localGrants": {"device": True},
                }
            },
        )
        db.add(row)
        db.flush()
        identifier = row.id
    with context.sessions() as writer, ThreadPoolExecutor(max_workers=1) as executor:
        writer.execute(
            text(
                "UPDATE kinds SET json=JSON_SET(json,'$.spec.localGrants.device',CAST('false' AS JSON)) WHERE id=:id"
            ),
            {"id": identifier},
        )
        started = threading.Event()

        def backfill():
            with context.sessions.begin() as db:
                started.set()
                db.execute(text(backfill_statement()))

        pending = executor.submit(backfill)
        try:
            assert started.wait(2), "backfill worker did not start"
            deadline = time.monotonic() + 3
            while True:
                with context.sessions() as observer:
                    waiting = observer.scalar(
                        text(
                            "SELECT COUNT(*) FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID AND l.ENGINE=w.ENGINE WHERE l.OBJECT_SCHEMA=DATABASE() AND l.OBJECT_NAME='kinds'"
                        )
                    )
                if waiting:
                    break
                assert not pending.done(), "backfill passed an uncommitted source write"
                assert (
                    time.monotonic() < deadline
                ), "backfill did not wait on its source Kind lock"
                time.sleep(0.01)
        finally:
            writer.commit()
        pending.result(timeout=3)
    with context.sessions() as db:
        assert (
            db.scalar(
                text(
                    "SELECT COUNT(*) FROM plugin_auth_local_grant_index WHERE connection_kind_id=:id"
                ),
                {"id": identifier},
            )
            == 0
        )
        assert db.get(Kind, identifier).json["spec"]["localGrants"]["device"] is False


def test_fresh_metadata_privilege_failure_can_be_retried_without_partial_schema(
    context,
):
    """The Python bootstrap hook must run before any fresh-schema sentinel table."""
    import uuid

    from sqlalchemy import inspect
    from sqlalchemy.exc import OperationalError

    from shared.models.db.base import Base

    suffix = uuid.uuid4().hex[:12]
    schema, user = f"auth_bootstrap_{suffix}", f"auth_probe_{suffix}"
    original = context.sessions.kw["bind"].url
    admin = create_engine(original.set(database=None), isolation_level="AUTOCOMMIT")
    root = create_engine(original.set(database=schema))
    limited = create_engine(original.set(database=schema, username=user, password=""))
    try:
        with admin.connect() as db:
            db.exec_driver_sql(f"CREATE DATABASE `{schema}`")
            db.exec_driver_sql(f"CREATE USER '{user}'@'%%' IDENTIFIED BY ''")
            db.exec_driver_sql(
                f"GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,ALTER,INDEX ON `{schema}`.* TO '{user}'@'%%'"
            )
        tables = [
            User.__table__,
            Kind.__table__,
            Kind.metadata.tables["plugin_auth_local_grant_index"],
        ]
        with pytest.raises(OperationalError):
            Base.metadata.create_all(limited, tables=tables)
        assert set(inspect(root).get_table_names()) <= {
            "plugin_auth_grant_bootstrap_probe"
        }
        # The same fresh schema is directly recoverable with the authorized migrator.
        Base.metadata.create_all(root, tables=tables)
        assert set(inspect(root).get_table_names()) == {table.name for table in tables}
        with root.connect() as db:
            assert (
                db.scalar(
                    text(
                        "SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()"
                    )
                )
                == 3
            )
    finally:
        limited.dispose()
        root.dispose()
        with admin.connect() as db:
            db.exec_driver_sql(f"DROP DATABASE IF EXISTS `{schema}`")
            db.exec_driver_sql(f"DROP USER IF EXISTS '{user}'@'%%'")
        admin.dispose()
