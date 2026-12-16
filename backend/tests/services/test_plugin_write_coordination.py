"""Lease lifetime and stale-writer protection at real Session boundaries."""

import threading
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from redis.exceptions import ConnectionError
from sqlalchemy.exc import TimeoutError
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.services import plugin_write_coordination as coordination


def test_lock_is_reentrant_until_root_commit(test_db, plugin_write_backend):
    redis = plugin_write_backend
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    original = redis.values["wegent:plugin-write:17:@account-policy"][0]

    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    assert redis.values["wegent:plugin-write:17:@account-policy"][0] == original
    test_db.commit()
    assert "wegent:plugin-write:17:@account-policy" not in redis.values


@pytest.mark.parametrize("finish", ["rollback", "close"])
def test_transaction_cleanup_releases_lease(test_db, plugin_write_backend, finish):
    redis = plugin_write_backend
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    getattr(test_db, finish)()

    assert "wegent:plugin-write:17:@account-policy" not in redis.values


@pytest.mark.parametrize("finish", ["commit", "rollback"])
def test_savepoint_end_keeps_root_lease(test_db, plugin_write_backend, finish):
    redis = plugin_write_backend
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    nested = test_db.begin_nested()

    getattr(nested, finish)()

    assert "wegent:plugin-write:17:@account-policy" in redis.values
    test_db.rollback()
    assert not redis.values


def test_other_user_can_write_while_same_user_is_busy(
    test_db, plugin_write_backend, monkeypatch
):
    monkeypatch.setattr(coordination, "WAIT_SECONDS", 0)
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    with Session(
        test_db.connection(), join_transaction_mode="create_savepoint"
    ) as other:
        coordination.acquire_plugin_write_lock(other, 18, name="@account-policy")
        with pytest.raises(coordination.PluginWriteError) as caught:
            coordination.acquire_plugin_write_lock(other, 17, name="@account-policy")
        assert caught.value.code == "plugin_write_busy"
        assert caught.value.status_code == 503
    assert "wegent:plugin-write:17:@account-policy" in plugin_write_backend.values


def test_redis_failure_prevents_reading_policy(test_db, monkeypatch):
    claim = Mock()
    monkeypatch.setattr(coordination, "read_policy_revision", claim)
    monkeypatch.setattr(
        coordination, "_redis_client", Mock(side_effect=ConnectionError("private"))
    )

    with pytest.raises(coordination.PluginWriteError) as caught:
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    assert caught.value.code == "plugin_write_unavailable"
    assert "private" not in str(caught.value)
    claim.assert_not_called()


def test_public_lock_unavailability_prevents_reading_policy(test_db, monkeypatch):
    claim = Mock()
    monkeypatch.setattr(coordination, "read_policy_revision", claim)
    monkeypatch.setattr(
        coordination.distributed_lock,
        "owned_lock",
        Mock(side_effect=coordination.DistributedLockUnavailableError()),
    )

    with pytest.raises(coordination.PluginWriteError) as caught:
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    assert caught.value.code == "plugin_write_unavailable"
    claim.assert_not_called()


def test_claim_failure_releases_acquired_lease(
    test_db, plugin_write_backend, monkeypatch
):
    monkeypatch.setattr(
        coordination,
        "read_policy_revision",
        Mock(side_effect=RuntimeError("claim failed")),
    )

    with pytest.raises(RuntimeError, match="claim failed"):
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    assert not plugin_write_backend.values


def test_policy_bootstrap_timeout_is_a_safe_retryable_error(
    test_db, plugin_write_backend, monkeypatch
):
    monkeypatch.setattr(
        coordination, "read_policy_revision", Mock(side_effect=TimeoutError("private"))
    )

    with pytest.raises(coordination.PluginWriteError) as caught:
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    assert caught.value.code == "plugin_write_unavailable"
    assert caught.value.headers == {"Cache-Control": "no-store"}
    assert not plugin_write_backend.values


@pytest.mark.parametrize(
    ("failure", "expected_error"),
    [
        (RuntimeError("claim failed"), RuntimeError),
        (TimeoutError("private"), coordination.PluginWriteError),
    ],
)
def test_initialization_failure_logs_lease_cleanup(
    test_db, plugin_write_backend, monkeypatch, caplog, failure, expected_error
):
    monkeypatch.setattr(coordination, "read_policy_revision", Mock(side_effect=failure))

    with caplog.at_level("INFO", logger=coordination.__name__):
        with pytest.raises(expected_error):
            coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")

    releases = [
        record.message
        for record in caplog.records
        if record.message.startswith("Plugin write lease releasing")
    ]
    assert len(releases) == 1
    assert f"user_id=17 session_id={id(test_db)}" in releases[0]
    assert "held_ms=" in releases[0]
    assert not plugin_write_backend.values


