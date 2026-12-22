"""Opt-in account writes do not enumerate or wait for registered Devices."""

from contextlib import contextmanager
from copy import deepcopy
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import event

from app.models.kind import Kind
from app.models.plugin_marketplace import Plugin
from app.services import plugin_device_sync
from app.services.plugin_local_sync import _lookup_operation as lookup_operation


def markers(db, user):
    row = (
        db.query(Kind)
        .filter_by(
            user_id=user,
            kind="PluginSyncState",
            namespace="plugin-sync",
            name="account",
        )
        .one_or_none()
    )
    assert (
        db.query(Kind).filter_by(user_id=user, namespace="plugin-local-sync").count()
        == 0
    )
    return (row.json.get("spec", {}).get("localIntents", {}) if row else {}).get(
        "local:one", {}
    )


from app.services.plugin_marketplace_service import plugin_marketplace_service
from tests.api.test_plugin_write_operations import (  # noqa: F401
    plugin_requests,
    plugin_retry_clock,
)

# @pytest.mark.parametrize("enabled", ["true", "false"])
# @pytest.mark.parametrize(
#     "entry", ["marketplace", "builtin", "legacy", "release", "state", "uninstall"]
# )
# def test_legacy_writes_do_not_create_local_recovery_records(
#     plugin_requests, monkeypatch, enabled, entry
# ):
#     c = plugin_requests
#     from app.services.device import plugin_removal_sync

#     @contextmanager
#     def session():
#         with c.sessions() as db:
#             yield db

#     monkeypatch.setattr(plugin_removal_sync, "get_db_session", session)
#     monkeypatch.setenv("PLUGIN_LOCAL_SYNC_ENABLED", enabled)
#     if entry in {"release", "state", "uninstall"}:
#         c.seed_update()
#     engine = c.sessions.kw["bind"]

#     def reject_new_tables(conn, cursor, statement, parameters, context, executemany):
#         assert "plugin_local_sync_operations" not in statement.lower()
#         assert "plugin_sync_outbox" not in statement.lower()

#     event.listen(engine, "before_cursor_execute", reject_new_tables)
#     try:
#         response = (
#             c.client.delete(f"/plugins/installed/{c.installed_id}")
#             if entry == "uninstall"
#             else c.write(entry)
#         )
#         assert response.status_code == (
#             204 if entry == "uninstall" else 200
#         ), response.text
#         assert "X-Plugin-Delivery-Mode" not in response.headers
#         c.run_background()
#         with c.sessions() as db:
#             assert len(markers(db, c.user_id)) == 0
#     finally:
#         event.remove(engine, "before_cursor_execute", reject_new_tables)


@pytest.fixture
def local_context(plugin_requests, monkeypatch):
    from app.services.device import plugin_removal_sync

    monkeypatch.setenv("PLUGIN_LOCAL_SYNC_ENABLED", "true")
    with plugin_requests.sessions.begin() as db:
        db.query(Kind).filter_by(kind="Device").delete()

    @contextmanager
    def session():
        with plugin_requests.sessions() as db:
            yield db

    monkeypatch.setattr(plugin_removal_sync, "get_db_session", session)
    return plugin_requests


def query(operation, order=1):
    return {
        "delivery_mode": "local_pull_v1",
        "local_instance_id": "local:one",
        "operation_id": operation,
        "local_intent_order": order,
    }


def install(context, operation="install:1"):
    return context.client.post(
        f"/plugins/marketplace/{context.plugin_id}/install", params=query(operation)
    )


# @pytest.mark.parametrize("action", ["install", "ensure_builtin", "update", "uninstall"])
# def test_local_intent_retries_internal_contention_without_repeating_the_business_write(
#     local_context, monkeypatch, action
# ):
#     from app.services import plugin_local_sync
#     from app.services.plugin_write_errors import PluginWriteError
#     from tests.api.test_plugin_write_operations import PLUGIN_KEY

#     c = local_context
#     installed_id = None
#     if action in {"update", "uninstall"}:
#         accepted = install(c)
#         assert accepted.status_code == 200
#         installed_id = accepted.json()["plugin"]["metadata"]["labels"]["id"]
#     acquire = plugin_local_sync.acquire_plugin_write_lock
#     faults = ["plugin_write_busy", "plugin_write_conflict"]

