"""Isolated MySQL databases shared by collaboration contract checks."""

import os
import uuid
from collections.abc import Iterator

import pytest
import sqlalchemy as sa


@pytest.fixture
def mysql_url() -> Iterator[str]:
    url = sa.engine.make_url(os.environ["COLLABORATION_PERMISSION_MYSQL_TEST_URL"])
    assert url.get_backend_name() == "mysql" and url.host in {"127.0.0.1", "localhost"}
    database = f"collaboration_permissions_test_{uuid.uuid4().hex}"
    admin = sa.create_engine(url.set(database="mysql"), isolation_level="AUTOCOMMIT")
    try:
        with admin.connect() as db:
            db.exec_driver_sql(f"CREATE DATABASE `{database}`")
            try:
                yield url.set(database=database).render_as_string(hide_password=False)
            finally:
                db.exec_driver_sql(f"DROP DATABASE `{database}`")
    finally:
        admin.dispose()
