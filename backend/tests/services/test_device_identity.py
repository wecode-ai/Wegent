# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Registration identity and schema-independent serialization regressions."""

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Barrier

import pytest
from fastapi import HTTPException
from sqlalchemy import MetaData, create_engine
from sqlalchemy.orm import Session

from app.models.device_identity_alias import (
    install_sqlite_alias_projection,
    remove_sqlite_alias_projection,
)
from app.models.kind import Kind
from app.models.user import User
from app.services.device.alias_projection import backfill_alias_batch
from app.services.device.identity import (
    DeviceIdentityConflictError,
    creation_device_aliases,
    record_route_id,
)
from app.services.device.local_provider import AppDeviceProvider
from app.services.device_service import device_service


def register(db, user_id=7, **kwargs):
    return device_service.upsert_device_crd(
        db,
        user_id,
        "app-route",
        "My Wework",
        device_type="app",
        runtime_instance_id="runtime-app",
        app_device_id="electron-app",
        **kwargs,
    )


@pytest.mark.parametrize(
    "legacy_value",
    [True, 1e-7, float("nan"), ["desktop", True], {"device": None}, "legacy%_\0app"],
)
def test_creation_aliases_resolve_legacy_json_values(test_db, legacy_value):
    app = Kind(
        user_id=7,
        namespace="default",
        kind="Device",
        name="legacy-app",
        is_active=True,
        json={"spec": {"deviceType": "app", "appDeviceId": legacy_value}},
    )
    test_db.add(app)
    test_db.flush()
    backfill_alias_batch(test_db)
    submitted = str(legacy_value)
    assert creation_device_aliases(test_db, user_id=7, device_id=submitted) == {
        submitted,
        "legacy-app",
        record_route_id(app),
    }
    padded = f"\t{submitted}\n"
    assert creation_device_aliases(test_db, user_id=7, device_id=padded) == {
        padded,
        submitted,
        "legacy-app",
        record_route_id(app),
    }
    assert creation_device_aliases(test_db, user_id=8, device_id=submitted) == {
        submitted
    }


def test_sqlite_creation_aliases_replace_distinct_large_legacy_integers(test_db):
    former = 10**30
    replacement = former + 1
    app = Kind(
        user_id=7,
        namespace="default",
        kind="Device",
        name="legacy-app",
        is_active=True,
        json={"spec": {"deviceType": "app", "deviceId": former}},
    )
    test_db.add(app)
    test_db.flush()
    backfill_alias_batch(test_db)
    route = record_route_id(app)
    assert creation_device_aliases(test_db, user_id=7, device_id=str(former)) == {
        str(former),
        route,
        "legacy-app",
    }

    app.json = {"spec": {"deviceType": "app", "deviceId": replacement}}
    test_db.flush()
    with pytest.raises(HTTPException) as exc:
        creation_device_aliases(test_db, user_id=7, device_id=str(former))
    assert exc.value.status_code == 503
    assert backfill_alias_batch(test_db)
    assert creation_device_aliases(test_db, user_id=7, device_id=str(former)) == {
        str(former)
    }
    assert creation_device_aliases(test_db, user_id=7, device_id=str(replacement)) == {
        str(replacement),
        route,
        "legacy-app",
    }


@pytest.mark.parametrize("non_app_type", ["local", "app\0suffix"])
def test_creation_aliases_exclude_ambiguous_legacy_identifiers(test_db, non_app_type):
    apps = [
        Kind(
            user_id=7,
            namespace="default",
            kind="Device",
            name=name,
            is_active=True,
            json={"spec": {"deviceType": "app", "deviceId": device_id}},
        )
        for name, device_id in [("first", "True"), ("second", True)]
    ]
    test_db.add_all(apps)
    test_db.flush()
    assert backfill_alias_batch(test_db)
    assert creation_device_aliases(test_db, user_id=7, device_id="True") == {"True"}
    route = record_route_id(apps[0])
    assert creation_device_aliases(test_db, user_id=7, device_id=route) == {
        route,
        "first",
    }
    apps[1].json = {"spec": {"deviceType": non_app_type, "deviceId": True}}
    test_db.flush()
    assert backfill_alias_batch(test_db)
    assert creation_device_aliases(test_db, user_id=7, device_id="True") == {
        "True",
        "first",
        route,
    }


def test_registration_rejects_reserved_record_route(test_db):
    with pytest.raises(DeviceIdentityConflictError, match="reserved routing prefix"):
        device_service.upsert_device_crd(test_db, 7, "app-record-123", "Invalid")


