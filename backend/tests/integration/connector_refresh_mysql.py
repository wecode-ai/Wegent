"""CI-covered MySQL checks for grant-scoped connector failures."""

import asyncio
import json
import os
import uuid
from collections import Counter
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
from math import ceil
from time import perf_counter
from urllib.parse import parse_qs

import httpx
import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, event, select
from sqlalchemy.engine import make_url
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.system_config import SystemConfig
from app.models.user import User
from app.services.connector_builtin_apps import (
    BUILTIN_COMPLETION_KEY,
    BUILTIN_CONNECTOR_APPS,
)
from app.services.connector_connections import connector_connection_service
from app.services.connector_runtime import ConnectorRuntimeService

SLUG = "mysql-connector-refresh"


def seed_connection(
    db: Session,
    user_id: int,
    *,
    slug: str,
    access: str,
    refresh: str | None,
    registration_id: int | None = None,
    expires_at: datetime | None = None,
):
    return connector_connection_service.save_oauth_connection(
        db,
        slug=slug,
        user_id=user_id,
        access_token=access,
        refresh_token=refresh,
        token_type="bearer",
        granted_scopes=["mcp.read"],
        external_account_name=None,
        expires_at=expires_at,
        oauth_registration_id=registration_id,
    )


def app(db: Session, user_id: int, slug: str):
    from app.schemas.connector import ConnectorAppWrite
    from app.services.connector_apps import connector_app_service

    user = db.get(User, user_id)
    if user is None:
        user = User(
            user_name="integration-admin",
            email="integration@example.test",
            password_hash="integration-test-password-hash",
        )
        db.add(user)
        db.flush()
    connector_app_service.create_app(
        db,
        ConnectorAppWrite.model_validate(
            {
                "slug": slug,
                "name": "MySQL connector",
                "mcp_url": "https://connector.example.test/mcp",
                "auth_type": "oauth2",
            }
        ),
        user,
    )
    return connector_app_service.get_app_by_slug(db, slug)


def verify_late_rejection_does_not_expire_newer_grant(engine) -> None:
    """A 401 for A0 must not expire A1 committed meanwhile."""
    with Session(engine) as writer:
        slug = f"{SLUG}-late"
        attempted = seed_connection(writer, 1, slug=slug, access="A0", refresh="R0")
        seed_connection(writer, 1, slug=slug, access="A1", refresh="R1")
        connector = app(writer, 1, slug)
        user = writer.get(User, 1)
        assert not ConnectorRuntimeService._mark_expired_on_auth_error(
            writer,
            app=connector,
            user=user,
            error=RuntimeError("401 unauthorized"),
        ), "a failure without its request grant must not expire the current grant"
        ConnectorRuntimeService._mark_expired_on_auth_error(
            writer,
            app=connector,
            user=user,
            error=RuntimeError("401 unauthorized"),
            attempted=attempted,
        )
    with Session(engine) as reader:
        current = connector_connection_service.get(reader, slug=slug, user_id=1)
        assert current is not None
        assert current.status == "connected"
        assert current.access_token() == "A1"
        assert current.refresh_token() == "R1"


def verify_rejection_expires_only_the_used_grant(engine) -> None:
    """The grant still in use is expired but keeps its refresh token."""
    with Session(engine) as writer:
        slug = f"{SLUG}-used"
        attempted = seed_connection(writer, 1, slug=slug, access="A0", refresh="R0")
        connector = app(writer, 1, slug)
        user = writer.get(User, 1)
        ConnectorRuntimeService._mark_expired_on_auth_error(
            writer,
            app=connector,
            user=user,
            error=RuntimeError("401 unauthorized"),
            attempted=attempted,
        )
    with Session(engine) as reader:
        current = connector_connection_service.get(reader, slug=slug, user_id=1)
        assert current is not None
        assert current.status == "expired"
        assert current.access_token() == "A0"
        assert current.refresh_token() == "R0"