def test_superseded_revision_rejects_commit_even_when_redis_reports_owned(
    test_db, plugin_write_backend
):
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    test_db.info["plugin_auth_policy_fences"] = {
        17: test_db.info[coordination._LEASES][(17, "@account-policy")].policy
    }
    policy = test_db.query(Kind).filter_by(user_id=17).one()
    policy.json = {"spec": {"enabled": False, "revision": 1}}
    test_db.flush()

    with pytest.raises(coordination.PluginWriteError) as caught:
        test_db.commit()

    assert caught.value.code == "plugin_write_conflict"
    test_db.rollback()
    assert not plugin_write_backend.values


def test_lost_lease_cannot_be_reacquired_by_same_transaction(
    test_db, plugin_write_backend
):
    redis = plugin_write_backend
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    redis.values.pop("wegent:plugin-write:17:@account-policy")

    with pytest.raises(coordination.PluginWriteError, match="plugin_write_lease_lost"):
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    with pytest.raises(coordination.PluginWriteError, match="plugin_write_lease_lost"):
        test_db.commit()


def test_failed_renewal_permanently_invalidates_lease(monkeypatch):
    lock = Mock()
    lock.reacquire.side_effect = ConnectionError()
    lease = coordination._Lease(lock)
    monkeypatch.setattr(coordination, "RENEW_SECONDS", 0.001)
    worker = threading.Thread(target=lease.renew)
    worker.start()

    assert lease.lost.wait(1)
    worker.join(timeout=1)
    lock.owned.return_value = True
    with pytest.raises(coordination.PluginWriteError, match="plugin_write_lease_lost"):
        lease.check()


def test_expired_transaction_stops_renewing_before_session_cleanup(monkeypatch):
    """A stalled transaction must not extend its Redis lease indefinitely."""
    lock = Mock()
    lease = coordination._Lease(lock)
    lease.started -= coordination.OPERATION_SECONDS + 1
    monkeypatch.setattr(coordination, "RENEW_SECONDS", 0.001)
    worker = threading.Thread(target=lease.renew, daemon=True)
    worker.start()

    try:
        assert lease.lost.wait(1)
        worker.join(timeout=1)
        assert not worker.is_alive()
        lock.reacquire.assert_not_called()
    finally:
        lease.stopped.set()
        worker.join(timeout=1)


def test_failed_release_does_not_report_successful_commit_as_failure(
    test_db, monkeypatch
):
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    lease = test_db.info[coordination._LEASES][(17, "@account-policy")]
    monkeypatch.setattr(lease.lock, "release", Mock(side_effect=ConnectionError()))

    test_db.commit()

    assert coordination._LEASES not in test_db.info


def test_configure_policy_retains_its_cas_version(test_db):
    coordination.configure_auth_policy(test_db, 17, False)
    coordination.configure_auth_policy(test_db, 17, True)

    test_db.commit()

    policy = test_db.query(Kind).filter_by(user_id=17).one()
    assert policy.json == {"spec": {"enabled": True, "revision": 2}}


@pytest.mark.parametrize("inner_commit", [False, True])
def test_savepoint_rollback_restores_expected_policy_revision(test_db, inner_commit):
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    outer = test_db.begin_nested()
    inner = test_db.begin_nested()
    coordination.configure_auth_policy(test_db, 17, False)
    if inner_commit:
        inner.commit()
    else:
        inner.rollback()
    outer.rollback()

    test_db.commit()

    policy = test_db.query(Kind).filter_by(user_id=17).one()
    assert policy.json == {"spec": {"enabled": True, "revision": 0}}


@pytest.mark.parametrize(
    "payload",
    [
        None,
        [],
        {},
        {"spec": None},
        {"spec": []},
        {"spec": {"revision": "1"}},
        {"spec": {"revision": True}},
        {"spec": {"revision": -1}},
        {"spec": {"revision": 2**63 - 1}},
    ],
)
def test_invalid_parent_payload_cannot_bypass_revision(test_db, payload):
    test_db.add(
        Kind(
            user_id=17,
            kind="ConnectorAuthPolicy",
            namespace="plugin-auth",
            name="account",
            json=payload,
        )
    )
    test_db.flush()

    with pytest.raises(coordination.PluginWriteError, match="plugin_write_conflict"):
        coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")


def test_existing_policy_without_revision_keeps_disabled_preference(test_db):
    test_db.add(
        Kind(
            user_id=17,
            kind="ConnectorAuthPolicy",
            namespace="plugin-auth",
            name="account",
            json={"spec": {"enabled": False}},
        )
    )
    test_db.flush()

    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    test_db.commit()

    policy = test_db.query(Kind).filter_by(user_id=17).one()
    assert policy.json == {"spec": {"enabled": False}}


