# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for subscription notification binding workflow."""

from __future__ import annotations

import json
from fnmatch import fnmatch

import pytest

from app.models.kind import Kind
from app.schemas.subscription import (
    NotificationChannelBindingConfig,
    NotificationLevel,
)
from app.services.subscription.notification_service import (
    subscription_notification_service,
)
from app.services.subscription.websocket import emit_subscription_group_info


class _FakeRedis:
    def __init__(self):
        self._store: dict[str, str] = {}
        self.published: list[tuple[str, str]] = []
        self.fail_next_setex = False

    def setex(self, key: str, ttl: int, value: str) -> bool:
        if self.fail_next_setex:
            self.fail_next_setex = False
            raise RuntimeError("redis unavailable")
        self._store[key] = value
        return True

    def get(self, key: str):
        return self._store.get(key)

    def delete(self, key: str) -> int:
        existed = key in self._store
        self._store.pop(key, None)
        return 1 if existed else 0

    def scan_iter(self, pattern: str):
        for key in list(self._store.keys()):
            if fnmatch(key, pattern):
                yield key

    def publish(self, channel: str, payload: str) -> int:
        self.published.append((channel, payload))
        return 1

    def eval(self, script: str, numkeys: int, *args) -> int:
        assert numkeys == 2
        key, index_key = args[:2]
        raw = self._store.get(key)
        if not raw or self._store.get(index_key) != key:
            return 0
        payload = json.loads(raw)
        session_id = args[2]
        if payload.get("session_id") != session_id:
            return 0
        if len(args) >= 6:
            ttl = args[3]
            previous_payload = args[4]
            previous_index = args[5]
            if previous_payload:
                self._store[key] = previous_payload
            else:
                self._store.pop(key, None)
            if previous_index:
                self._store[index_key] = previous_index
            else:
                self._store.pop(index_key, None)
            return 1
        if "redis.call('SETEX'" in script:
            ttl, value = args[3], args[4]
            self._store[key] = value
            self._store[index_key] = key
            return 1
        self._store.pop(key, None)
        self._store.pop(index_key, None)
        return 1

    def close(self):
        return None


def _create_subscription_kind(
    test_db, owner_user_id: int, subscription_id: int = 9001
) -> Kind:
    subscription = Kind(
        id=subscription_id,
        kind="Subscription",
        user_id=owner_user_id,
        name=f"sub-{subscription_id}",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Subscription",
            "metadata": {"name": f"sub-{subscription_id}", "namespace": "default"},
            "spec": {"displayName": "Sub", "taskType": "collection"},
            "_internal": {},
        },
        is_active=True,
    )
    test_db.add(subscription)
    test_db.commit()
    test_db.refresh(subscription)
    return subscription


def _persist_channel_binding(
    test_db,
    *,
    subscription_id: int,
    user_id: int,
    bind_private: bool,
    bind_group: bool,
    group_conversation_id: str | None,
    group_name: str | None,
    channel_id: int = 123,
) -> None:
    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=user_id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[channel_id],
        channel_binding_configs=[
            {
                "channel_id": channel_id,
                "bind_private": bind_private,
                "bind_group": bind_group,
                "group_conversation_id": group_conversation_id,
                "group_name": group_name,
            }
        ],
    )


def _get_persisted_binding(
    test_db, *, subscription_id: int, channel_id: int = 123
) -> dict:
    subscription = (
        test_db.query(Kind)
        .filter(Kind.id == subscription_id, Kind.kind == "Subscription")
        .first()
    )
    assert subscription is not None
    return subscription.json["_internal"]["notification_channel_bindings"][
        str(channel_id)
    ]


def _pending_key(user_id: int, channel_id: int = 123) -> str:
    return f"subscription:binding:pending:{user_id}:{channel_id}"


