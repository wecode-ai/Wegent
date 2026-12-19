import asyncio
import threading
from contextlib import contextmanager
from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy.exc import OperationalError

from app.models.kind import Kind
from app.models.plugin_marketplace import PluginDeviceInstallation
from app.schemas.device import (
    DeviceCapabilitySyncResponse,
    DeviceCapabilitySyncResult,
)
from app.schemas.installed_plugin import InstalledPlugin
from app.services import plugin_device_installation_service as module
from app.services import plugin_device_sync, plugin_write_operations
from app.services.plugin_device_installation_service import (
    PluginDeviceInstallationService,
)
from app.services.plugin_write_errors import PluginWriteError
from tests.services.test_plugin_marketplace_v2 import _device_install


def mysql_error(code: int) -> OperationalError:
    return OperationalError(
        "SELECT ... FOR UPDATE", {}, Exception(code, "database error")
    )


@pytest.mark.parametrize("operation", ["registration", "broadcast", "removal"])
@pytest.mark.parametrize("colliding_alias", [False, True])
def test_builtin_cloud_pending_and_removal_target_only_cloud_devices(
    test_db, test_user, operation, colliding_alias
):
    from app.services.device.plugin_removal_sync import prepare_plugin_removal

    installed, release = _device_install(test_db, test_user.id)
    installed.json = {
        **installed.json,
        "spec": {
            **installed.json["spec"],
            "enabled": False,
            "updatePolicy": "manual",
            "sourcePayload": {"builtinCloud": True},
        },
    }
    for device_type in ("cloud", "remote", "app", "local"):
        test_db.add(
            Kind(
                user_id=test_user.id,
                kind="Device",
                namespace="default",
                name=device_type,
                is_active=True,
                json={
                    "spec": {
                        "deviceType": device_type,
                        **(
                            {"deviceId": "cloud"}
                            if colliding_alias and device_type == "app"
                            else {}
                        ),
                    }
                },
            )
        )
    test_db.commit()
    service = PluginDeviceInstallationService()

    if operation == "registration":
        for device_type in ("cloud", "remote", "app", "local"):
            service.ensure_pending_for_device(
                test_db, user_id=test_user.id, device_id=device_type
            )
    elif operation == "broadcast":
        service._ensure_pending_for_devices(
            test_db,
            user_id=test_user.id,
            installed_kind_id=installed.id,
            desired_release_id=release.id,
            device_ids=["cloud", "remote", "app", "local"],
            reset_failures=False,
        )
    else:
        installed.is_active = False
        test_db.commit()
        prepare_plugin_removal(test_db, test_user.id, installed.id)
        test_db.flush()

    rows = test_db.query(PluginDeviceInstallation).all()
    assert {row.device_id for row in rows} == {"cloud", "remote"}
    assert {row.state for row in rows} == {
        "uninstalling" if operation == "removal" else "pending"
    }
    assert installed.json["spec"]["enabled"] is False
    assert installed.json["spec"]["updatePolicy"] == "manual"


@pytest.mark.asyncio
@pytest.mark.parametrize("source_alias", [None, "runtime-current", "electron-current"])
async def test_empty_other_device_targets_never_start_a_write(
    test_db, test_user, monkeypatch, source_alias
):
    current = Kind(
        user_id=test_user.id,
        kind="Device",
        namespace="default",
        name="runtime-current",
        is_active=True,
        json={"spec": {"deviceType": "app", "appDeviceId": "electron-current"}},
    )
    test_db.add(current)
    test_db.commit()
    devices = (
        [] if source_alias is None else [{"device_id": f"app-record-{current.id}"}]
    )
    monkeypatch.setattr(
        module.device_service, "get_all_devices", AsyncMock(return_value=devices)
    )
    write = AsyncMock(
        side_effect=AssertionError("Empty target set acquired a write lease")
    )
    monkeypatch.setattr(module, "run_plugin_operation", write)

    await PluginDeviceInstallationService().ensure_pending_for_all_devices(
        test_db,
        user_id=test_user.id,
        installed_kind_id=17,
        desired_release_id=9,
        exclude_device_id=source_alias,
    )

    write.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("new_intent", ["uninstalled", "upgraded"])