#     def contended(db, user_id, **scope):
#         name = scope.get("name", "")
#         if name and not name.startswith("@operation:") and faults:
#             raise PluginWriteError(faults.pop(0))
#         return acquire(db, user_id, **scope)

#     monkeypatch.setattr(plugin_local_sync, "acquire_plugin_write_lock", contended)
#     params = query("contended:1", 2)
#     if action == "install":
#         response = c.client.post(
#             f"/plugins/marketplace/{c.plugin_id}/install", params=params
#         )
#     elif action == "ensure_builtin":
#         response = c.client.post(
#             f"/plugins/builtin/{PLUGIN_KEY}/ensure-installed", params=params, json={}
#         )
#     elif action == "update":
#         response = c.client.put(
#             f"/plugins/installed/{installed_id}",
#             params=params,
#             json={"releaseId": c.upgraded_release_id},
#         )
#     else:
#         response = c.client.delete(f"/plugins/installed/{installed_id}", params=params)
#     assert response.status_code == (
#         204 if action == "uninstall" else 200
#     ), response.text
#     assert not faults
#     with c.sessions() as db:
#         saved = lookup_operation(db, c.user_id, "local:one", "contended:1")
#         assert saved["operationId"] == "contended:1"
#         assert saved["intentOrder"] == 2
#         assert (
#             db.query(Kind)
#             .filter_by(user_id=c.user_id, kind="InstalledPlugin", namespace="default")
#             .count()
#             == 1
#         )
#         row = db.get(Kind, saved["installedId"])
#         assert row.is_active == (action != "uninstall")
#         assert row.json["spec"]["revision"] == (2 if installed_id is not None else 1)
#     assert c.remote_calls == []


# def test_long_identifiers_reuse_existing_account_state_and_preserve_isolation(
#     local_context,
# ):
#     c = local_context
#     instance, operation = "i" * 128, "o" * 128
#     accepted = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install",
#         params={**query(operation), "local_instance_id": instance},
#     )
#     assert accepted.status_code == 200
#     with c.sessions() as db:
#         saved = lookup_operation(db, c.user_id, instance, operation)
#         assert saved["operationId"] == operation
#         assert "plugin" not in saved
#         assert lookup_operation(db, c.user_id + 1, instance, operation) is None
#         assert lookup_operation(db, c.user_id, "other-instance", operation) is None
#         assert not db.query(Kind).filter_by(namespace="plugin-local-sync").count()


# def test_install_update_remove_without_device_and_without_rpc(local_context):
#     c = local_context
#     response = install(c)
#     assert response.status_code == 200, response.text
#     assert response.headers["X-Plugin-Delivery-Mode"] == "local_pull_v1"
#     installed = int(response.json()["plugin"]["metadata"]["labels"]["id"])
#     response = c.client.put(
#         f"/plugins/installed/{installed}",
#         params=query("update:1", 2),
#         json={"releaseId": c.upgraded_release_id},
#     )
#     assert response.status_code == 200, response.text
#     assert response.json()["spec"]["releaseId"] == c.upgraded_release_id
#     response = c.client.delete(
#         f"/plugins/installed/{installed}", params=query("delete:1", 3)
#     )
#     assert response.status_code == 204 and response.content == b""
#     assert response.headers["X-Plugin-Operation-Id"] == "delete:1"
#     assert c.remote_calls == []
#     assert len(c.background_tasks) == 3
#     assert all(
#         task.func is plugin_device_sync.sync_cloud_plugins_after_local_change
#         for task in c.background_tasks
#     )
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 1
#         assert not db.get(Kind, installed).is_active


# def test_replay_is_idempotent_and_different_payload_conflicts(local_context):
#     c = local_context
#     first = install(c).json()
#     assert install(c).json() == first
#     response = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install",
#         params={**query("install:1"), "release_id": c.upgraded_release_id},
#     )
#     assert (
#         response.status_code == 409
#         and response.json()["detail"] == "IDEMPOTENCY_CONFLICT"
#     )
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 1


# def test_operation_failure_rolls_back_account_and_intent(local_context):
#     c = local_context

#     from app.services import plugin_local_sync

#     original_commit = plugin_local_sync.Session.commit