def test_cancel_binding_session_preserves_group_by_default(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1001)
    _persist_channel_binding(
        test_db,
        subscription_id=1001,
        user_id=test_user.id,
        bind_private=True,
        bind_group=True,
        group_conversation_id="old-group-id",
        group_name="Old Group",
    )

    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1001,
        user_id=test_user.id,
        channel_id=123,
        bind_private=True,
        bind_group=False,
    )
    assert started["status"] == "waiting"
    assert started["bind_private"] is True
    assert started["bind_group"] is False

    # New Redis key format without subscription_id
    pending_key = f"subscription:binding:pending:{test_user.id}:123"
    assert fake_redis.get(pending_key) is not None

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1001,
        user_id=test_user.id,
        channel_id=123,
    )
    assert cancelled["status"] == "cancelled"
    assert fake_redis.get(pending_key) is None
    binding = _get_persisted_binding(test_db, subscription_id=1001)
    assert binding["bind_group"] is True
    assert binding["group_conversation_id"] == "old-group-id"
    assert binding["group_name"] == "Old Group"


def test_start_binding_clears_old_persisted_group(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1009)
    _persist_channel_binding(
        test_db,
        subscription_id=1009,
        user_id=test_user.id,
        bind_private=False,
        bind_group=True,
        group_conversation_id="old-group-id",
        group_name="Old Group",
    )

    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1009,
        user_id=test_user.id,
        channel_id=123,
        bind_private=True,
        bind_group=True,
    )

    assert started["status"] == "waiting"
    binding = _get_persisted_binding(test_db, subscription_id=1009)
    assert binding["bind_private"] is False
    assert binding["bind_group"] is False
    assert binding["group_conversation_id"] is None
    assert binding["group_name"] is None


def test_failed_start_preserves_previous_pending_attempt(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1017)
    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1017,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    pending_key = _pending_key(test_user.id)
    pending_before = fake_redis.get(pending_key)

    with pytest.raises(ValueError, match="Subscription not found"):
        subscription_notification_service.start_developer_binding_session(
            test_db,
            subscription_id=999999,
            user_id=test_user.id,
            channel_id=123,
            bind_private=False,
            bind_group=True,
        )

    assert fake_redis.get(pending_key) == pending_before
    assert json.loads(pending_before)["session_id"] == started["session_id"]


def test_redis_failure_during_replacement_restores_previous_attempt(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1020)
    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1020,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    pending_key = _pending_key(test_user.id)
    pending_before = fake_redis.get(pending_key)
    binding_before = _get_persisted_binding(test_db, subscription_id=1020)
    fake_redis.fail_next_setex = True

    with pytest.raises(RuntimeError, match="redis unavailable"):
        subscription_notification_service.start_developer_binding_session(
            test_db,
            subscription_id=1020,
            user_id=test_user.id,
            channel_id=123,
            bind_private=False,
            bind_group=True,
        )

    assert fake_redis.get(pending_key) == pending_before
    assert json.loads(pending_before)["session_id"] == started["session_id"]
    assert _get_persisted_binding(test_db, subscription_id=1020) == binding_before


def test_group_message_persists_new_group_and_emits_subscription_id(
    test_db, test_user, mocker
):
    """A completed group binding is authoritative and identifies its subscription."""
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    emit_binding_mock = mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_binding_update"
    )
    emit_group_info_mock = mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_group_info"
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1002)
    _persist_channel_binding(
        test_db,
        subscription_id=1002,
        user_id=test_user.id,
        bind_private=True,
        bind_group=True,
        group_conversation_id="old-group-id",
        group_name="Old Group",
    )

    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1002,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )

    result = subscription_notification_service.handle_dingtalk_binding_from_message(
        test_db,
        user_id=test_user.id,
        channel_id=123,
        conversation_type="group",
        conversation_id="new-group-id",
        sender_id="ding-user-1",
        sender_staff_id="staff-1",
        group_name="Test Group",
    )

    assert result["matched"] is True
    assert result["completed"] is True
    assert result["group_bound"] is True
    assert result["private_bound"] is False

    # WebSocket events should be emitted
    emit_binding_mock.assert_called_once()
    assert (
        emit_binding_mock.call_args.kwargs["payload"]["session_id"]
        == started["session_id"]
    )
    emit_group_info_mock.assert_called_once_with(
        user_id=test_user.id,
        channel_id=123,
        group_name="Test Group",
        group_conversation_id="new-group-id",
        subscription_id=1002,
        session_id=started["session_id"],
    )
    binding = _get_persisted_binding(test_db, subscription_id=1002)
    assert binding["bind_private"] is True
    assert binding["bind_group"] is True
    assert binding["group_conversation_id"] == "new-group-id"
    assert binding["group_name"] == "Test Group"


