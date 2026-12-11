"""Regression coverage for desktop aliases sharing one plugin installation."""

from contextlib import nullcontext
from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import event

from app.models.kind import Kind
from app.models.plugin_marketplace import PluginDeviceInstallation
from app.schemas.device import DeviceCapabilityItemResult, DeviceCapabilitySyncResult
from app.services.device import capability_sync_service as sync_module
from app.services.device import runtime_route as route_module
from app.services.device.capability_sync_service import (
    DeviceCapabilitySyncService,
    device_capability_sync_service,
)
from app.services.device.identity import owned_device_target_id
from app.services.device.runtime_route import RuntimeRouteResolver
from app.services.plugin_device_identity import (
    plugin_device_id,
    plugin_device_rows,
    reconcile_plugin_device_rows,
    sync_result_device_id,
)
from app.services.plugin_device_installation_service import (
    plugin_device_installation_service,
)
from app.services.plugin_device_sync import ensure_installed_plugin_on_device
from app.services.plugin_marketplace_service import plugin_marketplace_service
from tests.services.plugin_batch_read_cases import select_reads
from tests.services.test_plugin_marketplace_v2 import _device_install

pytestmark = pytest.mark.usefixtures("plugin_write_sessions")


@pytest.mark.parametrize(
    ("device_type", "execution_target", "expected"),
    [
        ("app", "app-record-90", "app-record-90"),
        ("app", None, "app-record-90"),
        ("cloud", None, "logical-device"),
        ("remote", None, "logical-device"),
    ],
)
def test_provider_targets_do_not_use_colliding_transport_aliases(
    device_type, execution_target, expected
):
    assert (
        owned_device_target_id(
            {
                "id": 90,
                "device_type": device_type,
                "execution_target_id": execution_target,
                "device_id": "logical-device",
                "socket_device_id": "another-app-alias",
            }
        )
        == expected
    )


@pytest.fixture
def alias_install(test_db, test_user):
    installed, release = _device_install(test_db, test_user.id)
    test_db.add(
        Kind(
            user_id=test_user.id,
            namespace="default",
            kind="Device",
            name="runtime-device",
            is_active=True,
            json={
                "spec": {
                    "deviceType": "remote",
                    "deviceId": "runtime-device",
                    "appDeviceId": "electron-app",
                }
            },
        )
    )
    now = datetime.now()
    for device_id, actual, timestamp in (
        ("electron-app", 0, now - timedelta(minutes=1)),
        ("runtime-device", release.id, now),
    ):
        test_db.add(
            PluginDeviceInstallation(
                user_id=test_user.id,
                installed_kind_id=installed.id,
                device_id=device_id,
                desired_release_id=release.id,
                actual_release_id=actual,
                state="installed",
                last_sync_at=timestamp,
            )
        )
    test_db.commit()
    return installed, release


def test_marketplace_alias_uses_latest_device_state_without_writing(
    test_db, test_user, alias_install
):
    installed, release = alias_install
    item = plugin_marketplace_service.get_plugin(
        test_db,
        user_id=test_user.id,
        plugin_id=release.plugin_id,
        device_id="electron-app",
    )
    assert item.installed
    assert not item.updateAvailable
    assert item.currentDeviceInstallation.deviceId == "electron-app"
    assert item.currentDeviceInstallation.actualReleaseId == release.id
    assert test_db.query(PluginDeviceInstallation).count() == 2


def test_sync_through_alias_converges_legacy_records(test_db, test_user, alias_install):
    installed, release = alias_install
    plugin_device_installation_service.record_device_sync_result(
        test_db,
        user_id=test_user.id,
        result=DeviceCapabilitySyncResult(
            device_id="electron-app",
            success=True,
            plugins=[
                DeviceCapabilityItemResult(
                    id=str(installed.id), name="device-state", status="synced"
                )
            ],
        ),
    )
    row = test_db.query(PluginDeviceInstallation).one()
    assert row.device_id == "runtime-device"
    assert row.actual_release_id == release.id
    assert row.state == "installed"


def test_alias_repair_preserves_latest_failure_and_retry_count(
    test_db, test_user, alias_install
):
    installed, release = alias_install
    alias = (
        test_db.query(PluginDeviceInstallation)
        .filter_by(device_id="electron-app")
        .one()
    )
    alias.last_sync_at = datetime.now() + timedelta(seconds=1)
    alias.state = "failed"
    alias.actual_release_id = release.id
    alias.desired_release_id = release.id + 1
    alias.attempt_count = 3
    alias.error_message = "download rejected"
    test_db.commit()
    reconcile_plugin_device_rows(test_db, test_user.id)
    row = test_db.query(PluginDeviceInstallation).one()
    assert row.device_id == "runtime-device"
    assert (row.state, row.attempt_count, row.error_message) == (
        "failed",
        3,
        "download rejected",
    )
    assert row.actual_release_id == release.id