#     def fail_commit(db):
#         if any(
#             isinstance(row, Kind) and row.namespace == "plugin-sync"
#             for row in db.new | db.dirty
#         ):
#             raise RuntimeError("operation storage failed")
#         return original_commit(db)

#     from unittest.mock import patch

#     with patch.object(plugin_local_sync.Session, "commit", fail_commit):
#         with pytest.raises(RuntimeError, match="operation storage failed"):
#             install(c)
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 0
#         assert (
#             db.query(Kind)
#             .filter_by(user_id=c.user_id, kind="InstalledPlugin", is_active=True)
#             .count()
#             == 0
#         )

#     with c.sessions() as db:
#         assert (
#             db.query(Kind)
#             .filter_by(
#                 user_id=c.user_id,
#                 kind="PluginSyncState",
#                 namespace="plugin-sync",
#                 name="account",
#             )
#             .count()
#             == 0
#         )
#     assert install(c).status_code == 200


# def test_disabled_acceptance_cannot_silently_run_legacy(plugin_requests, monkeypatch):
#     monkeypatch.setenv("PLUGIN_LOCAL_SYNC_ENABLED", "false")
#     response = install(plugin_requests)
#     assert response.status_code == 409
#     assert plugin_requests.account() is None
#     assert plugin_requests.remote_calls == []


# def test_expected_release_rejects_drift_before_storage(local_context, monkeypatch):
#     c = local_context
#     installed = int(install(c).json()["plugin"]["metadata"]["labels"]["id"])
#     storage = Mock(side_effect=AssertionError("must not download an unrelated release"))
#     monkeypatch.setattr(
#         "app.services.plugin_marketplace_service.plugin_package_storage.get", storage
#     )
#     with c.sessions() as db, pytest.raises(HTTPException) as exc:
#         plugin_marketplace_service.release_package_for_install(
#             db,
#             user_id=c.user_id,
#             installed_id=installed,
#             expected_release_id=c.upgraded_release_id,
#         )
#     assert exc.value.status_code == 409 and exc.value.detail == "RELEASE_CHANGED"
#     storage.assert_not_called()


# def test_builtin_install_uses_the_same_atomic_local_path(local_context):
#     c = local_context
#     response = c.client.post(
#         "/plugins/builtin/write-regression-legacy/ensure-installed",
#         params=query("builtin:1"),
#         json={},
#     )
#     assert response.status_code == 200, response.text
#     assert response.headers["X-Plugin-Delivery-Mode"] == "local_pull_v1"
#     assert c.remote_calls == []
#     assert c.background_tasks
#     with c.sessions() as db:
#         assert next(iter(markers(db, c.user_id).values()))["action"] == "ensure_builtin"


def seed_cloud_device(context, device_id="write-regression-device"):
    with context.sessions.begin() as db:
        db.add(
            Kind(
                user_id=context.user_id,
                kind="Device",
                namespace="default",
                name=device_id,
                json={"spec": {"deviceId": device_id, "runtimeInstanceId": device_id}},
            )
        )


# def test_unregistered_origin_reuses_existing_socket_dispatch(local_context):
#     c = local_context
#     seed_cloud_device(c)
#     response = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install",
#         params={**query("unregistered-origin"), "source_device_id": "not-registered"},
#     )
#     assert response.status_code == 200
#     assert c.remote_calls == []
#     c.run_background()
#     assert c.remote_calls == ["background-plugin"]
#     installed = int(response.json()["plugin"]["metadata"]["labels"]["id"])
#     assert c.targeted_calls == [installed]


# def test_background_replay_reads_latest_removal_instead_of_old_install(
#     local_context, monkeypatch
# ):
#     from unittest.mock import AsyncMock

#     from app.services.device.runtime_route import runtime_route_resolver

#     c = local_context
#     monkeypatch.setattr(
#         runtime_route_resolver,
#         "resolve",
#         AsyncMock(return_value=Mock(online_info={})),
#     )
#     seed_cloud_device(c)
#     initial = install(c)
#     installed = int(initial.json()["plugin"]["metadata"]["labels"]["id"])
#     removed = c.client.delete(
#         f"/plugins/installed/{installed}", params=query("remove", 2)
#     )
#     assert removed.status_code == 204
#     c.run_background()
#     assert c.account() is None
#     assert set(c.remote_calls) == {"recovery"}