def test_group_info_websocket_payload_includes_subscription_id(mocker):
    fake_redis = _FakeRedis()
    mocker.patch("redis.from_url", return_value=fake_redis)

    emit_subscription_group_info(
        user_id=42,
        channel_id=123,
        group_name="Test Group",
        group_conversation_id="new-group-id",
        subscription_id=1002,
        session_id="attempt-1",
    )

    assert len(fake_redis.published) == 1
    channel, raw_message = fake_redis.published[0]
    message = json.loads(raw_message)
    assert channel == "socketio"
    assert message["event"] == "subscription:group_info_received"
    assert message["data"][0] == {
        "channel_id": 123,
        "group_name": "Test Group",
        "group_conversation_id": "new-group-id",
        "subscription_id": 1002,
        "session_id": "attempt-1",
    }


def test_cancel_with_clear_group_binding_persists_disabled_group(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1010)
    _persist_channel_binding(
        test_db,
        subscription_id=1010,
        user_id=test_user.id,
        bind_private=False,
        bind_group=True,
        group_conversation_id="old-group-id",
        group_name="Old Group",
    )

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1010,
        user_id=test_user.id,
        channel_id=123,
        clear_group_binding=True,
    )

    assert cancelled["status"] == "cancelled"
    assert cancelled["applied"] is True
    binding = _get_persisted_binding(test_db, subscription_id=1010)
    assert binding["bind_private"] is False
    assert binding["bind_group"] is False
    assert binding["group_conversation_id"] is None
    assert binding["group_name"] is None


def test_cancel_clear_group_binding_surfaces_persistence_failure(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1011)
    _persist_channel_binding(
        test_db,
        subscription_id=1011,
        user_id=test_user.id,
        bind_private=True,
        bind_group=True,
        group_conversation_id="old-group-id",
        group_name="Old Group",
    )
    pending_key = f"subscription:binding:pending:{test_user.id}:123"
    index_key = f"subscription:binding:pending:index:{test_user.id}"
    fake_redis.setex(pending_key, 600, "{}")
    fake_redis.setex(index_key, 600, pending_key)
    mocker.patch.object(test_db, "commit", side_effect=RuntimeError("db unavailable"))

    with pytest.raises(RuntimeError, match="db unavailable"):
        subscription_notification_service.cancel_developer_binding_session(
            test_db,
            subscription_id=1011,
            user_id=test_user.id,
            channel_id=123,
            clear_group_binding=True,
        )

    assert fake_redis.get(pending_key) == "{}"
    assert fake_redis.get(index_key) == pending_key


def test_group_message_can_also_complete_private_binding(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_binding_update"
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1003)

    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1003,
        user_id=test_user.id,
        channel_id=123,
        bind_private=True,
        bind_group=False,
    )

    subscription_notification_service.handle_dingtalk_binding_from_message(
        test_db,
        user_id=test_user.id,
        channel_id=123,
        conversation_type="group",
        conversation_id="group-xyz",
        sender_id="ding-user-2",
        sender_staff_id="staff-2",
    )

    user_bindings = subscription_notification_service.get_user_im_bindings(
        test_db, user_id=test_user.id
    )
    channel_binding = user_bindings.get("123")
    assert channel_binding is not None
    assert channel_binding.sender_id == "ding-user-2"
    assert channel_binding.sender_staff_id == "staff-2"