async def test_pending_retry_reloads_a_newer_account_intent(
    test_db, test_user, monkeypatch, plugin_write_sessions, new_intent
):
    installed, release = _device_install(test_db, test_user.id)
    user_id, installed_id, release_id = test_user.id, installed.id, release.id
    monkeypatch.setattr(
        module.device_service,
        "get_all_devices",
        AsyncMock(return_value=[{"device_id": "other"}]),
    )
    service = PluginDeviceInstallationService()
    prepare = service._ensure_pending_for_devices
    attempts = []

    def concurrent_intent(db, **kwargs):
        attempts.append(db)
        if len(attempts) == 1:
            with plugin_write_operations.get_db_session() as writer:
                module.acquire_plugin_write_lock(
                    writer, user_id, installed_id=installed_id
                )
                current = writer.get(Kind, installed_id)
                if new_intent == "uninstalled":
                    current.is_active = False
                else:
                    current.json = {
                        **current.json,
                        "spec": {**current.json["spec"], "releaseId": release_id + 1},
                    }
                writer.commit()
            raise PluginWriteError(
                "plugin_write_busy"
                if new_intent == "uninstalled"
                else "plugin_write_conflict"
            )
        return prepare(db, **kwargs)

    monkeypatch.setattr(service, "_ensure_pending_for_devices", concurrent_intent)
    await service.ensure_pending_for_all_devices(
        test_db,
        user_id=user_id,
        installed_kind_id=installed_id,
        desired_release_id=release_id,
    )

    assert len(attempts) == 2
    assert attempts[0] is not attempts[1]
    assert test_db.query(PluginDeviceInstallation).count() == 0
    current = test_db.get(Kind, installed_id)
    assert current.is_active == (new_intent != "uninstalled")
    if new_intent == "upgraded":
        assert current.json["spec"]["releaseId"] == release_id + 1


def test_record_sync_response_retries_entire_mysql_deadlock_transaction(monkeypatch):
    service = PluginDeviceInstallationService()
    db = Mock()
    response = DeviceCapabilitySyncResponse(results=[])
    reconcile = Mock(side_effect=[mysql_error(1213), None])
    monkeypatch.setattr(module, "reconcile_plugin_device_rows", reconcile)
    monkeypatch.setattr(module.time, "sleep", Mock())

    service.record_sync_response(db, user_id=7, response=response)

    assert reconcile.call_count == 2
    db.rollback.assert_called_once_with()
    db.commit.assert_called_once_with()


def test_record_sync_response_does_not_retry_other_database_errors(monkeypatch):
    service = PluginDeviceInstallationService()
    db = Mock()
    response = DeviceCapabilitySyncResponse(results=[])
    monkeypatch.setattr(
        module,
        "reconcile_plugin_device_rows",
        Mock(side_effect=mysql_error(1205)),
    )

    with pytest.raises(OperationalError):
        service.record_sync_response(db, user_id=7, response=response)

    db.rollback.assert_called_once_with()
    db.commit.assert_not_called()


@pytest.mark.parametrize(
    "code", ["plugin_write_busy", "plugin_write_unavailable", "plugin_write_lease_lost"]
)
def test_record_sync_response_does_not_retry_lease_failures(monkeypatch, code):
    service = PluginDeviceInstallationService()
    db = Mock()
    reconcile = Mock(side_effect=PluginWriteError(code))
    monkeypatch.setattr(module, "reconcile_plugin_device_rows", reconcile)

    with pytest.raises(PluginWriteError, match=code):
        service.record_sync_response(
            db, user_id=7, response=DeviceCapabilitySyncResponse(results=[])
        )

    reconcile.assert_called_once()
    db.rollback.assert_called_once_with()
    db.commit.assert_not_called()


def test_record_sync_response_bounds_metadata_conflict_retries(monkeypatch):
    service = PluginDeviceInstallationService()
    db = Mock()
    reconcile = Mock(side_effect=PluginWriteError("plugin_write_conflict"))
    monkeypatch.setattr(module, "reconcile_plugin_device_rows", reconcile)
    monkeypatch.setattr(module.time, "sleep", Mock())

    with pytest.raises(PluginWriteError, match="plugin_write_conflict"):
        service.record_sync_response(
            db, user_id=7, response=DeviceCapabilitySyncResponse(results=[])
        )

    assert reconcile.call_count == module.DEVICE_SYNC_WRITE_ATTEMPTS
    assert db.rollback.call_count == module.DEVICE_SYNC_WRITE_ATTEMPTS
    db.commit.assert_not_called()