# def test_cloud_failure_does_not_rollback_local_acceptance(local_context, monkeypatch):
#     from unittest.mock import AsyncMock

#     c = local_context
#     seed_cloud_device(c)
#     failure = AsyncMock(side_effect=RuntimeError("remote unavailable"))
#     monkeypatch.setattr(
#         plugin_device_sync.plugin_device_installation_service,
#         "ensure_pending_for_all_devices",
#         failure,
#     )
#     accepted = install(c)
#     assert accepted.status_code == 200
#     c.run_background()
#     failure.assert_awaited_once()
#     assert install(c).json() == accepted.json()
#     with c.sessions() as db:
#         saved = next(iter(markers(db, c.user_id).values()))
#         assert saved["operationId"] == "install:1"


# @pytest.mark.asyncio
# async def test_cloud_sync_wait_does_not_block_a_new_local_intent(
#     local_context, monkeypatch
# ):
#     import asyncio

#     c = local_context
#     seed_cloud_device(c)
#     accepted = install(c)
#     installed = int(accepted.json()["plugin"]["metadata"]["labels"]["id"])
#     started = asyncio.Event()
#     release = asyncio.Event()

#     async def wait_for_cloud(*args, **kwargs):
#         started.set()
#         await release.wait()

#     monkeypatch.setattr(
#         plugin_device_sync.plugin_device_installation_service,
#         "ensure_pending_for_all_devices",
#         wait_for_cloud,
#     )
#     background = asyncio.create_task(c.background_tasks.pop(0)())
#     try:
#         await asyncio.wait_for(started.wait(), timeout=2)
#         updated = c.client.put(
#             f"/plugins/installed/{installed}",
#             params=query("next-local-intent", 2),
#             json={"enabled": False},
#         )
#         assert updated.status_code == 200
#         assert not background.done()
#         assert c.account().json["spec"]["enabled"] is False
#     finally:
#         release.set()
#         await background


# def test_rollback_allows_only_already_accepted_replay(local_context, monkeypatch):
#     c = local_context
#     accepted = install(c)
#     assert accepted.status_code == 200
#     monkeypatch.setenv("PLUGIN_LOCAL_SYNC_ENABLED", "false")
#     assert install(c).json() == accepted.json()
#     assert install(c, "new-operation").status_code == 409
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 1


# def test_first_arrival_old_remove_cannot_reverse_a_newer_update(local_context):
#     c = local_context
#     c.seed_update()
#     url = f"/plugins/installed/{c.installed_id}"
#     updated = c.client.put(
#         url, params=query("new:update", 2), json={"releaseId": c.upgraded_release_id}
#     )
#     assert updated.status_code == 200, updated.text
#     with c.sessions.begin() as db:
#         # The ordering watermark must survive operation retention/archival.
#         state = (
#             db.query(Kind)
#             .filter_by(
#                 user_id=c.user_id,
#                 kind="PluginSyncState",
#                 namespace="plugin-sync",
#                 name="account",
#             )
#             .one()
#         )
#         from copy import deepcopy

#         document = deepcopy(state.json)
#         document["spec"].pop("localIntents")
#         state.json = document
#     late = c.client.delete(url, params=query("old:remove", 1))
#     assert late.status_code == 409 and late.json()["detail"] == "INTENT_SUPERSEDED"
#     assert c.account().json["spec"]["releaseId"] == c.upgraded_release_id
#     assert c.remote_calls == []


# def test_late_install_cannot_reverse_a_newer_uninstall(local_context):
#     c = local_context
#     installed = int(install(c).json()["plugin"]["metadata"]["labels"]["id"])
#     deleted = c.client.delete(
#         f"/plugins/installed/{installed}", params=query("new:remove", 3)
#     )
#     assert deleted.status_code == 204
#     late = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install", params=query("old:install", 2)
#     )
#     assert late.status_code == 409 and late.json()["detail"] == "INTENT_SUPERSEDED"
#     assert c.account() is None
#     with c.sessions() as db:
#         assert not db.get(Kind, installed).is_active