def test_group_message_from_another_channel_does_not_touch_pending_session(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    emit_group_info_mock = mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_group_info"
    )
    update_private_mock = mocker.patch.object(
        subscription_notification_service, "update_user_im_binding"
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1012)
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1012,
        user_id=test_user.id,
        channel_id=123,
        bind_private=True,
        bind_group=True,
    )
    pending_key = _pending_key(test_user.id)
    pending_before = fake_redis.get(pending_key)

    result = subscription_notification_service.handle_dingtalk_binding_from_message(
        test_db,
        user_id=test_user.id,
        channel_id=456,
        conversation_type="group",
        conversation_id="wrong-channel-group",
        sender_id="ding-user",
        sender_staff_id="staff",
    )

    assert result == {"matched": False, "completed": False}
    assert fake_redis.get(pending_key) == pending_before
    assert (
        fake_redis.get(f"subscription:binding:pending:index:{test_user.id}")
        == pending_key
    )
    update_private_mock.assert_not_called()
    emit_group_info_mock.assert_not_called()


def test_replaced_binding_session_cannot_persist_or_delete_new_session(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    emit_group_info_mock = mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_group_info"
    )
    mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_binding_update"
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1013)
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1013,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )

    original_get_owner = subscription_notification_service._get_subscription_for_owner
    replaced = False

    def replace_before_handler_lock(*args, **kwargs):
        nonlocal replaced
        if not replaced:
            replaced = True
            subscription_notification_service.start_developer_binding_session(
                test_db,
                subscription_id=1013,
                user_id=test_user.id,
                channel_id=123,
                bind_private=False,
                bind_group=True,
            )
        return original_get_owner(*args, **kwargs)

    mocker.patch.object(
        subscription_notification_service,
        "_get_subscription_for_owner",
        side_effect=replace_before_handler_lock,
    )
    pending_key = _pending_key(test_user.id)
    result = subscription_notification_service.handle_dingtalk_binding_from_message(
        test_db,
        user_id=test_user.id,
        channel_id=123,
        conversation_type="group",
        conversation_id="stale-group",
        sender_id="ding-user",
        sender_staff_id="staff",
        group_name="Stale Group",
    )

    assert result["superseded"] is True
    replacement_after = json.loads(fake_redis.get(pending_key))
    binding = _get_persisted_binding(test_db, subscription_id=1013)
    assert replacement_after["session_id"] == binding["binding_session_id"]
    assert binding["bind_group"] is False
    assert binding["group_conversation_id"] is None
    emit_group_info_mock.assert_not_called()


def test_cancel_cannot_overwrite_replacement_session(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1014)
    old_session = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1014,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )

    original_get_owner = subscription_notification_service._get_subscription_for_owner
    replaced = False

    def replace_before_cancel_lock(*args, **kwargs):
        nonlocal replaced
        if not replaced:
            replaced = True
            subscription_notification_service.start_developer_binding_session(
                test_db,
                subscription_id=1014,
                user_id=test_user.id,
                channel_id=123,
                bind_private=False,
                bind_group=True,
            )
        return original_get_owner(*args, **kwargs)

    mocker.patch.object(
        subscription_notification_service,
        "_get_subscription_for_owner",
        side_effect=replace_before_cancel_lock,
    )
    pending_key = _pending_key(test_user.id)
    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1014,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=old_session["session_id"],
        clear_group_binding=True,
    )

    assert cancelled["applied"] is False
    replacement_after = json.loads(fake_redis.get(pending_key))
    binding = _get_persisted_binding(test_db, subscription_id=1014)
    assert binding["bind_group"] is False
    assert binding["binding_session_id"] == replacement_after["session_id"]


