"""The same read-contract cases against an isolated real MySQL database."""

import os
import uuid
from collections.abc import Iterable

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