# def test_ordering_is_scoped_to_the_owned_plugin_and_local_instance(local_context):
#     c = local_context
#     installed = int(install(c).json()["plugin"]["metadata"]["labels"]["id"])
#     newer = c.client.put(
#         f"/plugins/installed/{installed}",
#         params=query("new:policy", 10),
#         json={"enabled": False},
#     )
#     assert newer.status_code == 200
#     other = c.client.put(
#         f"/plugins/installed/{installed}",
#         params={**query("other:policy", 1), "local_instance_id": "other-instance"},
#         json={"enabled": True},
#     )
#     assert other.status_code == 200
#     builtin = c.client.post(
#         "/plugins/builtin/write-regression-legacy/ensure-installed",
#         params=query("other:plugin", 1),
#         json={},
#     )
#     assert builtin.status_code == 200, builtin.text


# @pytest.mark.parametrize("order", [None, 0, -1, 2**63])
# def test_local_writes_require_a_valid_persisted_order(local_context, order):
#     c = local_context
#     params = query("invalid:order")
#     if order is None:
#         params.pop("local_intent_order")
#     else:
#         params["local_intent_order"] = order
#     result = c.client.post(f"/plugins/marketplace/{c.plugin_id}/install", params=params)
#     assert result.status_code == 422
#     assert c.account() is None


# def test_accepted_old_replay_does_not_rewrite_new_intent_or_reuse_its_order(
#     local_context,
# ):
#     c = local_context
#     initial = install(c)
#     installed = int(initial.json()["plugin"]["metadata"]["labels"]["id"])
#     update = c.client.put(
#         f"/plugins/installed/{installed}",
#         params=query("new:update", 2),
#         json={"releaseId": c.upgraded_release_id},
#     )
#     assert update.status_code == 200
#     replay = install(c)
#     assert replay.status_code == 409
#     assert replay.headers["X-Plugin-Operation-State"] == "superseded"
#     assert replay.headers["X-Plugin-Intent-Order"] == "1"
#     assert c.account().json["spec"]["releaseId"] == c.upgraded_release_id
#     conflict = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install", params=query("new:update", 3)
#     )
#     assert conflict.status_code == 409
#     assert conflict.json()["detail"] == "IDEMPOTENCY_CONFLICT"


# def test_missing_catalog_is_explicitly_rejected_without_accepting_work(local_context):
#     c = local_context
#     response = c.client.post(
#         "/plugins/marketplace/999999/install", params=query("deleted:catalog", 1)
#     )
#     assert response.status_code == 404
#     assert response.headers["X-Plugin-Operation-State"] == "rejected"
#     assert response.headers["X-Plugin-Operation-Id"] == "deleted:catalog"
#     assert response.headers["X-Plugin-Intent-Order"] == "1"
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 0


# @pytest.mark.parametrize("later_order_on_other_plugin", [False, True])
# def test_stale_release_confirmation_is_a_terminal_local_rejection(
#     local_context, later_order_on_other_plugin
# ):
#     c = local_context
#     initial = install(c)
#     installed_id = int(initial.json()["plugin"]["metadata"]["labels"]["id"])
#     with c.sessions.begin() as db:
#         db.get(Plugin, c.plugin_id).latest_release_id = c.upgraded_release_id
#     path = f"/plugins/installed/{installed_id}"
#     upgraded = c.client.put(path, json={"releaseId": c.upgraded_release_id})
#     assert upgraded.status_code == 200

#     if later_order_on_other_plugin:
#         with c.sessions.begin() as db:
#             original = db.get(Kind, installed_id)
#             document = deepcopy(original.json)
#             document["metadata"]["name"] = "other-plugin"
#             document["spec"]["pluginId"] = None
#             document["spec"]["source"]["pluginKey"] = "other-plugin"
#             other = Kind(
#                 user_id=c.user_id,
#                 kind=original.kind,
#                 namespace=original.namespace,
#                 name="other-plugin",
#                 json=document,
#                 is_active=True,
#             )
#             db.add(other)
#             db.flush()
#             other_id = other.id
#         later = c.client.put(
#             f"/plugins/installed/{other_id}",
#             params=query("other:update", 3),
#             json={"enabled": False},
#         )
#         assert later.status_code == 200, later.text
#         assert later.json()["spec"]["enabled"] is False

#     response = c.client.put(
#         path,
#         params=query("stale:update", 2),
#         json={
#             "releaseId": c.release_id,
#             "expectedCurrentReleaseId": c.upgraded_release_id,
#         },
#     )