def test_inactive_policy_row_is_reactivated_with_its_preference(test_db):
    test_db.add(
        Kind(
            user_id=17,
            kind="ConnectorAuthPolicy",
            namespace="plugin-auth",
            name="account",
            json={"spec": {"enabled": False, "revision": 3}},
            is_active=False,
        )
    )
    test_db.flush()

    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    test_db.commit()

    policy = test_db.query(Kind).filter_by(user_id=17).one()
    assert policy.is_active is True
    assert policy.json == {"spec": {"enabled": False, "revision": 3}}


def test_expired_operation_deadline_rejects_commit(test_db, plugin_write_backend):
    coordination.acquire_plugin_write_lock(test_db, 17, name="@account-policy")
    lease = test_db.info[coordination._LEASES][(17, "@account-policy")]
    lease.started -= coordination.OPERATION_SECONDS + 1

    with pytest.raises(coordination.PluginWriteError) as caught:
        test_db.commit()

    assert caught.value.code == "plugin_write_lease_lost"
    test_db.rollback()
    assert not plugin_write_backend.values


def test_batch_rejects_an_installation_renamed_during_acquisition(
    test_db, test_user, plugin_write_backend, monkeypatch
):
    from app.services import plugin_write_identity

    row = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="batch-parent",
        json={"spec": {}},
        is_active=True,
    )
    test_db.add(row)
    test_db.commit()
    lookup = Mock(side_effect=["batch-parent", "renamed-parent"])
    monkeypatch.setattr(plugin_write_identity, "installed_write_name", lookup)
    with pytest.raises(coordination.PluginWriteError) as caught:
        coordination.acquire_plugin_write_locks(test_db, [(test_user.id, row.id)])
    assert caught.value.code == "plugin_write_conflict"
    assert lookup.call_count == 2
    assert not plugin_write_backend.values


@pytest.mark.parametrize("writer", ["orm", "cas"])
def test_history_index_tracks_creation_and_rename_after_savepoint_rollback(
    test_db, test_user, plugin_write_backend, writer
):
    from copy import deepcopy

    from app.services.plugin_kind_revision import replace_installed_kind

    def history_state():
        test_db.expire_all()
        state = (
            test_db.query(Kind)
            .filter_by(
                user_id=test_user.id,
                kind="PluginSyncState",
                namespace="plugin-sync",
                name="account",
            )
            .one()
        )
        spec = state.json["spec"]
        return (
            spec.get("historyMembershipRevision", 0),
            spec.get("historyMembershipRevisions", {}),
        )

    def rename(row, name):
        if writer == "orm":
            row.name = name
            test_db.flush()
        else:
            replace_installed_kind(test_db, row, row.json, name=name)

    coordination.acquire_plugin_write_lock(
        test_db, test_user.id, name="history-original"
    )
    row = Kind(
        user_id=test_user.id,
        kind="InstalledPlugin",
        namespace="default",
        name="history-original",
        json={"spec": {"enabled": False, "updatePolicy": "manual"}},
        is_active=False,
    )
    test_db.add(row)
    test_db.commit()
    assert history_state() == (1, {"history-original": 1})

    coordination.acquire_plugin_write_lock(test_db, test_user.id, installed_id=row.id)
    with test_db.begin_nested() as savepoint:
        rename(row, "rolled-back-name")
        savepoint.rollback()
    payload = deepcopy(row.json)
    payload["spec"]["componentStates"] = {"mcp/search": False}
    replace_installed_kind(test_db, row, payload)
    test_db.commit()
    assert history_state() == (
        1,
        {"history-original": 1},
    ), "rollback and ordinary preference writes preserve each name's cache version"

    coordination.acquire_plugin_write_lock(test_db, test_user.id, installed_id=row.id)
    rename(row, "history-renamed")
    test_db.commit()
    assert history_state() == (2, {"history-original": 2, "history-renamed": 1})
    assert row.name == "history-renamed"
    assert row.is_active is False
    assert row.json["spec"]["enabled"] is False
    assert row.json["spec"]["updatePolicy"] == "manual"

    coordination.acquire_plugin_write_lock(test_db, test_user.id, name="unrelated")
    test_db.add(
        Kind(
            user_id=test_user.id,
            kind="InstalledPlugin",
            namespace="default",
            name="unrelated",
            json={"spec": {}},
            is_active=True,
        )
    )
    test_db.commit()
    assert history_state() == (
        3,
        {"history-original": 2, "history-renamed": 1, "unrelated": 1},
    ), "an unrelated creation does not advance the retained installation's slots"