def test_plain_cancel_reports_superseded_without_clearing_replacement_group(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1018)
    _persist_channel_binding(
        test_db,
        subscription_id=1018,
        user_id=test_user.id,
        bind_private=False,
        bind_group=True,
        group_conversation_id="confirmed-group",
        group_name="Confirmed Group",
    )
    old_session = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1018,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )

    original_get_owner = subscription_notification_service._get_subscription_for_owner
    replaced = False

    def replace_before_plain_cancel_lock(*args, **kwargs):
        nonlocal replaced
        if not replaced:
            replaced = True
            subscription_notification_service.start_developer_binding_session(
                test_db,
                subscription_id=1018,
                user_id=test_user.id,
                channel_id=123,
                bind_private=False,
                bind_group=True,
            )
        return original_get_owner(*args, **kwargs)

    mocker.patch.object(
        subscription_notification_service,
        "_get_subscription_for_owner",
        side_effect=replace_before_plain_cancel_lock,
    )
    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1018,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=old_session["session_id"],
    )

    assert cancelled["applied"] is False
    replacement_after = json.loads(fake_redis.get(_pending_key(test_user.id)))
    binding = _get_persisted_binding(test_db, subscription_id=1018)
    assert binding["binding_session_id"] == replacement_after["session_id"]
    assert fake_redis.get(_pending_key(test_user.id)) is not None


def test_unbind_returns_applied_when_post_commit_redis_cleanup_fails(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1019)
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1019,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    mocker.patch.object(
        subscription_notification_service,
        "_delete_binding_session_if_current",
        side_effect=RuntimeError("redis unavailable"),
    )

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1019,
        user_id=test_user.id,
        channel_id=123,
        clear_group_binding=True,
    )

    assert cancelled["applied"] is True
    binding = _get_persisted_binding(test_db, subscription_id=1019)
    assert binding["bind_group"] is False
    assert "binding_session_id" not in binding


def test_create_flow_cancel_reports_replaced_attempt(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    old_attempt = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=old_attempt["session_id"],
    )

    assert cancelled["applied"] is False
    assert fake_redis.get(_pending_key(test_user.id)) is not None


def test_create_flow_cancel_surfaces_redis_failure(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    attempt = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    mocker.patch.object(
        subscription_notification_service,
        "_delete_binding_session_if_current",
        side_effect=RuntimeError("redis unavailable"),
    )

    with pytest.raises(RuntimeError, match="redis unavailable"):
        subscription_notification_service.cancel_developer_binding_session(
            test_db,
            subscription_id=None,
            user_id=test_user.id,
            channel_id=123,
            binding_session_id=attempt["session_id"],
        )


def test_stale_explicit_cancel_does_not_clear_confirmed_group(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1022)
    _persist_channel_binding(
        test_db,
        subscription_id=1022,
        user_id=test_user.id,
        bind_private=True,
        bind_group=True,
        group_conversation_id="confirmed-group",
        group_name="Confirmed Group",
    )

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1022,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id="already-completed-attempt",
        clear_group_binding=True,
    )

    assert cancelled["applied"] is False
    binding = _get_persisted_binding(test_db, subscription_id=1022)
    assert binding["bind_group"] is True
    assert binding["group_conversation_id"] == "confirmed-group"


def test_cancel_clears_expired_orphan_generation(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1016)
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1016,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    fake_redis.delete(_pending_key(test_user.id))
    fake_redis.delete(f"subscription:binding:pending:index:{test_user.id}")

    subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1016,
        user_id=test_user.id,
        channel_id=123,
        clear_group_binding=True,
    )

    binding_after = _get_persisted_binding(test_db, subscription_id=1016)
    assert "binding_session_id" not in binding_after
    assert binding_after["bind_group"] is False
    assert binding_after["group_conversation_id"] is None


def test_developer_settings_save_preserves_pending_session_generation(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )

    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1015)
    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1015,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    session_id = _get_persisted_binding(test_db, subscription_id=1015)[
        "binding_session_id"
    ]

    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=1015,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": False,
                "bind_group": False,
                "group_conversation_id": None,
                "group_name": None,
            }
        ],
    )

    binding = _get_persisted_binding(test_db, subscription_id=1015)
    assert binding["binding_session_id"] == session_id
    assert "binding_session_id" not in (
        subscription_notification_service.get_developer_settings(
            test_db, subscription_id=1015, user_id=test_user.id
        )
        .channel_binding_configs[0]
        .model_dump()
    )