#     assert response.status_code == 409
#     assert response.json()["detail"] == "PLUGIN_UPDATE_RELEASE_CHANGED"
#     assert response.headers["X-Plugin-Operation-State"] == "rejected"
#     assert response.headers["X-Plugin-Operation-Id"] == "stale:update"
#     assert response.headers["X-Plugin-Intent-Order"] == "2"
#     with c.sessions() as db:
#         assert (
#             db.get(Kind, installed_id).json["spec"]["releaseId"]
#             == c.upgraded_release_id
#         )
#         assert lookup_operation(db, c.user_id, "local:one", "stale:update") is None


# @pytest.mark.parametrize(
#     "status,detail",
#     [
#         (401, "Expired"),
#         (408, "Timeout"),
#         (409, "LOCAL_SYNC_DISABLED"),
#         (429, "Throttled"),
#         (500, "INTENT_SUPERSEDED"),
#         (503, "Unavailable"),
#     ],
# )
# def test_retryable_or_uncertain_failures_are_not_acknowledged_as_rejections(
#     local_context, monkeypatch, status, detail
# ):
#     c = local_context

#     def fail(*args, **kwargs):
#         raise HTTPException(status, detail)

#     monkeypatch.setattr(plugin_marketplace_service, "install", fail)
#     response = install(c)
#     assert response.status_code == status
#     assert "X-Plugin-Operation-State" not in response.headers


# def test_previously_accepted_request_cannot_be_marked_unaccepted(
#     local_context, monkeypatch
# ):
#     from app.services import plugin_local_sync

#     c = local_context
#     assert install(c).status_code == 200
#     acquired = False
#     original_lock = plugin_local_sync.acquire_plugin_write_lock
#     original_lookup = plugin_local_sync._lookup_operation

#     def acquire(db, user_id, **scope):
#         nonlocal acquired
#         original_lock(db, user_id, **scope)
#         acquired = True

#     def lookup(*args):
#         assert acquired, "Nonacceptance must be checked after serializing with writes"
#         return original_lookup(*args)

#     def fail(*args, **kwargs):
#         raise HTTPException(403, "Temporarily inaccessible catalog")

#     monkeypatch.setattr(
#         plugin_marketplace_service, "reconcile_stale_installed_catalog_refs", fail
#     )
#     monkeypatch.setattr(plugin_local_sync, "acquire_plugin_write_lock", acquire)
#     monkeypatch.setattr(plugin_local_sync, "_lookup_operation", lookup)
#     response = install(c)
#     assert response.status_code == 403
#     assert "X-Plugin-Operation-State" not in response.headers
#     with c.sessions() as db:
#         assert len(markers(db, c.user_id)) == 1


# def test_rejection_without_write_coordination_is_still_uncertain(
#     local_context, monkeypatch, plugin_retry_clock
# ):
#     from app.services import plugin_local_sync
#     from app.services.plugin_write_errors import PluginWriteError

#     def fail_repair(*args, **kwargs):
#         raise HTTPException(404, "Marketplace plugin not found")

#     def fail_coordination(*args, **kwargs):
#         raise PluginWriteError("plugin_write_busy")

#     monkeypatch.setattr(
#         plugin_marketplace_service,
#         "reconcile_stale_installed_catalog_refs",
#         fail_repair,
#     )
#     monkeypatch.setattr(
#         plugin_local_sync, "acquire_plugin_write_lock", fail_coordination
#     )
#     response = install(local_context)
#     assert response.status_code == 503
#     assert response.json()["detail"] == "plugin_write_busy"
#     assert "X-Plugin-Operation-State" not in response.headers
#     assert plugin_retry_clock.now == 20