@pytest.mark.asyncio
async def test_device_enumeration_does_not_restore_uninstalled_plugin(
    test_db, test_user, monkeypatch, plugin_write_sessions
):
    installed, release = _device_install(test_db, test_user.id)

    async def devices(db, user_id):
        installed.is_active = False
        db.commit()
        return [{"device_id": "desktop"}]

    monkeypatch.setattr(module.device_service, "get_all_devices", devices)

    await PluginDeviceInstallationService().ensure_pending_for_all_devices(
        test_db,
        user_id=test_user.id,
        installed_kind_id=installed.id,
        desired_release_id=release.id,
    )

    assert test_db.query(PluginDeviceInstallation).count() == 0


@pytest.mark.asyncio
async def test_device_enumeration_does_not_overwrite_newer_desired_release(
    test_db, test_user, monkeypatch, plugin_write_sessions
):
    installed, release = _device_install(test_db, test_user.id)

    async def devices(db, user_id):
        installed.json = {"spec": {"releaseId": release.id + 1}}
        db.commit()
        return [{"device_id": "desktop"}]

    monkeypatch.setattr(module.device_service, "get_all_devices", devices)

    await PluginDeviceInstallationService().ensure_pending_for_all_devices(
        test_db,
        user_id=test_user.id,
        installed_kind_id=installed.id,
        desired_release_id=release.id,
    )

    assert test_db.query(PluginDeviceInstallation).count() == 0


def test_old_uninstall_ack_preserves_reinstalled_device_state(test_db, test_user):
    installed, release = _device_install(test_db, test_user.id)
    test_db.add(
        PluginDeviceInstallation(
            user_id=test_user.id,
            installed_kind_id=installed.id,
            device_id="desktop",
            desired_release_id=release.id,
            state="pending",
        )
    )
    test_db.commit()

    PluginDeviceInstallationService().record_uninstall_response(
        test_db,
        user_id=test_user.id,
        installed_kind_id=installed.id,
        response=DeviceCapabilitySyncResponse(
            results=[DeviceCapabilitySyncResult(device_id="desktop", success=True)]
        ),
    )

    assert test_db.query(PluginDeviceInstallation).one().state == "pending"


@pytest.mark.parametrize("success", [True, False])
@pytest.mark.parametrize("string_id", [True, False])
def test_old_install_ack_preserves_new_uninstall_queue(
    test_db, test_user, success, string_id
):
    installed, release = _device_install(test_db, test_user.id)
    installed.is_active = False
    row = PluginDeviceInstallation(
        user_id=test_user.id,
        installed_kind_id=installed.id,
        device_id="desktop",
        desired_release_id=release.id,
        actual_release_id=release.id,
        state="uninstalling",
        attempt_count=2,
        error_code="PRESERVE_REMOVAL",
        error_message="Removal is waiting for its own acknowledgement",
    )
    test_db.add(row)
    test_db.commit()
    previous = (row.state, row.attempt_count, row.error_code, row.error_message)

    PluginDeviceInstallationService().record_device_sync_result(
        test_db,
        user_id=test_user.id,
        result=DeviceCapabilitySyncResult(
            device_id="desktop",
            success=success,
            plugins=[
                {
                    "id": str(installed.id) if string_id else installed.id,
                    "status": "synced" if success else "failed",
                    "error": None if success else "Old install failed",
                }
            ],
        ),
    )

    test_db.expire_all()
    preserved = test_db.query(PluginDeviceInstallation).one()
    assert (
        preserved.state,
        preserved.attempt_count,
        preserved.error_code,
        preserved.error_message,
    ) == previous
    assert test_db.get(Kind, installed.id).is_active is False