async def verify_rate_limited_refresh_recovers(engine) -> None:
    """A 429 leaves R0 available for a later successful refresh."""
    from app.services.connector_oauth import ConnectorOAuthService
    from app.services.connector_oauth_registrations import (
        binding_owners,
        save_registration,
    )

    with Session(engine) as writer:
        slug = f"{SLUG}-429"
        connector = app(writer, 1, slug)
        registration = save_registration(
            writer,
            connector,
            "fixture",
            {
                "resource": connector.mcp_url,
                "token_endpoint": "https://connector.example.test/token",
                "client_id": "integration-client",
            },
        )
        registration_id = registration["registration_id"]
        assert binding_owners(writer, {registration_id}) == {
            registration_id: (connector.id, "")
        }
        attempted = seed_connection(
            writer,
            1,
            slug=slug,
            access="A0",
            refresh="R0",
            registration_id=registration_id,
        )
        with pytest.MonkeyPatch.context() as monkeypatch:
            replies = iter(
                [
                    httpx.Response(429),
                    httpx.Response(
                        200,
                        json={
                            "access_token": "A1",
                            "refresh_token": "R1",
                            "expires_in": 3600,
                        },
                    ),
                ]
            )
            monkeypatch.setattr(
                "app.services.connector_oauth.create_connector_http_client",
                lambda **kwargs: httpx.AsyncClient(
                    transport=httpx.MockTransport(lambda _: next(replies)), **kwargs
                ),
            )
            assert (
                await ConnectorOAuthService.refresh_connection(writer, attempted)
                is None
            )
            current = connector_connection_service.get(writer, slug=slug, user_id=1)
            assert current is not None
            assert current.refresh_token() == "R0"
            assert current.status == "expired"
            writer.expire_all()
            attempted = connector_connection_service.get(writer, slug=slug, user_id=1)
            renewed = await ConnectorOAuthService.refresh_connection(writer, attempted)
        assert renewed is not None
        assert renewed.status == "connected"
        assert renewed.access_token() == "A1"
        assert renewed.refresh_token() == "R1"
        assert renewed.oauth_registration_id == registration_id


@pytest.fixture(scope="module")
def mysql_engine():
    url = make_url(os.environ["CONNECTOR_REFRESH_TEST_MYSQL_URL"])
    if url.get_backend_name() != "mysql" or url.host not in {
        "mysql",
        "127.0.0.1",
        "localhost",
    }:
        raise ValueError("Only an explicitly configured local/CI MySQL is allowed")
    database = "test_connector_refresh_" + uuid.uuid4().hex
    admin = create_engine(url.set(database=None), isolation_level="AUTOCOMMIT")
    engine = None
    try:
        with admin.connect() as connection:
            connection.exec_driver_sql(f"CREATE DATABASE `{database}`")
        engine = create_engine(url.set(database=database))
        from app.db.base import Base

        Base.metadata.create_all(engine)
        yield engine
    finally:
        if engine is not None:
            engine.dispose()
        with admin.connect() as connection:
            connection.exec_driver_sql(f"DROP DATABASE IF EXISTS `{database}`")
        admin.dispose()


def test_late_rejection_does_not_expire_newer_grant(mysql_engine) -> None:
    verify_late_rejection_does_not_expire_newer_grant(mysql_engine)


def test_rejection_expires_only_the_used_grant(mysql_engine) -> None:
    verify_rejection_expires_only_the_used_grant(mysql_engine)


def test_delete_app_removes_only_its_own_registrations_across_epochs(mysql_engine):
    from app.schemas.connector import ConnectorAppUpdate
    from app.services.connector_apps import connector_app_service
    from app.services.connector_oauth_registrations import save_registration

    with Session(mysql_engine) as db:
        connector = app(db, 1, f"{SLUG}-delete")
        other = app(db, 1, f"{SLUG}-keep")
        client = {"client_id": "fixture", "resource": connector.mcp_url}
        old = save_registration(db, connector, "old", client)["registration_id"]
        kept = save_registration(db, other, "other", client)["registration_id"]
        db.commit()

        connector_app_service.update_app(
            db, connector, ConnectorAppUpdate(clear_oauth_client=True)
        )
        current = save_registration(db, connector, "new", client)["registration_id"]
        another_callback = save_registration(db, connector, "preview", client)[
            "registration_id"
        ]
        db.get(Kind, old).is_active = False
        seed_connection(
            db,
            1,
            slug=connector.slug,
            access="A0",
            refresh="R0",
            registration_id=current,
        )
        assert db.get(Kind, old) is not None

        connector_app_service.delete_app(db, connector)
        assert db.get(Kind, old) is None
        assert db.get(Kind, current) is None
        assert db.get(Kind, another_callback) is None
        assert db.get(Kind, kept) is not None
        assert (
            connector_connection_service.get(db, slug=connector.slug, user_id=1) is None
        )