# def test_latest_marker_is_bounded_and_legacy_change_fences_lost_response(local_context):
#     c = local_context
#     accepted = install(c)
#     installed = int(accepted.json()["plugin"]["metadata"]["labels"]["id"])
#     for order in range(2, 12):
#         result = c.client.put(
#             f"/plugins/installed/{installed}",
#             params=query(f"update:{order}", order),
#             json={"enabled": bool(order % 2)},
#         )
#         assert result.status_code == 200
#     with c.sessions() as db:
#         slots = markers(db, c.user_id)
#         assert len(slots) == 1
#         assert slots[str(installed)]["operationId"] == "update:11"
#         assert "plugin" not in slots[str(installed)]
#     legacy = c.client.put(f"/plugins/installed/{installed}", json={"enabled": False})
#     assert legacy.status_code == 200
#     replay = c.client.put(
#         f"/plugins/installed/{installed}",
#         params=query("update:11", 11),
#         json={"enabled": True},
#     )
#     assert replay.status_code == 409
#     assert replay.headers["X-Plugin-Operation-State"] == "superseded"
#     assert c.account().json["spec"]["enabled"] is False
#     # Even after compaction, an old install must not undo an uninstall.
#     assert (
#         c.client.delete(
#             f"/plugins/installed/{installed}", params=query("remove:12", 12)
#         ).status_code
#         == 204
#     )
#     stale = install(c)
#     assert stale.status_code == 409
#     assert stale.headers["X-Plugin-Operation-State"] == "superseded"
#     assert c.account() is None


# def test_disabled_rollout_still_confirms_compacted_request_supersession(
#     local_context, monkeypatch
# ):
#     c = local_context
#     installed = int(install(c).json()["plugin"]["metadata"]["labels"]["id"])
#     assert (
#         c.client.delete(
#             f"/plugins/installed/{installed}", params=query("new:remove", 3)
#         ).status_code
#         == 204
#     )
#     monkeypatch.setenv("PLUGIN_LOCAL_SYNC_ENABLED", "false")
#     late = install(c)
#     assert late.status_code == 409
#     assert late.headers["X-Plugin-Operation-State"] == "superseded"
#     assert c.account() is None


# @pytest.mark.parametrize("catalog_linked", [True, False])
# def test_compacted_acceptance_cannot_be_reported_as_unaccepted(
#     local_context, monkeypatch, catalog_linked
# ):
#     c = local_context
#     initial = install(c)
#     installed = int(initial.json()["plugin"]["metadata"]["labels"]["id"])
#     assert (
#         c.client.put(
#             f"/plugins/installed/{installed}",
#             params=query("new:update", 2),
#             json={"enabled": False},
#         ).status_code
#         == 200
#     )

#     if not catalog_linked:
#         # Catalog repair can detach an orphan's original plugin ID. Without
#         # that linkage, a missing marker cannot prove supersession or rejection.
#         with c.sessions.begin() as db:
#             row = db.get(Kind, installed)
#             row.json = plugin_marketplace_service._detached_catalog_payload(row)

#     def fail(*args, **kwargs):
#         raise HTTPException(403, "Catalog temporarily inaccessible")

#     monkeypatch.setattr(
#         plugin_marketplace_service, "reconcile_stale_installed_catalog_refs", fail
#     )
#     replay = install(c)
#     if catalog_linked:
#         assert replay.status_code == 409
#         assert replay.headers["X-Plugin-Operation-State"] == "superseded"
#         assert replay.headers["X-Plugin-Operation-Id"] == "install:1"
#         assert replay.headers["X-Plugin-Intent-Order"] == "1"
#     else:
#         assert replay.status_code == 403
#         assert "X-Plugin-Operation-State" not in replay.headers
#     assert c.account().json["spec"]["enabled"] is False


# @pytest.mark.parametrize(
#     "entry", ["explicit_release", "withdrawn_catalog", "withdrawn_builtin"]
# )
# @pytest.mark.parametrize("successor", ["update", "uninstall"])
# def test_compacted_install_is_superseded_before_catalog_validation(
#     local_context, monkeypatch, entry, successor
# ):
#     from copy import deepcopy

#     from app.models.plugin_marketplace import Plugin

