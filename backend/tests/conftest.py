# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import asyncio
import copy
import hashlib
import json
import os
import tempfile
import uuid
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from typing import Any, Generator, Tuple

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import Session, sessionmaker

# Test crypto must be configured before parameterized modules encrypt at collection.
os.environ["GIT_TOKEN_AES_KEY"] = "12345678901234567890123456789012"
os.environ["GIT_TOKEN_AES_IV"] = "1234567890123456"
os.environ["SHARE_TOKEN_AES_KEY"] = "12345678901234567890123456789012"
os.environ["SHARE_TOKEN_AES_IV"] = "1234567890123456"
os.environ["LOG_LEVEL"] = "INFO"

from app.core.config import Settings
from app.core.security import create_access_token, get_password_hash, pwd_context
from app.db.base import Base

# Import all models to ensure they are registered with same Base instance
from app.models import *
from app.models.api_key import KEY_TYPE_PERSONAL, APIKey

# Import all models to ensure they are registered with Base
from app.models.kind import Kind
from app.models.skill_binary import SkillBinary
from app.models.subtask import Subtask
from app.models.user import User
from tests.mcp_oauth_cache import mcp_session_cache  # noqa: F401


@pytest.fixture(autouse=True)
def plugin_write_backend(monkeypatch: pytest.MonkeyPatch):
    """Mock external coordination services while exercising transaction hooks."""
    from app.services import plugin_write_coordination as coordination
    from tests.plugin_write_fakes import FakePluginRedis

    redis = FakePluginRedis()
    monkeypatch.setattr(coordination, "_redis_client", lambda: redis)
    from app.services import plugin_write_resources

    monkeypatch.setattr(plugin_write_resources, "redis_client", lambda: redis)
    return redis


@pytest.fixture(scope="session", autouse=True)
def use_fast_test_password_hashing() -> Generator[None, None, None]:
    """Use the minimum bcrypt work factor while exercising password behavior."""

    original_rounds = pwd_context.handler("bcrypt").default_rounds
    pwd_context.update(bcrypt__rounds=4)
    yield
    pwd_context.update(bcrypt__rounds=original_rounds)


class FakeIMSessionRedisClient:
    class _Lock:
        def __init__(self) -> None:
            self._lock = asyncio.Lock()
            self.local = SimpleNamespace(token=None)
            self.owner_token = None

        async def __aenter__(self) -> "FakeIMSessionRedisClient._Lock":
            await self.acquire()
            return self

        async def __aexit__(self, *_args) -> None:
            await self.release()

        async def acquire(self) -> bool:
            await self._lock.acquire()
            self.local.token = uuid.uuid4().hex.encode()
            self.owner_token = self.local.token
            return True

        async def owned(self) -> bool:
            return self._lock.locked() and self.owner_token == self.local.token

        async def release(self) -> None:
            self.local.token = None
            self.owner_token = None
            self._lock.release()

    def __init__(self, cache: "FakeIMSessionCache") -> None:
        self._cache = cache

    def lock(self, _name: str, **_options) -> "FakeIMSessionRedisClient._Lock":
        return self._cache.locks.setdefault(_name, self._Lock())

    async def eval(self, script: str, numkeys: int, *args: Any) -> bytes | int | None:
        if numkeys == 1:
            assert script == "return redis.call('get', KEYS[1])"
            value = await self._cache.get(args[0])
            return json.dumps(value).encode() if value is not None else None
        from app.services.im.runtime_questions import STATE_COMMIT

        assert script == STATE_COMMIT
        assert numkeys == 2
        lock_key, key, token, document, ttl = args
        if self._cache.locks[lock_key].owner_token != token:
            return 0
        await self._cache.set(key, json.loads(document), expire=ttl or None)
        return 1

    async def zadd(self, key: str, mapping: dict[str, float]) -> int:
        zset = self._cache.zsets.setdefault(key, {})
        zset.update(mapping)
        return len(mapping)

    async def zrevrange(self, key: str, start: int, end: int) -> list[bytes]:
        items = sorted(
            self._cache.zsets.get(key, {}).items(),
            key=lambda item: item[1],
            reverse=True,
        )
        if end == -1:
            selected = items[start:]
        else:
            selected = items[start : end + 1]
        return [member.encode("utf-8") for member, _score in selected]

    async def zrem(self, key: str, *members: str) -> int:
        zset = self._cache.zsets.get(key, {})
        removed = 0
        for member in members:
            if member in zset:
                removed += 1
                del zset[member]
        return removed

    async def zremrangebyscore(
        self,
        key: str,
        minimum: str | float,
        maximum: str | float,
    ) -> int:
        lower = float("-inf") if minimum == "-inf" else float(minimum)
        upper = float("inf") if maximum == "+inf" else float(maximum)
        zset = self._cache.zsets.get(key, {})
        expired = [member for member, score in zset.items() if lower <= score <= upper]
        for member in expired:
            del zset[member]
        return len(expired)

    async def aclose(self) -> None:
        return None