def test_complete_removal_ack_clears_uninstall_queue(test_db, test_user):
    installed, release = _device_install(test_db, test_user.id)
    installed.is_active = False
    test_db.add(
        PluginDeviceInstallation(
            user_id=test_user.id,
            installed_kind_id=installed.id,
            device_id="desktop",
            desired_release_id=release.id,
            actual_release_id=release.id,
            state="uninstalling",
        )
    )
    test_db.commit()

    PluginDeviceInstallationService().record_device_sync_result(
        test_db,
        user_id=test_user.id,
        result=DeviceCapabilitySyncResult(
            device_id="desktop", success=True, scope="plugins", plugins=[]
        ),
    )

    assert test_db.query(PluginDeviceInstallation).count() == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("current_device_only", [True, False])
async def test_single_plugin_ack_preserves_unrelated_removal_queue(
    test_db, test_user, monkeypatch, plugin_write_sessions, current_device_only
):
    installed, release = _device_install(test_db, test_user.id)
    unrelated = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="pending-removal",
        is_active=False,
        json={"spec": {"releaseId": release.id}},
    )
    test_db.add(unrelated)
    test_db.flush()
    unrelated_id = unrelated.id
    installed_id = installed.id
    release_id = release.id
    test_db.add(
        PluginDeviceInstallation(
            user_id=test_user.id,
            installed_kind_id=unrelated_id,
            device_id="desktop",
            desired_release_id=release_id,
            actual_release_id=release_id,
            state="uninstalling",
        )
    )
    test_db.commit()
    response = DeviceCapabilitySyncResponse(
        mode="merge",
        results=[
            DeviceCapabilitySyncResult(
                device_id="desktop",
                success=True,
                plugins=[{"id": installed_id, "status": "synced"}],
            )
        ],
    )
    dispatch = AsyncMock(return_value=response)
    monkeypatch.setattr(
        plugin_device_sync.device_capability_sync_service,
        "sync_installed_plugin_to_device_result",
        dispatch,
    )

    if current_device_only:
        result = await plugin_device_sync.sync_plugin_after_change(
            test_db,
            user_id=test_user.id,
            installed=InstalledPlugin(
                metadata={"labels": {"id": str(installed_id)}},
                spec={
                    "source": {"pluginKey": installed.name},
                    "displayName": installed.name,
                    "releaseId": release_id,
                },
            ),
            device_id="desktop",
            sync_current_device_only=True,
        )
    else:
        result = await plugin_device_sync.ensure_installed_plugin_on_device(
            test_db,
            user_id=test_user.id,
            device_id="desktop",
            installed_id=installed_id,
        )

    assert result.success
    dispatch.assert_awaited_once()
    test_db.expire_all()
    rows = {
        row.installed_kind_id: row
        for row in test_db.query(PluginDeviceInstallation).all()
    }
    assert rows[unrelated_id].state == "uninstalling"
    assert rows[installed_id].state == "installed"
    assert rows[installed_id].actual_release_id == release_id