def test_repeated_registration_preserves_record_and_inactive_history(test_db):
    stale = Kind(
        user_id=7,
        kind="Device",
        name="app-route",
        namespace="default",
        is_active=False,
        json={"spec": {"runtimeInstanceId": "runtime-old"}},
    )
    active = Kind(
        user_id=7,
        kind="Device",
        name="app-route",
        namespace="default",
        is_active=True,
        json={
            "spec": {
                "runtimeInstanceId": "runtime-app",
                "appDeviceId": "electron-app",
                "deviceType": "app",
            }
        },
    )
    test_db.add_all([stale, active])
    test_db.commit()
    original_id = active.id
    assert register(test_db).id == original_id
    assert register(test_db).id == original_id
    test_db.refresh(stale)
    assert stale.is_active is False


def test_changed_app_identity_rebinds_same_runtime_record(test_db):
    original = register(test_db)
    replacement = device_service.upsert_device_crd(
        test_db,
        7,
        original.name,
        "Other Wework",
        device_type="app",
        runtime_instance_id="runtime-app",
        app_device_id="electron-other",
    )

    test_db.refresh(original)
    assert replacement.id == original.id
    assert original.json["spec"]["appDeviceId"] == "electron-other"
    assert original.is_active is True


def test_changed_app_identity_reactivates_same_runtime_record(test_db):
    removed = register(test_db)
    removed.is_active = False
    test_db.commit()

    replacement = device_service.upsert_device_crd(
        test_db,
        7,
        removed.name,
        "Replacement Wework",
        device_type="app",
        runtime_instance_id="runtime-app",
        app_device_id="electron-replacement",
    )

    test_db.refresh(removed)
    assert replacement.id == removed.id
    assert removed.is_active is True
    assert removed.json["spec"]["appDeviceId"] == "electron-replacement"


def test_same_app_identity_reactivates_removed_record(test_db):
    removed = register(test_db)
    removed.is_active = False
    test_db.commit()

    restored = register(test_db)

    assert restored.id == removed.id
    assert restored.is_active is True


@pytest.mark.parametrize("runtime_id,app_id", [(None, "app"), ("", None), (" ", "app")])
def test_app_registration_requires_persistent_runtime_identity(
    test_db, runtime_id, app_id
):
    with pytest.raises(DeviceIdentityConflictError, match="requires a persistent"):
        device_service.upsert_device_crd(
            test_db,
            7,
            "new-app",
            "Wework",
            device_type="app",
            runtime_instance_id=runtime_id,
            app_device_id=app_id,
        )
    assert test_db.query(Kind).filter_by(name="new-app").count() == 0


def test_app_without_ipc_exposure_does_not_invent_app_device_id(test_db):
    device = device_service.upsert_device_crd(
        test_db,
        7,
        "standalone-app",
        "App",
        device_type="app",
        runtime_instance_id="runtime-standalone",
    )
    assert device.json["spec"]["appDeviceId"] is None


async def test_provider_registration_uses_same_identity_guard(test_db):
    from unittest.mock import AsyncMock, patch

    device = register(test_db)
    provider = AppDeviceProvider()
    with patch.object(provider, "_set_online", AsyncMock()) as online:
        other = await provider.register(
            test_db,
            7,
            device.name,
            "Other Wework",
            socket_id="other-socket",
            runtime_instance_id="runtime-other",
            app_device_id="electron-other",
        )
        result = await provider.register(
            test_db,
            7,
            device.name,
            "My Wework",
            socket_id="valid-socket",
            runtime_instance_id="runtime-app",
            app_device_id="electron-app",
            capabilities=["coding"],
        )
        assert other["id"] != device.id
        assert result == {"id": device.id, "is_default": False}
        assert online.await_count == 2
        assert (
            online.await_args_list[0].kwargs["runtime_instance_id"] == "runtime-other"
        )
        assert online.await_args_list[1].kwargs["runtime_instance_id"] == "runtime-app"
    test_db.refresh(device)
    assert device.json["spec"]["capabilities"] == ["coding"]


@pytest.mark.parametrize("different_runtimes", [False, True])
def test_concurrent_first_registration_is_idempotent(tmp_path, different_runtimes):
    engine = create_engine(f"sqlite:///{tmp_path / 'registrations.sqlite3'}")
    User.__table__.create(engine)
    Kind.__table__.create(engine)
    barrier = Barrier(4)

    def connect(index):
        with Session(engine) as db:
            barrier.wait(timeout=10)
            runtime_id = f"runtime-{index}" if different_runtimes else "runtime-app"
            device = device_service.upsert_device_crd(
                db,
                7,
                "app-route",
                "Wework",
                device_type="app",
                runtime_instance_id=runtime_id,
                app_device_id="electron-app",
            )
            return device.id

    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            ids = list(pool.map(connect, range(4)))
        expected_records = 4 if different_runtimes else 1
        assert len(set(ids)) == expected_records
        with Session(engine) as db:
            assert (
                db.query(Kind).filter_by(kind="Device", is_active=True).count()
                == expected_records
            )
    finally:
        engine.dispose()