class FakeIMSessionCache:
    def __init__(self) -> None:
        self.values: dict[str, Any] = {}
        self.expires: dict[str, int | None] = {}
        self.zsets: dict[str, dict[str, float]] = {}
        self.locks: dict[str, FakeIMSessionRedisClient._Lock] = {}

    async def get(self, key: str) -> Any:
        # Redis serializes values, so callers never share mutable snapshots.
        return copy.deepcopy(self.values.get(key))

    async def set(self, key: str, value: Any, expire: int | None = None) -> bool:
        self.values[key] = copy.deepcopy(value)
        self.expires[key] = expire
        return True

    async def get_or_raise(self, key: str) -> Any:
        return await self.get(key)

    async def set_or_raise(
        self, key: str, value: Any, expire: int | None = None
    ) -> bool:
        return await self.set(key, value, expire)

    async def setnx(self, key: str, value: Any, expire: int | None = None) -> bool:
        if key in self.values:
            return False
        return await self.set(key, value, expire)

    async def delete(self, key: str) -> bool:
        existed = key in self.values
        self.values.pop(key, None)
        self.expires.pop(key, None)
        return existed

    async def pop(self, key: str) -> Any:
        value = self.values.pop(key, None)
        self.expires.pop(key, None)
        return value

    async def _get_client(self) -> FakeIMSessionRedisClient:
        return FakeIMSessionRedisClient(self)

    @asynccontextmanager
    async def _client_context(self):
        yield await self._get_client()


@pytest.fixture
def fake_im_session_cache(monkeypatch: pytest.MonkeyPatch) -> FakeIMSessionCache:
    cache = FakeIMSessionCache()
    monkeypatch.setattr("app.services.im.session_service.cache_manager", cache)
    monkeypatch.setattr("app.services.im.runtime_questions.cache_manager", cache)
    return cache


@pytest.fixture(autouse=True)
def test_sensitive_data_crypto_env(
    monkeypatch: pytest.MonkeyPatch,
) -> Generator[None, None, None]:
    """Provide explicit test crypto config for sensitive-data encryption."""

    from shared.utils import crypto

    monkeypatch.setenv("GIT_TOKEN_AES_KEY", "12345678901234567890123456789012")
    monkeypatch.setenv("GIT_TOKEN_AES_IV", "1234567890123456")
    crypto._aes_key = None
    crypto._aes_iv = None
    yield
    crypto._aes_key = None
    crypto._aes_iv = None


def get_test_database_url(worker_id: str = "master") -> str:
    """
    Generate a unique database URL for each pytest-xdist worker.
    For single-process runs (worker_id="master"), use in-memory database.
    For parallel runs, use file-based databases to avoid conflicts.
    """
    if worker_id == "master":
        # Single process: use in-memory database with shared cache
        return "sqlite:///file:testdb?mode=memory&cache=shared&uri=true"
    else:
        # Parallel: use unique file-based database per worker
        # Use a unique suffix to avoid conflicts even if worker_id is reused
        unique_suffix = f"{worker_id}_{uuid.uuid4().hex[:8]}"
        tmp_dir = tempfile.gettempdir()
        db_path = os.path.join(tmp_dir, f"test_wegent_{unique_suffix}.db")
        return f"sqlite:///{db_path}"


def _set_sqlite_pragma(dbapi_conn, connection_record):
    """Set SQLite PRAGMA settings for better concurrent access."""
    cursor = dbapi_conn.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA busy_timeout=30000")  # 30 seconds timeout
    cursor.close()


def _register_sqlite_functions(dbapi_conn, connection_record):
    """Register share lookup functions on every SQLite connection."""
    # SQLite unit fixtures use the same SHA-256 expression as MySQL share lookup.
    dbapi_conn.create_function(
        "sha2",
        2,
        lambda value, bits: (
            hashlib.sha256(value.encode("utf-8")).hexdigest()
            if value is not None and bits == 256
            else None
        ),
        deterministic=True,
    )