@pytest.mark.asyncio
async def test_background_plugin_sync_closes_its_session_when_dispatch_fails(
    monkeypatch, caplog
):
    db = Mock()

    @contextmanager
    def session():
        try:
            yield db
        finally:
            db.close()

    enumerate_devices = AsyncMock(side_effect=RuntimeError("device unavailable"))
    monkeypatch.setattr(plugin_device_sync, "get_db_session", session)
    monkeypatch.setattr(
        plugin_device_sync.device_service, "get_online_devices", enumerate_devices
    )
    schedule = Mock()
    monkeypatch.setattr(plugin_device_sync, "schedule_other_devices", schedule)

    await plugin_device_sync.sync_plugin_to_other_devices_after_change(7, 17, "desktop")

    enumerate_devices.assert_awaited_once_with(db, 7)
    schedule.assert_not_called()
    db.close.assert_called_once_with()
    assert (
        "Background plugin sync failed: user_id=7 installed_plugin_id=17" in caplog.text
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_stage", ["eligibility", "dispatch"])
async def test_current_device_snapshot_coordination_failure_is_deferred_once(
    monkeypatch, failure_stage
):
    error = PluginWriteError("plugin_write_lease_lost")
    operation = AsyncMock(
        side_effect=error if failure_stage == "eligibility" else None,
        return_value=True,
    )
    dispatch = AsyncMock(side_effect=error)
    monkeypatch.setattr(plugin_device_sync, "run_plugin_operation", operation)
    monkeypatch.setattr(
        plugin_device_sync.device_capability_sync_service,
        "sync_installed_plugin_to_device_result",
        dispatch,
    )

    result = await plugin_device_sync.ensure_installed_plugin_on_device(
        Mock(), user_id=7, device_id="desktop", installed_id=17
    )

    assert result.success is False
    assert result.errors == [{"code": error.code, "stage": "snapshot"}]
    operation.assert_awaited_once()
    assert dispatch.await_count == (1 if failure_stage == "dispatch" else 0)


@pytest.mark.asyncio
async def test_all_device_materialization_waits_in_its_own_worker_session(monkeypatch):
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    started = asyncio.Event()
    release = threading.Event()
    sessions = []
    request_db = Mock()

    class TrackedSession:
        def __init__(self):
            self.threads = [threading.get_ident()]
            self.closed = False
            sessions.append(self)

        def touch(self):
            self.threads.append(threading.get_ident())

        def query(self, *args):
            self.touch()
            return self

        def filter_by(self, **kwargs):
            self.touch()
            return self

        def populate_existing(self):
            self.touch()
            return self

        def first(self):
            self.touch()
            return None

        def commit(self):
            self.touch()

        def close(self):
            self.touch()
            self.closed = True

    @contextmanager
    def session():
        db = TrackedSession()
        try:
            yield db
        finally:
            db.close()

    async def devices(db, user_id):
        assert db is request_db
        assert threading.get_ident() == loop_thread
        assert sessions == []
        return [{"device_id": "desktop"}]

    def acquire(db, user_id, *, installed_id):
        assert installed_id == 11
        db.touch()
        assert db is not request_db
        assert threading.get_ident() != loop_thread
        request_db.close.assert_called_once_with()
        loop.call_soon_threadsafe(started.set)
        assert release.wait(5), "Test did not release the database operation"

    monkeypatch.setattr(module.device_service, "get_all_devices", devices)
    monkeypatch.setattr(module, "acquire_plugin_write_lock", acquire)
    monkeypatch.setattr(plugin_write_operations, "get_db_session", session)
    monkeypatch.setattr(
        plugin_write_operations, "configure_plugin_session", lambda db: db.touch()
    )

    task = asyncio.create_task(
        PluginDeviceInstallationService().ensure_pending_for_all_devices(
            request_db,
            user_id=7,
            installed_kind_id=11,
            desired_release_id=13,
        )
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=5)
        assert not task.done()
        assert not release.is_set()
    finally:
        release.set()
        await asyncio.wait_for(task, timeout=5)

    request_db.close.assert_called_once_with()
    assert len(sessions) == 1
    assert sessions[0].closed
    assert len(set(sessions[0].threads)) == 1
    assert sessions[0].threads[0] != loop_thread


def test_first_device_materialization_holds_only_its_installation_lease(
    test_db, test_user, plugin_write_backend, monkeypatch
):
    installed, _ = _device_install(test_db, test_user.id)
    other = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="independent-plugin",
        json=installed.json,
        is_active=True,
    )
    test_db.add(other)
    test_db.query(PluginDeviceInstallation).delete(synchronize_session=False)
    test_db.commit()
    installation_keys = {
        f"wegent:plugin-write:{test_user.id}:{item.name}" for item in (installed, other)
    }
    service = PluginDeviceInstallationService()
    original = service._ensure_desired_install_pending

    def materialize(*args, **kwargs):
        current = kwargs["installed"]
        assert installation_keys.intersection(plugin_write_backend.values) == {
            f"wegent:plugin-write:{test_user.id}:{current.name}"
        }
        return original(*args, **kwargs)

    monkeypatch.setattr(service, "_ensure_desired_install_pending", materialize)
    assert (
        service.ensure_pending_for_device(
            test_db, user_id=test_user.id, device_id="first-device"
        )
        == 2
    )
    assert test_db.query(PluginDeviceInstallation).count() == 2