def test_alias_resolution_does_not_read_another_users_install(
    test_db, test_user, alias_install
):
    assert not plugin_device_rows(test_db, test_user.id + 1, "electron-app")


@pytest.fixture
def colliding_devices(test_db, test_user):
    cloud = Kind(
        user_id=test_user.id,
        kind="Device",
        namespace="default",
        name="cloud-canonical",
        is_active=True,
        json={"spec": {"deviceType": "cloud", "deviceId": "cloud-runtime"}},
    )
    app = Kind(
        user_id=test_user.id,
        kind="Device",
        namespace="default",
        name="desktop",
        is_active=True,
        json={"spec": {"deviceType": "app", "deviceId": cloud.name}},
    )
    test_db.add_all([cloud, app])
    test_db.commit()
    return cloud, app


def test_canonical_cloud_receipt_is_not_another_apps_alias(
    test_db, test_user, colliding_devices
):
    installed, release = _device_install(test_db, test_user.id)
    cloud, app = colliding_devices
    app_id = f"app-record-{app.id}"
    now = datetime.now()
    for device_id, state, timestamp in (
        (cloud.name, "installed", now),
        (app_id, "failed", now + timedelta(seconds=1)),
    ):
        test_db.add(
            PluginDeviceInstallation(
                user_id=test_user.id,
                installed_kind_id=installed.id,
                device_id=device_id,
                actual_release_id=release.id,
                state=state,
                last_sync_at=timestamp,
            )
        )
    test_db.commit()

    resolver = RuntimeRouteResolver(session_factory=lambda: nullcontext(test_db))
    assert (
        resolver._resolve_identity(test_user.id, cloud.name).logical_device_id == app_id
    )
    assert (
        resolver._resolve_identity(test_user.id, cloud.name, True).runtime_device_id
        == "cloud-runtime"
    )
    for device_id, state in ((cloud.name, "installed"), (app_id, "failed")):
        assert (
            plugin_device_rows(test_db, test_user.id, device_id, persisted=True)[
                installed.id
            ].state
            == state
        )
    assert (
        plugin_device_rows(test_db, test_user.id, cloud.name)[installed.id].state
        == "failed"
    )
    reconcile_plugin_device_rows(test_db, test_user.id)
    assert {
        row.device_id: row.state
        for row in test_db.query(PluginDeviceInstallation).all()
    } == {cloud.name: "installed", app_id: "failed"}


@pytest.mark.asyncio
@pytest.mark.parametrize("canonical_target", [False, True])
async def test_dispatch_binds_receipts_to_the_selected_owned_device(
    test_db, test_user, colliding_devices, monkeypatch, canonical_target
):
    cloud, app = colliding_devices
    resolver = RuntimeRouteResolver(session_factory=lambda: nullcontext(test_db))
    monkeypatch.setattr(sync_module, "runtime_route_resolver", resolver)
    monkeypatch.setattr(
        route_module.device_service,
        "get_device_online_info",
        AsyncMock(return_value={"socket_id": "socket", "runtime_instance_id": None}),
    )
    sio = SimpleNamespace(call=AsyncMock(return_value={"success": True}))
    monkeypatch.setattr(sync_module, "get_sio", lambda: sio)
    route = (
        await resolver.resolve(
            user_id=test_user.id, submitted_device_id=cloud.name, persisted=True
        )
        if canonical_target
        else None
    )
    result = await DeviceCapabilitySyncService().sync_device_payload(
        user_id=test_user.id,
        device_id=cloud.name,
        payload={"mode": "merge", "plugins": []},
        route=route,
    )
    canonical_id = cloud.name if canonical_target else f"app-record-{app.id}"
    runtime_id = "cloud-runtime" if canonical_target else canonical_id
    assert result.success and result.device_id == cloud.name
    assert sio.call.await_args.args[1]["device_id"] == runtime_id
    assert sync_result_device_id(test_db, test_user.id, result) == canonical_id
    assert "_canonical_device_id" not in result.model_dump()
    forged = DeviceCapabilitySyncResult(
        device_id=cloud.name, success=True, _canonical_device_id=cloud.name
    )
    assert forged._canonical_device_id is None
    assert (
        sync_result_device_id(test_db, test_user.id, forged) == f"app-record-{app.id}"
    )