# Session-scoped engine and tables - created once per test session (per worker)
@pytest.fixture(scope="session")
def test_engine(worker_id):
    """
    Create a test database engine once per test session (per worker).
    This significantly speeds up tests by avoiding repeated engine creation.
    """
    db_url = get_test_database_url(worker_id)
    # Add timeout setting to reduce database lock issues
    connect_args = {
        "check_same_thread": False,
        "timeout": 30,  # Wait up to 30 seconds for locks
    }
    # Use NullPool for file-based databases to avoid connection pool issues
    # For in-memory database, use StaticPool
    from sqlalchemy.pool import NullPool, StaticPool

    poolclass = StaticPool if worker_id == "master" else NullPool

    engine = create_engine(
        db_url,
        connect_args=connect_args,
        poolclass=poolclass,
        pool_pre_ping=True,
    )

    event.listen(engine, "connect", _register_sqlite_functions)
    # Enable WAL mode for better concurrent access (only for file-based databases)
    if worker_id != "master":
        event.listen(engine, "connect", _set_sqlite_pragma)

    Base.metadata.create_all(bind=engine)
    yield engine
    Base.metadata.drop_all(bind=engine)
    engine.dispose()
    # Clean up file-based database if used
    if worker_id != "master":
        # Clean up all test_wegent_*.db files for this worker
        tmp_dir = tempfile.gettempdir()
        unique_suffix = f"{worker_id}_{uuid.uuid4().hex[:8]}"
        db_path = os.path.join(tmp_dir, f"test_wegent_{unique_suffix}.db")
        if os.path.exists(db_path):
            os.remove(db_path)
        # Also clean up WAL and SHM files
        wal_path = db_path + "-wal"
        shm_path = db_path + "-shm"
        if os.path.exists(wal_path):
            os.remove(wal_path)
        if os.path.exists(shm_path):
            os.remove(shm_path)


@pytest.fixture(scope="session")
def worker_id(request):
    """
    Get the pytest-xdist worker id.
    Returns 'master' for single-process runs.
    """
    if hasattr(request.config, "workerinput"):
        return request.config.workerinput["workerid"]
    return "master"


@pytest.fixture(scope="session")
def test_session_factory(test_engine):
    """
    Create a session factory once per test session.
    """
    return sessionmaker(
        autocommit=False, autoflush=False, bind=test_engine, expire_on_commit=False
    )