#     c = local_context
#     params = query("original:install", 1)
#     if entry == "explicit_release":
#         params = {**params, "release_id": c.release_id}
#     if entry == "withdrawn_builtin":
#         with c.sessions() as db:
#             slug = db.get(Plugin, c.plugin_id).slug
#         url = f"/plugins/builtin/{slug}/ensure-installed"
#         body = {"json": {}}
#     else:
#         url = f"/plugins/marketplace/{c.plugin_id}/install"
#         body = {}
#     accepted = c.client.post(url, params=params, **body)
#     assert accepted.status_code == 200, accepted.text
#     installed_id = int(accepted.json()["plugin"]["metadata"]["labels"]["id"])
#     # The response is lost to Native; a later intent compacts its acceptance slot.
#     if successor == "update":
#         newer = c.client.put(
#             f"/plugins/installed/{installed_id}",
#             params=query("newer:update", 2),
#             json={"releaseId": c.upgraded_release_id},
#         )
#         assert newer.status_code == 200, newer.text
#     else:
#         newer = c.client.delete(
#             f"/plugins/installed/{installed_id}", params=query("newer:uninstall", 2)
#         )
#         assert newer.status_code == 204
#     with c.sessions.begin() as db:
#         if entry.startswith("withdrawn"):
#             db.get(Plugin, c.plugin_id).status = "draft"
#         row = db.get(Kind, installed_id)
#         original_state = (deepcopy(row.json), row.is_active)
#         original_markers = deepcopy(markers(db, c.user_id))
#     background_count = len(c.background_tasks)
#     install_spy = Mock(wraps=plugin_marketplace_service.install)
#     repair_spy = Mock(
#         wraps=plugin_marketplace_service.reconcile_stale_installed_catalog_refs
#     )
#     monkeypatch.setattr(plugin_marketplace_service, "install", install_spy)
#     monkeypatch.setattr(
#         plugin_marketplace_service, "reconcile_stale_installed_catalog_refs", repair_spy
#     )

#     replay = c.client.post(url, params=params, **body)

#     assert replay.status_code == 409, replay.text
#     assert replay.json()["detail"] == "INTENT_SUPERSEDED"
#     assert replay.headers["X-Plugin-Delivery-Mode"] == "local_pull_v1"
#     assert replay.headers["X-Plugin-Operation-Id"] == "original:install"
#     assert replay.headers["X-Plugin-Intent-Order"] == "1"
#     assert replay.headers["X-Plugin-Operation-State"] == "superseded"
#     install_spy.assert_not_called()
#     repair_spy.assert_not_called()
#     assert len(c.background_tasks) == background_count
#     with c.sessions() as db:
#         row = db.get(Kind, installed_id)
#         assert (row.json, row.is_active) == original_state
#         assert markers(db, c.user_id) == original_markers


# @pytest.mark.parametrize("withdrawn", [False, True])
# def test_legacy_install_keeps_release_and_catalog_validation(
#     plugin_requests, withdrawn
# ):
#     from app.models.plugin_marketplace import Plugin

#     c = plugin_requests
#     c.seed_update()
#     if withdrawn:
#         with c.sessions.begin() as db:
#             db.get(Plugin, c.plugin_id).status = "draft"
#     response = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install",
#         params={"release_id": c.release_id},
#     )
#     assert response.status_code == (404 if withdrawn else 400)
#     assert "X-Plugin-Operation-State" not in response.headers
#     assert "X-Plugin-Delivery-Mode" not in response.headers
#     with c.sessions() as db:
#         assert markers(db, c.user_id) == {}


# def test_install_rechecks_supersession_after_catalog_repair_commits(
#     local_context, monkeypatch
# ):
#     c = local_context
#     c.seed_update()
#     installed = c.installed_id

#     def repair_then_accept_newer(db, *, user_id, plugin_id=None):
#         assert user_id == c.user_id
#         assert plugin_id == c.plugin_id
#         db.commit()
#         newer = c.client.put(
#             f"/plugins/installed/{installed}",
#             params=query("newer:update", 2),
#             json={"releaseId": c.upgraded_release_id},
#         )
#         assert newer.status_code == 200, newer.text
#         return 0

#     install_spy = Mock(wraps=plugin_marketplace_service.install)
#     monkeypatch.setattr(plugin_marketplace_service, "install", install_spy)
#     monkeypatch.setattr(
#         plugin_marketplace_service,
#         "reconcile_stale_installed_catalog_refs",
#         repair_then_accept_newer,
#     )
#     replay = c.client.post(
#         f"/plugins/marketplace/{c.plugin_id}/install",
#         params={**query("old:install", 1), "release_id": c.release_id},
#     )
#     assert replay.status_code == 409, replay.text
#     assert replay.headers["X-Plugin-Operation-State"] == "superseded"
#     assert replay.headers["X-Plugin-Operation-Id"] == "old:install"
#     assert replay.headers["X-Plugin-Intent-Order"] == "1"
#     install_spy.assert_not_called()
#     assert c.account().json["spec"]["releaseId"] == c.upgraded_release_id