@pytest.mark.parametrize("device_count", [1, 20, 100])
@pytest.mark.parametrize("reader", ["identity", "payload", "marketplace"])
def test_single_install_lookup_batches_aliases_without_loading_other_installs(
    test_db, test_user, alias_install, device_count, reader
):
    installed, release = alias_install
    user_id, installed_id, release_id = test_user.id, installed.id, release.id
    for index in range(device_count):
        name = f"other-runtime-{index}"
        test_db.add(
            Kind(
                user_id=user_id,
                namespace="default",
                kind="Device",
                name=name,
                is_active=True,
                json={"spec": {"deviceType": "remote", "deviceId": name}},
            )
        )
        for target in (installed_id, installed_id + 1):
            test_db.add(
                PluginDeviceInstallation(
                    user_id=user_id,
                    installed_kind_id=target,
                    device_id=name,
                    desired_release_id=release_id,
                    actual_release_id=release_id,
                    state="installed",
                )
            )
    test_db.commit()
    test_db.expunge_all()
    installed = test_db.get(Kind, installed_id)
    loaded_installs = []

    def loaded(_session, row):
        if isinstance(row, PluginDeviceInstallation):
            loaded_installs.append(row.installed_kind_id)

    event.listen(test_db, "loaded_as_persistent", loaded)
    try:
        with select_reads(test_db) as reads:
            if reader == "payload":
                result = device_capability_sync_service._device_release_overrides(
                    test_db,
                    user_id=user_id,
                    device_id="electron-app",
                    installed_rows=[installed],
                )
                assert result == {}
            elif reader == "marketplace":
                row = plugin_marketplace_service._device_installation(
                    test_db, installed_id, "electron-app"
                )
                assert row.actual_release_id == release_id
            else:
                rows = plugin_device_rows(
                    test_db, user_id, "electron-app", installed_ids=[installed_id]
                )
                assert list(rows) == [installed_id]
                assert rows[installed_id].actual_release_id == release_id
    finally:
        event.remove(test_db, "loaded_as_persistent", loaded)
    assert len(reads) == 2
    assert loaded_installs == [installed_id] * (device_count + 2)


def test_app_record_route_and_legacy_aliases_share_installation(
    test_db, test_user, alias_install
):
    installed, release = alias_install
    device = test_db.query(Kind).filter_by(kind="Device", name="runtime-device").one()
    device.json = {"spec": {"deviceType": "app", "appDeviceId": "electron-app"}}
    test_db.commit()
    route = f"app-record-{device.id}"
    for alias in (route, "runtime-device", "electron-app"):
        assert plugin_device_id(test_db, test_user.id, alias) == route
        assert (
            plugin_device_rows(test_db, test_user.id, alias)[
                installed.id
            ].actual_release_id
            == release.id
        )
    reconcile_plugin_device_rows(test_db, test_user.id)
    assert test_db.query(PluginDeviceInstallation).one().device_id == route


@pytest.mark.asyncio
async def test_installed_state_without_target_release_still_syncs(
    test_db, test_user, alias_install, monkeypatch
):
    installed, release = alias_install
    for row in test_db.query(PluginDeviceInstallation).all():
        row.actual_release_id = 0
    test_db.commit()
    sync = AsyncMock(side_effect=RuntimeError("offline"))
    monkeypatch.setattr(
        device_capability_sync_service, "sync_installed_plugin_to_device_result", sync
    )
    await ensure_installed_plugin_on_device(
        test_db,
        user_id=test_user.id,
        device_id="electron-app",
        installed_id=installed.id,
        manual_retry=True,
    )
    sync.assert_awaited_once()
    assert (
        plugin_device_rows(test_db, test_user.id, "electron-app")[
            installed.id
        ].actual_release_id
        == 0
    )


def test_alias_repair_reloads_rows_deleted_while_waiting_for_the_lease(
    test_db, test_user, alias_install, monkeypatch
):
    from app.services import plugin_device_identity as module

    installed, _ = alias_install
    acquire = module.acquire_plugin_write_locks
    user_id = test_user.id

    def remove_alias(db, targets):
        acquire(db, targets)
        db.query(PluginDeviceInstallation).filter_by(
            user_id=user_id, device_id="runtime-device"
        ).delete(synchronize_session=False)
        db.expire_all()

    monkeypatch.setattr(module, "acquire_plugin_write_locks", remove_alias)
    reconcile_plugin_device_rows(test_db, user_id, installed_ids=[installed.id])
    test_db.commit()
    assert test_db.query(PluginDeviceInstallation).one().device_id == "runtime-device"