def test_existing_schema_accepts_legacy_duplicates_without_migration(test_db):
    register(test_db)
    for values in [
        {"user_id": 8},
        {"namespace": "other"},
        {"is_active": False},
        {"kind": "Team"},
        {"kind": "Team"},
    ]:
        fields = dict(user_id=7, namespace="default", kind="Device", is_active=True)
        fields.update(values)
        test_db.add(Kind(name="app-route", json={}, **fields))
    test_db.commit()
    test_db.add(
        Kind(user_id=7, namespace="default", kind="Device", name="app-route", json={})
    )
    test_db.commit()
    assert "active_device_name" not in Kind.__table__.columns


def test_registration_selects_exact_legacy_installation_and_preserves_others(test_db):
    first = register(test_db)
    other = Kind(
        user_id=7,
        namespace="default",
        kind="Device",
        name="app-route",
        json={
            "spec": {
                "deviceType": "app",
                "deviceId": "app-route",
                "runtimeInstanceId": "runtime-other",
                "appDeviceId": "electron-other",
            }
        },
    )
    duplicate = Kind(
        user_id=7, namespace="default", kind="Device", name="app-route", json=first.json
    )
    test_db.add_all([other, duplicate])
    test_db.commit()
    assert register(test_db).id == first.id
    assert (
        device_service.upsert_device_crd(
            test_db,
            7,
            "app-route",
            "Second",
            device_type="app",
            runtime_instance_id="runtime-other",
            app_device_id="electron-other",
        ).id
        == other.id
    )
    test_db.refresh(duplicate)
    assert duplicate.is_active is True
    unknown = device_service.upsert_device_crd(
        test_db,
        7,
        "app-route",
        "Unknown",
        device_type="app",
        runtime_instance_id="runtime-unknown",
        app_device_id="electron-unknown",
    )
    assert unknown.id not in {first.id, other.id, duplicate.id}


def test_creation_alias_projection_resumes_without_authorizing_partial_backfill(
    test_db, monkeypatch
):
    from app.services.device import alias_projection

    monkeypatch.setattr(alias_projection, "_BATCH_SIZE", 1)
    first = Kind(
        user_id=7,
        kind="Device",
        namespace="default",
        name="one",
        is_active=True,
        json={"spec": {"deviceId": {"historical": [True, 1.0]}}},
    )
    second = Kind(
        user_id=7,
        kind="Device",
        namespace="default",
        name="two",
        is_active=True,
        json={"spec": {"deviceId": ["second"]}},
    )
    test_db.add_all([first, second])
    test_db.commit()
    assert alias_projection.backfill_alias_batch(test_db)
    test_db.rollback()
    with pytest.raises(HTTPException) as rolled_back:
        creation_device_aliases(test_db, user_id=7, device_id="one")
    assert rolled_back.value.status_code == 503

    assert alias_projection.backfill_alias_batch(test_db)
    test_db.commit()
    with pytest.raises(HTTPException) as partial:
        creation_device_aliases(test_db, user_id=7, device_id="one")
    assert partial.value.status_code == 503

    assert alias_projection.backfill_alias_batch(test_db)
    test_db.commit()
    assert not alias_projection.backfill_alias_batch(test_db)
    assert creation_device_aliases(test_db, user_id=7, device_id="one") == {
        "one",
        "{'historical': [True, 1.0]}",
    }
    assert creation_device_aliases(test_db, user_id=7, device_id="['second']") == {
        "two",
        "['second']",
    }