def test_local_ack_skips_installations_activated_after_scope_acquisition(
    test_db, test_user, monkeypatch
):
    from app.schemas.installed_plugin import PluginDeviceReportItem

    installed, release = _device_install(test_db, test_user.id)
    service = PluginDeviceInstallationService()
    monkeypatch.setattr(
        service, "_desired_installs", Mock(side_effect=[[], [installed]])
    )
    acknowledge = Mock(return_value=True)
    monkeypatch.setattr(service, "_acknowledge_local_install", acknowledge)
    assert (
        service.acknowledge_local_installs(
            test_db,
            user_id=test_user.id,
            device_id="device",
            reported_plugins=[
                PluginDeviceReportItem(
                    installedPluginId=installed.id,
                    releaseId=release.id,
                    version=release.version,
                )
            ],
        )
        == []
    )
    acknowledge.assert_not_called()


def test_deferred_complete_uninstall_ack_records_other_acknowledged_plugins(
    test_db, test_user, monkeypatch
):
    from copy import deepcopy

    removed, release = _device_install(test_db, test_user.id)
    retained = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="retained",
        json=deepcopy(removed.json),
        is_active=True,
    )
    removed.is_active = False
    test_db.add(retained)
    test_db.flush()
    for installed in (removed, retained):
        test_db.add(
            PluginDeviceInstallation(
                user_id=test_user.id,
                installed_kind_id=installed.id,
                device_id="desktop",
                desired_release_id=release.id,
                actual_release_id=0,
                state="pending",
            )
        )
    test_db.commit()
    removed_id, retained_id, release_id = removed.id, retained.id, release.id
    desired = {"installed_plugin_id": retained_id, "version": release.version}
    monkeypatch.setattr(
        "app.services.device.capability_sync_service.device_capability_sync_service._load_installed_plugins",
        lambda *args, **kwargs: (
            [desired] if retained_id in kwargs.get("only_ids", [retained_id]) else []
        ),
    )
    result = DeviceCapabilitySyncResult(
        device_id="desktop",
        success=True,
        plugins=[
            {"id": removed_id, "status": "removed"},
            {"id": retained_id, "status": "synced"},
        ],
        desired_plugin_snapshot={
            "plugins": [desired],
            "removed_plugins": [{"installed_plugin_id": removed_id}],
            "plugin_sync": {"version": 2, "generation": 1, "complete": True},
        },
    )
    PluginDeviceInstallationService().record_uninstall_response(
        test_db,
        user_id=test_user.id,
        installed_kind_id=removed_id,
        response=DeviceCapabilitySyncResponse(results=[result]),
    )
    rows = test_db.query(PluginDeviceInstallation).all()
    assert len(rows) == 1
    assert rows[0].installed_kind_id == retained_id
    assert rows[0].actual_release_id == release_id
    assert rows[0].state == "installed"


def test_pending_active_plugins_do_not_wait_for_an_inactive_plugin_lease(
    test_db, test_user, monkeypatch
):
    from copy import deepcopy

    from app.services import plugin_device_identity

    installed, release = _device_install(test_db, test_user.id)
    inactive = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="inactive-busy",
        json=deepcopy(installed.json),
        is_active=False,
    )
    test_db.add(inactive)
    test_db.flush()
    test_db.add(
        PluginDeviceInstallation(
            user_id=test_user.id,
            installed_kind_id=inactive.id,
            device_id="desktop",
            state="uninstalling",
        )
    )
    test_db.commit()
    inactive_id = inactive.id
    original = module.acquire_plugin_write_locks

    def busy(db, targets):
        targets = list(targets)
        if any(id == inactive_id for _, id in targets):
            raise PluginWriteError("plugin_write_busy")
        original(db, targets)

    monkeypatch.setattr(module, "acquire_plugin_write_locks", busy)
    monkeypatch.setattr(plugin_device_identity, "acquire_plugin_write_locks", busy)
    assert (
        PluginDeviceInstallationService().ensure_pending_for_device(
            test_db, user_id=test_user.id, device_id="desktop"
        )
        == 1
    )
    active = (
        test_db.query(PluginDeviceInstallation)
        .filter_by(installed_kind_id=installed.id)
        .one()
    )
    assert active.desired_release_id == release.id
    assert (
        test_db.query(PluginDeviceInstallation)
        .filter_by(installed_kind_id=inactive_id)
        .one()
        .state
        == "uninstalling"
    )