@pytest.fixture(scope="function")
def mcp_test_db(
    tmp_path, monkeypatch: pytest.MonkeyPatch, mcp_session_cache
) -> Generator[Session, None, None]:
    """Expose committed MCP state to independent transaction sessions."""
    from app.services import user_mcp_service as mcp_module

    engine = create_engine(
        f"sqlite:///{tmp_path}/mcp.sqlite", connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(mcp_module, "SessionLocal", factory, raising=False)
    monkeypatch.setattr("app.db.timezone.DATABASE_DATETIME_TIMEZONE", timezone.utc)
    try:
        with factory() as db:
            yield db
    finally:
        engine.dispose()


@pytest.fixture(scope="function")
def test_db(
    test_engine, test_session_factory, monkeypatch: pytest.MonkeyPatch
) -> Generator[Session, None, None]:
    """
    Create a test database session with transaction rollback.
    Each test function gets a clean database state via transaction rollback.
    This is much faster than recreating tables for each test.
    """
    monkeypatch.setattr("app.db.timezone.DATABASE_DATETIME_TIMEZONE", timezone.utc)

    # Start a connection and begin a transaction
    connection = test_engine.connect()
    transaction = connection.begin()

    # Create a session bound to this connection
    db = test_session_factory(bind=connection)

    # Begin a nested transaction (savepoint)
    nested = connection.begin_nested()

    # If the application code calls session.commit(), restart the nested transaction
    @event.listens_for(db, "after_transaction_end")
    def restart_savepoint(session, trans):
        nonlocal nested
        if trans.nested and not trans._parent.nested:
            nested = connection.begin_nested()

    try:
        yield db
    finally:
        db.close()
        # Rollback the transaction to restore database state
        transaction.rollback()
        connection.close()


@pytest.fixture(scope="function")
def runtime_transcript_sessions(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> list[Session]:
    """Keep packet sessions independent inside a unit test's outer transaction."""
    from app.services import runtime_work_service

    sessions: list[Session] = []

    @contextmanager
    def session() -> Generator[Session, None, None]:
        with Session(
            bind=test_db.get_bind(),
            autoflush=False,
            join_transaction_mode="create_savepoint",
        ) as db:
            sessions.append(db)
            yield db

    monkeypatch.setattr(runtime_work_service, "get_db_session", session, raising=False)
    return sessions


@pytest.fixture(scope="function")
def plugin_write_sessions(test_db: Session, monkeypatch: pytest.MonkeyPatch):
    """Give plugin workers independent sessions inside the test transaction."""
    from app.services import plugin_write_operations

    connection = test_db.get_bind()

    @contextmanager
    def session() -> Generator[Session, None, None]:
        with Session(bind=connection, join_transaction_mode="create_savepoint") as db:
            yield db

    monkeypatch.setattr(plugin_write_operations, "get_db_session", session)


@pytest.fixture(scope="function")
async def async_test_db(monkeypatch: pytest.MonkeyPatch):
    """
    Async test DB session for testing async service methods.
    Uses an independent in-memory SQLite database with its own tables.
    Data setup should be done via this session (not test_db).
    """
    monkeypatch.setattr("app.db.timezone.DATABASE_DATETIME_TIMEZONE", timezone.utc)
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    factory = async_sessionmaker(engine, expire_on_commit=False)

    async with factory() as session:
        yield session

    await engine.dispose()


@pytest.fixture(scope="function")
def test_settings() -> Settings:
    """
    Create test settings with overridden values.
    """
    return Settings(
        PROJECT_NAME="Test Project",
        DATABASE_URL="sqlite:///test.db",
        SECRET_KEY="test-secret-key-for-testing-only",
        ALGORITHM="HS256",
        ACCESS_TOKEN_EXPIRE_MINUTES=30,
        ENABLE_API_DOCS=False,
        REDIS_URL="redis://localhost:6379/1",
    )


@pytest.fixture(scope="function")
def test_user(test_db: Session) -> User:
    """
    Create a test user in the database.
    """
    user = User(
        user_name="testuser",
        password_hash=get_password_hash("testpassword123"),
        email="test@example.com",
        is_active=True,
        git_info=None,
    )
    test_db.add(user)
    test_db.commit()
    test_db.refresh(user)
    return user


@pytest.fixture(scope="function")
def test_admin_user(test_db: Session) -> User:
    """
    Create a test admin user in the database.
    """
    admin = User(
        user_name="admin",
        password_hash=get_password_hash("adminpassword123"),
        email="admin@example.com",
        is_active=True,
        git_info=None,
        role="admin",
    )
    test_db.add(admin)
    test_db.commit()
    test_db.refresh(admin)
    return admin


@pytest.fixture(scope="function")
def test_inactive_user(test_db: Session) -> User:
    """
    Create an inactive test user in the database.
    """
    user = User(
        user_name="inactiveuser",
        password_hash=get_password_hash("inactive123"),
        email="inactive@example.com",
        is_active=False,
        git_info=None,
    )
    test_db.add(user)
    test_db.commit()
    test_db.refresh(user)
    return user


@pytest.fixture(scope="function")
def test_token(test_user: User) -> str:
    """
    Create a valid JWT token for the test user.
    """
    return create_access_token(data={"sub": test_user.user_name})


@pytest.fixture(scope="function")
def test_admin_token(test_admin_user: User) -> str:
    """
    Create a valid JWT token for the test admin user.
    """
    return create_access_token(data={"sub": test_admin_user.user_name})


@pytest.fixture(scope="function")
def test_task_token(test_user: User) -> str:
    """
    Create a valid task token for the test user, usable with executor/MCP auth.
    """
    from app.services.auth.task_token import create_task_token

    return create_task_token(
        task_id=1,
        subtask_id=1,
        user_id=test_user.id,
        user_name=test_user.user_name,
    )


@pytest.fixture(scope="session")
def test_app() -> FastAPI:
    """Create the API application once per test worker."""

    from app.core.rate_limit import limiter
    from app.main import create_app

    app = create_app()

    # Disable rate limiting for tests to avoid Redis connection issues
    # The limiter is initialized at module load time and may have Redis enabled
    # but Redis connections can become stale during parallel test runs
    limiter.enabled = False

    return app


@pytest.fixture(scope="function")
def test_client(
    test_app: FastAPI,
    test_db: Session,
) -> Generator[TestClient, None, None]:
    """Create an isolated client for the worker's shared application."""

    from app.api.dependencies import get_db

    # Override database dependency to always return the same test_db session
    def override_get_db():
        try:
            # Return the test_db session directly without yielding
            # This ensures the same session is used across all requests
            yield test_db
        except Exception:
            test_db.rollback()
            raise

    original_overrides = test_app.dependency_overrides.copy()
    test_app.dependency_overrides[get_db] = override_get_db
    client = TestClient(test_app)
    yield client
    client.close()
    test_app.dependency_overrides.clear()
    test_app.dependency_overrides.update(original_overrides)


@pytest.fixture(scope="function")
def mock_redis(mocker):
    """
    Mock Redis client for testing.
    """
    mock_redis_client = mocker.MagicMock()
    mock_redis_client.get.return_value = None
    mock_redis_client.set.return_value = True
    mock_redis_client.delete.return_value = True
    mock_redis_client.exists.return_value = False
    return mock_redis_client


@pytest.fixture(scope="function")
def test_api_key(test_db: Session, test_user: User) -> Tuple[str, APIKey]:
    """
    Create a test API key for the test user.
    Returns a tuple of (raw_key, api_key_record).
    """
    raw_key = "wg-test-api-key-12345"
    key_hash = hashlib.sha256(raw_key.encode()).hexdigest()
    api_key = APIKey(
        user_id=test_user.id,
        key_hash=key_hash,
        key_prefix="wg-test...",
        name="Test API Key",
        key_type=KEY_TYPE_PERSONAL,
        description="Test API key for unit tests",
        expires_at=datetime.utcnow() + timedelta(days=365),
        is_active=True,
    )
    test_db.add(api_key)
    test_db.commit()
    test_db.refresh(api_key)
    return raw_key, api_key


@pytest.fixture(scope="function")
def test_admin_api_key(test_db: Session, test_admin_user: User) -> Tuple[str, APIKey]:
    """
    Create a test API key for the admin user.
    Returns a tuple of (raw_key, api_key_record).
    """
    raw_key = "wg-admin-api-key-12345"
    key_hash = hashlib.sha256(raw_key.encode()).hexdigest()
    api_key = APIKey(
        user_id=test_admin_user.id,
        key_hash=key_hash,
        key_prefix="wg-admin...",
        name="Admin API Key",
        key_type=KEY_TYPE_PERSONAL,
        description="Admin API key for unit tests",
        expires_at=datetime.utcnow() + timedelta(days=365),
        is_active=True,
    )
    test_db.add(api_key)
    test_db.commit()
    test_db.refresh(api_key)
    return raw_key, api_key


@pytest.fixture(scope="module")
def python_reference_routes(test_app):
    """Exercise the former Python contracts without mounting them in production."""
    from fastapi import APIRouter

    from app.api.endpoints import (
        cloud_projects,
        connector_apps,
        deliveries,
        issue_activity_comments,
        loop_item_executions,
        project_automations,
        runtime_profiles,
        runtime_work,
        wework_transcripts,
    )
    from app.api.endpoints.internal import workspace_archives
    from app.core.config import settings
    from tests.reference_http_routes import install_reference_routes

    refs = APIRouter(dependency_overrides_provider=test_app)
    install_reference_routes(refs)
    from app.api.endpoints import sites

    refs.add_api_route(
        settings.API_PREFIX + "/sites/{siteid}/access",
        sites.update_site_access_policy,
        methods=["PUT"],
        response_model=sites.SiteAccessPolicy,
        response_model_exclude_none=True,
    )
    for module, prefix in (
        (cloud_projects, "/v1/cloud-projects"),
        (connector_apps, "/connector-apps"),
        (deliveries, "/v1"),
        (issue_activity_comments, "/v1"),
        (loop_item_executions, "/v1/cloud-projects"),
        (project_automations, "/v1/cloud-projects"),
        (runtime_profiles, "/v1/cloud-projects"),
        (runtime_work, "/runtime-work"),
        (wework_transcripts, "/wework-transcripts"),
        (workspace_archives, "/internal"),
    ):
        refs.include_router(
            module.reference_router, prefix=settings.API_PREFIX + prefix
        )

    original = test_app.router.routes
    schema = test_app.openapi_schema
    test_app.openapi_schema = None
    test_app.router.routes = [*refs.routes, *original]
    try:
        yield
    finally:
        test_app.router.routes = original
        test_app.openapi_schema = schema


@pytest.fixture(autouse=True)
def knowledge_ipc(request, monkeypatch):
    """Keep unit tests local. IPC contract tests provide their own transport."""
    if request.path.stem != "test_ipc_auth" and not os.getenv("WEGENT_IPC_SOCKET"):
        from tests import ipc_auth

        ipc_auth.install(monkeypatch)
    if "ipc" in request.path.stem or os.getenv("WEGENT_IPC_SOCKET"):
        return
    from tests import ipc_launch, ipc_models, ipc_roles, ipc_subscriptions

    for module in (ipc_launch, ipc_models, ipc_roles, ipc_subscriptions):
        module.install(monkeypatch)