def test_sqlite_old_writer_remains_compatible_after_alias_upgrade(tmp_path):
    path = tmp_path / "aliases.sqlite3"
    engine = create_engine(f"sqlite:///{path}")
    try:
        Kind.__table__.to_metadata(MetaData()).create(engine)
        with closing(sqlite3.connect(path)) as old_writer:
            old_writer.execute(
                "INSERT INTO kinds (id, user_id, kind, namespace, name, json, is_active) "
                "VALUES (1, 7, 'Device', 'default', 'legacy-app', ?, 1)",
                (json.dumps({"spec": {"deviceType": "app", "deviceId": "before"}}),),
            )
            old_writer.commit()

            with engine.begin() as connection:
                install_sqlite_alias_projection(connection)
            with Session(engine) as reader:
                assert creation_device_aliases(
                    reader, user_id=7, device_id="before"
                ) == {"before", "legacy-app", "app-record-1"}

            old_writer.execute(
                "UPDATE kinds SET json = ? WHERE id = 1",
                (json.dumps({"spec": {"deviceType": "app", "deviceId": "after"}}),),
            )
            old_writer.commit()
            with Session(engine) as reader:
                assert creation_device_aliases(
                    reader, user_id=7, device_id="before"
                ) == {"before"}
                assert creation_device_aliases(
                    reader, user_id=7, device_id="after"
                ) == {
                    "after",
                    "legacy-app",
                    "app-record-1",
                }

            old_writer.execute("UPDATE kinds SET is_active = 0 WHERE id = 1")
            old_writer.commit()
            with Session(engine) as reader:
                assert creation_device_aliases(
                    reader, user_id=7, device_id="after"
                ) == {"after"}
            with engine.begin() as connection:
                remove_sqlite_alias_projection(connection)
            old_writer.execute("UPDATE kinds SET is_active = 1 WHERE id = 1")
            old_writer.commit()
            with engine.begin() as connection:
                install_sqlite_alias_projection(connection)
            with Session(engine) as reader:
                assert creation_device_aliases(
                    reader, user_id=7, device_id="after"
                ) == {
                    "after",
                    "legacy-app",
                    "app-record-1",
                }
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    ("legacy_document", "has_duplicates"),
    [
        (
            '{"spec":{"deviceId":"first","deviceId":"last","deviceType":"local","deviceType":"app"}}',
            True,
        ),
        (r'{"spec":{"\u0064eviceId":"last","\u0064eviceType":"app"}}', False),
        (
            r'{"\u0073pec":{"deviceId":"first","deviceType":"local"},"spec":{"deviceId":"last","deviceType":"app"}}',
            True,
        ),
        (r'{"\u0073pec":{"deviceId":"last","deviceType":"app"}}', False),
    ],
)
def test_sqlite_legacy_property_names_follow_python_after_upgrade(
    tmp_path, legacy_document, has_duplicates
):
    path = tmp_path / "legacy-keys.sqlite3"
    engine = create_engine(f"sqlite:///{path}")
    try:
        Kind.__table__.to_metadata(MetaData()).create(engine)
        with closing(sqlite3.connect(path)) as old_writer:
            old_writer.executemany(
                "INSERT INTO kinds (id, user_id, kind, namespace, name, json, is_active) "
                "VALUES (?, 7, 'Device', 'default', ?, ?, 1)",
                [
                    (1, "legacy-app", legacy_document),
                    (
                        2,
                        "ordinary-local",
                        '{"spec":{"deviceId":"last","deviceType":"local"}}',
                    ),
                ],
            )
            old_writer.commit()
            native = old_writer.execute(
                "SELECT json_extract(json, '$.spec.deviceId'), "
                "json_extract(json, '$.spec.deviceType') FROM kinds WHERE id = 1"
            ).fetchone()
            requires_projection = has_duplicates or native != ("last", "app")
            with engine.begin() as connection:
                install_sqlite_alias_projection(connection)

            with Session(engine) as reader:
                if requires_projection:
                    with pytest.raises(HTTPException) as exc:
                        creation_device_aliases(reader, user_id=7, device_id="last")
                    assert exc.value.status_code == 503
                assert backfill_alias_batch(reader) is requires_projection
                reader.commit()
                assert creation_device_aliases(
                    reader, user_id=7, device_id="first"
                ) == {"first"}
                assert creation_device_aliases(reader, user_id=7, device_id="last") == {
                    "last",
                    "legacy-app",
                    "app-record-1",
                }

            changed = legacy_document.replace('"last"', '"updated"')
            old_writer.execute("UPDATE kinds SET json = ? WHERE id = 1", (changed,))
            old_writer.commit()
            with Session(engine) as reader:
                if requires_projection:
                    with pytest.raises(HTTPException) as exc:
                        creation_device_aliases(reader, user_id=7, device_id="last")
                    assert exc.value.status_code == 503
                assert backfill_alias_batch(reader) is requires_projection
                assert creation_device_aliases(reader, user_id=7, device_id="last") == {
                    "last",
                    "ordinary-local",
                }
                assert creation_device_aliases(
                    reader, user_id=7, device_id="updated"
                ) == {"updated", "legacy-app", "app-record-1"}
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    ("code", "message", "retryable"),
    [
        (1054, "Unknown column 'device_alias_missing_legacy'", True),
        (1176, "Key 'ix_device_alias_lookup_1' doesn't exist in table 'kinds'", True),
        (1054, "Unknown column 'user_id'", False),
    ],
)
def test_mysql_alias_partial_migration_refuses_lookup_without_a_scan(
    code, message, retryable
):
    from pymysql.err import OperationalError
    from sqlalchemy.exc import DBAPIError

    from app.services.device.alias_projection import _alias_projection_read

    error = DBAPIError(None, None, OperationalError(code, message))
    with pytest.raises(HTTPException if retryable else DBAPIError) as raised:
        with _alias_projection_read():
            raise error

    if retryable:
        assert raised.value.status_code == 503
    else:
        assert raised.value is error