@pytest.mark.asyncio
async def test_concurrent_refresh_query_budget(mysql_engine, monkeypatch):
    """Prove single exchange per grant and report timing without flaky gates."""
    from app.services import connector_refresh_lease
    from app.services.connector_oauth import ConnectorOAuthService
    from app.services.connector_oauth_registrations import save_registration

    slug = f"{SLUG}-concurrent"
    with Session(mysql_engine) as db:
        connector = app(db, 1, slug)
        existing = db.query(User).order_by(User.id).first()
        first_user = existing.id
        other = User(
            user_name="concurrent-refresh", password_hash="fixture", is_active=True
        )
        db.add(other)
        db.flush()
        second_user = other.id
        registration = save_registration(
            db,
            connector,
            "benchmark",
            {
                "client_id": "bench-client",
                "resource": connector.mcp_url,
                "token_endpoint": "https://connector.example.test/token",
            },
        )["registration_id"]
        db.commit()

    query_slot = ContextVar("refresh_query_slot", default=None)
    statement_counts = Counter()

    def count_query(_connection, _cursor, statement, *_args):
        slot = query_slot.get()
        if slot is not None:
            statement_counts[slot, statement.split()[0].upper()] += 1

    async def attempt(user_id, slot):
        with Session(mysql_engine) as db:
            connection = connector_connection_service.get(
                db, slug=slug, user_id=user_id
            )
            marker = query_slot.set(slot)
            started = perf_counter()
            try:
                renewed = await ConnectorOAuthService.refresh_connection(db, connection)
                assert renewed is not None
                return 1000 * (perf_counter() - started), renewed.refresh_token()
            finally:
                query_slot.reset(marker)

    actual_claim = connector_refresh_lease.claim
    samples = {mode: [] for mode in ("same", "independent")}
    provider_samples = {mode: [] for mode in samples}
    count = int(os.getenv("CONNECTOR_REFRESH_BENCHMARK_SAMPLES", "1"))
    assert 1 <= count <= 100
    event.listen(mysql_engine, "before_cursor_execute", count_query)
    try:
        for mode in samples:
            for sample in range(count):
                reached_provider = asyncio.Event()
                can_respond = asyncio.Event()
                exchanges = []
                provider_ms = []
                contended = mode == "same"
                users = [first_user, first_user if contended else second_user]
                with Session(mysql_engine) as db:
                    for user_id in set(users):
                        seed_connection(
                            db,
                            user_id,
                            slug=slug,
                            access="A0",
                            refresh=f"R0-{user_id}",
                            registration_id=registration,
                        )

                def claim(db, connection_id, refresh):
                    result = actual_claim(db, connection_id, refresh)
                    if contended and result[0] == "pending":
                        can_respond.set()
                    return result

                async def handle(request):
                    started = perf_counter()
                    form = parse_qs(request.content.decode())
                    assert form["client_id"] == ["bench-client"]
                    token = form["refresh_token"][0]
                    exchanges.append(token)
                    reached_provider.set()
                    if not contended and len(exchanges) == len(users):
                        can_respond.set()
                    await can_respond.wait()
                    provider_ms.append(1000 * (perf_counter() - started))
                    return httpx.Response(
                        200,
                        json={
                            "access_token": "A1",
                            "refresh_token": f"next-{token}",
                            "expires_in": 3600,
                        },
                    )

                monkeypatch.setattr(connector_refresh_lease, "claim", claim)
                monkeypatch.setattr(
                    "app.services.connector_oauth.create_connector_http_client",
                    lambda **kwargs: httpx.AsyncClient(
                        transport=httpx.MockTransport(handle), **kwargs
                    ),
                )
                slots = [(mode, sample, entry) for entry in range(2)]

                async def run_pair():
                    holder = asyncio.create_task(attempt(users[0], slots[0]))
                    try:
                        await reached_provider.wait()
                        return await asyncio.gather(holder, attempt(users[1], slots[1]))
                    finally:
                        if not holder.done():
                            holder.cancel()
                            await asyncio.gather(holder, return_exceptions=True)

                results = await asyncio.wait_for(run_pair(), timeout=5)
                assert sorted(exchanges) == sorted(
                    f"R0-{user_id}" for user_id in set(users)
                )
                assert [token for _, token in results] == [
                    f"next-R0-{user_id}" for user_id in users
                ]
                samples[mode].extend(latency for latency, _ in results)
                provider_samples[mode].extend(provider_ms)
        attempt_counts = Counter()
        for (slot, _), n in statement_counts.items():
            attempt_counts[slot] += n
        assert len(attempt_counts) == 4 * count
        assert max(attempt_counts.values()) <= 12
    finally:
        event.remove(mysql_engine, "before_cursor_execute", count_query)

    for mode, latencies in samples.items():
        ordered = sorted(latencies)
        percentiles = [
            round(ordered[ceil(p * len(ordered)) - 1], 2) for p in (0.5, 0.95, 0.99)
        ]
        sql = Counter()
        for (slot, verb), calls in statement_counts.items():
            if slot[0] == mode:
                sql[verb] += calls
        provider_p95 = sorted(provider_samples[mode])[
            ceil(0.95 * len(provider_samples[mode])) - 1
        ]
        print(
            f"refresh {mode}: n={len(ordered)} p50/p95/p99_ms={percentiles} "
            f"sql={dict(sql)} provider_barrier_p95_ms={provider_p95:.2f}"
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("bound", [True, False])
async def test_client_clear_blocks_an_unexpired_mysql_grant(
    mysql_engine, bound: bool
) -> None:
    from app.schemas.connector import ConnectorAppUpdate
    from app.services.connector_apps import connector_app_service
    from app.services.connector_oauth_registrations import save_registration

    with Session(mysql_engine) as db:
        suffix = "bound" if bound else "legacy"
        connector = app(db, 1, f"{SLUG}-clear-{suffix}")
        registration_id = None
        if bound:
            registration_id = save_registration(
                db,
                connector,
                "fixture",
                {"client_id": "fixture", "resource": connector.mcp_url},
            )["registration_id"]
        else:
            connector.row.json = {
                **connector.row.json,
                "spec": {
                    **connector.row.json["spec"],
                    "oauthClientEncrypted": "legacy-client-ciphertext",
                },
            }
            db.commit()
        seed_connection(
            db,
            1,
            slug=connector.slug,
            access="A0",
            refresh="R0",
            registration_id=registration_id,
            expires_at=datetime.now(timezone.utc).replace(tzinfo=None)
            + timedelta(hours=1),
        )
        user = db.get(User, 1)
        config, _ = await ConnectorRuntimeService._server_config(db, connector, user)
        assert config["headers"]["Authorization"] == "Bearer A0"

        connector_app_service.update_app(
            db, connector, ConnectorAppUpdate(clear_oauth_client=True)
        )
        with pytest.raises(HTTPException) as rejected:
            await ConnectorRuntimeService._server_config(db, connector, user)
        assert rejected.value.status_code == 401


def test_refresh_app_lock_allows_other_readers_but_blocks_updates(mysql_engine) -> None:
    from app.services.connector_apps import connector_app_service

    with Session(mysql_engine) as first, Session(mysql_engine) as second:
        connector = app(first, 1, f"{SLUG}-shared-lock")
        row = connector_app_service._lock_app_row(first, connector, read=True)
        statement = select(Kind.id).where(Kind.id == row.id)
        assert second.scalar(statement.suffix_with("FOR SHARE NOWAIT")) == row.id
        second.rollback()
        with pytest.raises(OperationalError) as error:
            second.scalar(statement.with_for_update(nowait=True))
        assert error.value.orig.args[0] == 3572


@pytest.mark.asyncio
async def test_rate_limited_refresh_recovers(mysql_engine) -> None:
    await verify_rate_limited_refresh_recovers(mysql_engine)


@pytest.fixture
def builtin_catalog(mysql_engine):
    """Isolate the built-in catalog while reusing the existing MySQL fixture."""
    with Session(mysql_engine) as db:
        rows = db.query(Kind).filter(
            Kind.kind == "ConnectorApp",
            Kind.namespace == "system",
            Kind.user_id == 0,
            Kind.name.in_([definition.slug for definition in BUILTIN_CONNECTOR_APPS]),
        )
        marker = db.query(SystemConfig).filter_by(config_key=BUILTIN_COMPLETION_KEY)
        rows.delete(synchronize_session=False)
        marker.delete(synchronize_session=False)
        db.commit()
        try:
            yield db
        finally:
            db.rollback()
            rows.delete(synchronize_session=False)
            marker.delete(synchronize_session=False)
            db.commit()


@pytest.mark.parametrize(
    "failed_slug", [definition.slug for definition in BUILTIN_CONNECTOR_APPS] + [None]
)
def test_builtin_bootstrap_rollback_and_retry_with_mysql(
    builtin_catalog: Session, failed_slug: str | None
) -> None:
    from tests.services.test_connector_builtin_apps import (
        verify_failed_bootstrap_rolls_back_and_can_retry,
    )

    verify_failed_bootstrap_rolls_back_and_can_retry(builtin_catalog, failed_slug)


def test_completed_bootstrap_preserves_deletion_with_mysql(
    builtin_catalog: Session,
) -> None:
    from tests.services.test_connector_builtin_apps import (
        test_deleted_app_is_not_recreated_after_successful_bootstrap,
    )

    test_deleted_app_is_not_recreated_after_successful_bootstrap(builtin_catalog)