def test_update_developer_settings_preserves_group_name(test_db, test_user):
    """Developer settings persist and reload group metadata."""
    subscription = _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=1004
    )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "conversation-123",
                "group_name": "测试机器人",
            }
        ],
    )

    assert [item.model_dump() for item in updated.channel_binding_configs] == [
        {
            "channel_id": 123,
            "bind_private": True,
            "bind_group": True,
            "group_conversation_id": "conversation-123",
            "group_name": "测试机器人",
        }
    ]

    persisted = (
        test_db.query(Kind)
        .filter(Kind.id == subscription.id, Kind.kind == "Subscription")
        .first()
    )
    assert persisted is not None
    binding = persisted.json["_internal"]["notification_channel_bindings"]["123"]
    assert binding["group_name"] == "测试机器人"

    reloaded = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=subscription.id, user_id=test_user.id
    )
    assert [item.model_dump() for item in reloaded.channel_binding_configs] == [
        {
            "channel_id": 123,
            "bind_private": True,
            "bind_group": True,
            "group_conversation_id": "conversation-123",
            "group_name": "测试机器人",
        }
    ]


def test_update_developer_settings_drops_legacy_group_mentions(test_db, test_user):
    """Legacy static mention IDs are ignored and removed from persisted config."""
    subscription = _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=1005
    )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "conversation-123",
                "group_mention_user_ids": [
                    " user-1 ",
                    "user-1",
                    " user-2，user-3 ",
                    "user-4, user-2",
                    "",
                    None,
                    42,
                ],
            }
        ],
    )

    config = updated.channel_binding_configs[0].model_dump()
    assert "group_mention_user_ids" not in config
    persisted = (
        test_db.query(Kind)
        .filter(Kind.id == subscription.id, Kind.kind == "Subscription")
        .first()
    )
    assert persisted is not None
    binding = persisted.json["_internal"]["notification_channel_bindings"]["123"]
    assert "group_mention_user_ids" not in binding


def test_update_developer_settings_disables_group_without_mentions(test_db, test_user):
    """Disabling group delivery persists only the group binding fields."""
    subscription = _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=1006
    )
    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "conversation-123",
                "group_mention_user_ids": ["user-1"],
            }
        ],
    )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": False,
                "group_conversation_id": None,
                "group_mention_user_ids": ["stale-user"],
            }
        ],
    )

    assert updated.channel_binding_configs[0].bind_group is False
    persisted = (
        test_db.query(Kind)
        .filter(Kind.id == subscription.id, Kind.kind == "Subscription")
        .first()
    )
    assert persisted is not None
    binding = persisted.json["_internal"]["notification_channel_bindings"]["123"]
    assert binding["bind_group"] is False
    assert "group_mention_user_ids" not in binding


def test_update_developer_settings_accepts_omitted_group_fields(test_db, test_user):
    """Clients can update group delivery without static mention fields."""
    subscription = _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=1007
    )
    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "conversation-123",
                "group_name": "测试机器人",
                "group_mention_user_ids": ["user-1"],
            }
        ],
    )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            NotificationChannelBindingConfig(
                channel_id=123,
                bind_private=True,
                bind_group=True,
                group_conversation_id="conversation-123",
                group_name="测试机器人",
            )
        ],
    )

    config = updated.channel_binding_configs[0].model_dump()
    assert config["group_conversation_id"] == "conversation-123"
    assert "group_mention_user_ids" not in config


def test_update_developer_settings_changes_group_without_mentions(test_db, test_user):
    """Changing the bound group persists the new conversation ID only."""
    subscription = _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=1008
    )
    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "conversation-123",
                "group_mention_user_ids": ["user-1"],
            }
        ],
    )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription.id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            NotificationChannelBindingConfig(
                channel_id=123,
                bind_private=True,
                bind_group=True,
                group_conversation_id="conversation-456",
            )
        ],
    )

    config = updated.channel_binding_configs[0].model_dump()
    assert config["group_conversation_id"] == "conversation-456"
    assert "group_mention_user_ids" not in config
