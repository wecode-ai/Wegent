# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for subscription notification binding workflow."""

from __future__ import annotations

import json
from fnmatch import fnmatch

import pytest
from fastapi import HTTPException
from sqlalchemy import event

from app.api.endpoints.adapter.subscription_follows import (
    update_follow_settings as update_follow_settings_endpoint,
)
from app.models.kind import Kind
from app.models.subscription_follow import (
    FollowType,
    InvitationStatus,
    SubscriptionFollow,
)
from app.models.user import User
from app.schemas.subscription import (
    DeveloperBindingSessionResponse,
    NotificationChannelBindingConfig,
    NotificationLevel,
    SubscriptionFollowConfig,
    UpdateFollowSettingsRequest,
)
from app.services.subscription.notification_service import (
    NotificationBindingConflictError,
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
    current = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=subscription_id, user_id=user_id
    )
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
        expected_channel_binding_revision=current.channel_binding_revision,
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
    binding_payload = emit_binding_mock.call_args.kwargs["payload"]
    group_info_payload = emit_group_info_mock.call_args.kwargs
    emit_group_info_mock.assert_called_once()
    assert group_info_payload["user_id"] == test_user.id
    assert group_info_payload["channel_id"] == 123
    assert group_info_payload["group_name"] == "Test Group"
    assert group_info_payload["group_conversation_id"] == "new-group-id"
    assert group_info_payload["subscription_id"] == 1002
    assert group_info_payload["session_id"] == started["session_id"]
    assert binding_payload["channel_binding_revision"] > 0
    assert binding_payload["notification_level"] == NotificationLevel.NOTIFY.value
    assert binding_payload["notification_channel_ids"] == [123]
    assert binding_payload["channel_binding_configs"] == [
        {
            "channel_id": 123,
            "bind_private": True,
            "bind_group": True,
            "group_conversation_id": "new-group-id",
            "group_name": "Test Group",
        }
    ]
    assert (
        group_info_payload["channel_binding_revision"]
        == binding_payload["channel_binding_revision"]
    )
    assert (
        group_info_payload["channel_binding_configs"]
        == binding_payload["channel_binding_configs"]
    )
    assert (
        group_info_payload["notification_level"]
        == binding_payload["notification_level"]
    )
    assert (
        group_info_payload["notification_channel_ids"]
        == binding_payload["notification_channel_ids"]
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
        notification_level=NotificationLevel.NOTIFY.value,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "new-group-id",
                "group_name": "Test Group",
            }
        ],
        channel_binding_revision=7,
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
        "notification_level": NotificationLevel.NOTIFY.value,
        "notification_channel_ids": [123],
        "channel_binding_configs": [
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "new-group-id",
                "group_name": "Test Group",
            }
        ],
        "channel_binding_revision": 7,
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


def test_private_binding_completion_preserves_bound_group(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    emit_update_mock = mocker.patch(
        "app.services.subscription.notification_service.emit_subscription_binding_update"
    )
    subscription_id = 1021
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    _persist_channel_binding(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        bind_private=False,
        bind_group=True,
        group_conversation_id="existing-group",
        group_name="Existing Group",
    )

    subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        channel_id=123,
        bind_private=True,
        bind_group=False,
    )
    subscription_notification_service.handle_dingtalk_binding_from_message(
        test_db,
        user_id=test_user.id,
        channel_id=123,
        conversation_type="private",
        conversation_id="private-conversation",
        sender_id="ding-user-private",
        sender_staff_id="staff-private",
    )

    binding = _get_persisted_binding(test_db, subscription_id=subscription_id)
    assert binding["bind_private"] is True
    assert binding["bind_group"] is True
    assert binding["group_conversation_id"] == "existing-group"
    assert binding["group_name"] == "Existing Group"
    emitted_payload = emit_update_mock.call_args.kwargs["payload"]
    assert emitted_payload["channel_binding_revision"] > 0


def test_cancel_for_other_subscription_keeps_pending_session(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1022)
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1023)

    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1022,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    pending_key = _pending_key(test_user.id)
    index_key = f"subscription:binding:pending:index:{test_user.id}"
    pending_before = fake_redis.get(pending_key)

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1023,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=started["session_id"],
    )

    assert cancelled["applied"] is False
    assert fake_redis.get(pending_key) == pending_before
    assert fake_redis.get(index_key) == pending_key


def test_existing_subscription_cannot_claim_idless_creation_without_session(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1029)
    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    pending_key = _pending_key(test_user.id)
    index_key = f"subscription:binding:pending:index:{test_user.id}"
    pending_before = fake_redis.get(pending_key)

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1029,
        user_id=test_user.id,
        channel_id=123,
    )

    assert cancelled["applied"] is False
    assert (
        json.loads(fake_redis.get(pending_key))["session_id"] == started["session_id"]
    )
    assert fake_redis.get(pending_key) == pending_before
    assert fake_redis.get(index_key) == pending_key


def test_cancel_for_newly_created_subscription_clears_idless_session(
    test_db, test_user, mocker
):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=None,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1024)

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1024,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=started["session_id"],
    )

    assert cancelled["applied"] is True
    assert fake_redis.get(_pending_key(test_user.id)) is None


def test_stale_binding_snapshot_cannot_restore_old_group(test_db, test_user):
    subscription_id = 1025
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    stale = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "old-group",
                "group_name": "Old Group",
            }
        ],
        expected_channel_binding_revision=0,
    )
    current = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "new-group",
                "group_name": "New Group",
            }
        ],
        expected_channel_binding_revision=stale.channel_binding_revision,
    )

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            channel_binding_configs=[
                {
                    "channel_id": 123,
                    "bind_private": True,
                    "bind_group": True,
                    "group_conversation_id": "old-group",
                    "group_name": "Old Group",
                }
            ],
            expected_channel_binding_revision=stale.channel_binding_revision,
        )

    assert exc_info.value.current_revision == current.channel_binding_revision
    binding = _get_persisted_binding(test_db, subscription_id=subscription_id)
    assert binding["group_conversation_id"] == "new-group"
    assert binding["group_name"] == "New Group"


def test_update_rejects_unversioned_overwrite_of_existing_bindings(test_db, test_user):
    subscription_id = 1030
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    persisted = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "bound-group",
                "group_name": "Bound Group",
            }
        ],
        expected_channel_binding_revision=0,
    )

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            channel_binding_configs=[],
        )

    assert exc_info.value.current_revision == persisted.channel_binding_revision
    assert exc_info.value.notification_level == persisted.notification_level.value
    assert exc_info.value.notification_channel_ids == [123]
    assert exc_info.value.channel_binding_configs == [
        item.model_dump() for item in persisted.channel_binding_configs
    ]
    binding = _get_persisted_binding(test_db, subscription_id=subscription_id)
    assert binding["group_conversation_id"] == "bound-group"


def test_update_rejects_missing_revision_for_fresh_subscription(test_db, test_user):
    subscription_id = 1031
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            channel_binding_configs=[
                {
                    "channel_id": 123,
                    "bind_private": True,
                    "bind_group": False,
                }
            ],
        )

    assert exc_info.value.current_revision == 0
    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": False,
            }
        ],
        expected_channel_binding_revision=0,
    )

    assert updated.channel_binding_revision == 1
    assert updated.channel_binding_configs[0].channel_id == 123


def test_stale_channel_selection_conflict_returns_complete_latest_snapshot(
    test_db, test_user
):
    subscription_id = 1032
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    page_a = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": False,
            }
        ],
        expected_channel_binding_revision=0,
    )
    page_b = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123, 456],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": False,
            },
            {
                "channel_id": 456,
                "bind_private": True,
                "bind_group": False,
            },
        ],
        expected_channel_binding_revision=page_a.channel_binding_revision,
    )

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            channel_binding_configs=[
                {
                    "channel_id": 123,
                    "bind_private": True,
                    "bind_group": False,
                }
            ],
            expected_channel_binding_revision=page_a.channel_binding_revision,
        )

    conflict = exc_info.value
    assert conflict.current_revision == page_b.channel_binding_revision
    assert conflict.notification_level == NotificationLevel.NOTIFY.value
    assert conflict.notification_channel_ids == [123, 456]
    assert {item["channel_id"] for item in conflict.channel_binding_configs} == {
        123,
        456,
    }

    retried = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=conflict.notification_channel_ids,
        channel_binding_configs=conflict.channel_binding_configs,
        expected_channel_binding_revision=conflict.current_revision,
    )
    assert retried.notification_channel_ids == [123, 456]
    assert {item.channel_id for item in retried.channel_binding_configs} == {123, 456}


def test_update_without_binding_configs_still_requires_revision(test_db, test_user):
    subscription_id = 1033
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    initial = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        expected_channel_binding_revision=0,
    )

    with pytest.raises(NotificationBindingConflictError):
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.DEFAULT,
            notification_channel_ids=[456],
        )

    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.DEFAULT,
        notification_channel_ids=[456],
        expected_channel_binding_revision=initial.channel_binding_revision,
    )
    assert updated.notification_channel_ids == [456]
    assert updated.channel_binding_revision == initial.channel_binding_revision + 1


def test_owner_follow_settings_use_shared_revision_and_return_latest_snapshot(
    test_db, test_user
):
    subscription_id = 1034
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "owner-group",
                "group_name": "Owner Group",
            }
        ],
        expected_channel_binding_revision=0,
    )
    page_a = subscription_notification_service.get_follow_settings(
        test_db, subscription_id=subscription_id, user_id=test_user.id
    )
    updated = subscription_notification_service.update_follow_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123, 456],
        expected_notification_settings_revision=page_a.notification_settings_revision,
    )
    assert updated.notification_settings_revision == (
        page_a.notification_settings_revision + 1
    )

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_follow_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.DEFAULT,
            notification_channel_ids=[123],
            expected_notification_settings_revision=(
                page_a.notification_settings_revision
            ),
        )
    conflict = exc_info.value
    assert conflict.current_revision == updated.notification_settings_revision
    assert conflict.notification_level == NotificationLevel.NOTIFY.value
    assert conflict.notification_channel_ids == [123, 456]
    assert conflict.channel_binding_configs[0]["group_conversation_id"] == (
        "owner-group"
    )

    retried = subscription_notification_service.update_follow_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.DEFAULT,
        notification_channel_ids=conflict.notification_channel_ids,
        expected_notification_settings_revision=conflict.current_revision,
    )
    assert retried.notification_settings_revision == conflict.current_revision + 1
    binding = _get_persisted_binding(test_db, subscription_id=subscription_id)
    assert binding["group_conversation_id"] == "owner-group"


def test_non_owner_follow_settings_have_independent_revisions(test_db, test_user):
    subscription_id = 1035
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    followers = []
    for name in ("follower-one", "follower-two"):
        follower = User(
            user_name=name,
            email=f"{name}@example.com",
            password_hash="synthetic-test-hash",
            is_active=True,
        )
        test_db.add(follower)
        test_db.flush()
        test_db.add(
            SubscriptionFollow(
                subscription_id=subscription_id,
                follower_user_id=follower.id,
                follow_type=FollowType.DIRECT.value,
                invitation_status=InvitationStatus.ACCEPTED.value,
                config=SubscriptionFollowConfig().model_dump_json(),
            )
        )
        followers.append(follower)
    test_db.commit()

    first = subscription_notification_service.update_follow_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=followers[0].id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        expected_notification_settings_revision=0,
    )
    second_for_first = subscription_notification_service.update_follow_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=followers[0].id,
        notification_level=NotificationLevel.DEFAULT,
        notification_channel_ids=[456],
        expected_notification_settings_revision=first.notification_settings_revision,
    )
    second_follower = subscription_notification_service.update_follow_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=followers[1].id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[789],
        expected_notification_settings_revision=0,
    )

    assert first.notification_settings_revision == 1
    assert second_for_first.notification_settings_revision == 2
    assert second_follower.notification_settings_revision == 1
    assert (
        subscription_notification_service.get_follow_settings(
            test_db, subscription_id=subscription_id, user_id=followers[0].id
        ).notification_settings_revision
        == 2
    )
    assert subscription_notification_service.get_follow_settings(
        test_db, subscription_id=subscription_id, user_id=followers[1].id
    ).notification_channel_ids == [789]


def test_follow_settings_update_requires_expected_revision(test_db, test_user):
    subscription_id = 1036
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    test_db.add(
        SubscriptionFollow(
            subscription_id=subscription_id,
            follower_user_id=test_user.id,
            follow_type=FollowType.DIRECT.value,
            invitation_status=InvitationStatus.ACCEPTED.value,
            config=SubscriptionFollowConfig().model_dump_json(),
        )
    )
    test_db.commit()

    with pytest.raises(NotificationBindingConflictError) as exc_info:
        subscription_notification_service.update_follow_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
        )
    assert exc_info.value.current_revision == 0


def test_follow_settings_409_exposes_both_revision_keys(test_db, test_user, mocker):
    conflict = NotificationBindingConflictError(
        current_notification_level=NotificationLevel.NOTIFY.value,
        current_notification_channel_ids=[123, 456],
        current_revision=7,
        channel_binding_configs=[],
    )
    mocker.patch.object(
        subscription_notification_service,
        "update_follow_settings",
        side_effect=conflict,
    )
    request = UpdateFollowSettingsRequest(
        notification_level=NotificationLevel.DEFAULT,
        notification_channel_ids=[123],
        expected_notification_settings_revision=6,
    )

    with pytest.raises(HTTPException) as exc_info:
        update_follow_settings_endpoint(
            subscription_id=1037,
            request=request,
            db=test_db,
            current_user=test_user,
        )

    assert exc_info.value.status_code == 409
    detail = exc_info.value.detail
    assert detail["notification_settings_revision"] == 7
    assert detail["channel_binding_revision"] == 7
    assert detail["notification_channel_ids"] == [123, 456]


def test_non_owner_follow_update_locks_follow_row_and_rejects_stale_revision(
    test_db, test_user
):
    subscription_id = 1038
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    follower = User(
        user_name="locked-follower",
        email="locked-follower@example.com",
        password_hash="synthetic-test-hash",
        is_active=True,
    )
    test_db.add(follower)
    test_db.flush()
    test_db.add(
        SubscriptionFollow(
            subscription_id=subscription_id,
            follower_user_id=follower.id,
            follow_type=FollowType.DIRECT.value,
            invitation_status=InvitationStatus.ACCEPTED.value,
            config=SubscriptionFollowConfig().model_dump_json(),
        )
    )
    test_db.commit()

    follow_locks: list[bool] = []
    subscription_accesses: list[tuple[bool, bool]] = []

    def capture_follow_lock(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        compiled = str(statement.compile(compile_kwargs={"literal_binds": True}))
        if (
            any(
                description.get("entity") is Kind
                for description in statement.column_descriptions
            )
            and f"kinds.id = {subscription_id}" in compiled
            and "kinds.kind = 'Subscription'" in compiled
        ):
            subscription_accesses.append(
                (
                    statement._for_update_arg is not None,
                    "kinds.json" in compiled,
                )
            )
        if any(
            description.get("entity") is SubscriptionFollow
            for description in statement.column_descriptions
        ):
            follow_locks.append(statement._for_update_arg is not None)

    event.listen(test_db, "do_orm_execute", capture_follow_lock)
    try:
        first = subscription_notification_service.update_follow_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=follower.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            expected_notification_settings_revision=0,
        )
        with pytest.raises(NotificationBindingConflictError):
            subscription_notification_service.update_follow_settings(
                test_db,
                subscription_id=subscription_id,
                user_id=follower.id,
                notification_level=NotificationLevel.DEFAULT,
                notification_channel_ids=[456],
                expected_notification_settings_revision=0,
            )
        retried = subscription_notification_service.update_follow_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=follower.id,
            notification_level=NotificationLevel.DEFAULT,
            notification_channel_ids=[456],
            expected_notification_settings_revision=(
                first.notification_settings_revision
            ),
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_follow_lock)

    assert any(follow_locks)
    assert subscription_accesses
    assert all(access == (False, False) for access in subscription_accesses)
    assert first.notification_settings_revision == 1
    assert retried.notification_settings_revision == 2


def test_owner_follow_update_uses_one_locked_subscription_query(test_db, test_user):
    subscription_id = 1039
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    initial = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        expected_channel_binding_revision=0,
    )
    subscription_queries: list[tuple[bool, bool]] = []

    def capture_subscription_query(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        if not any(
            description.get("entity") is Kind
            for description in statement.column_descriptions
        ):
            return
        compiled = str(statement.compile(compile_kwargs={"literal_binds": True}))
        if (
            f"kinds.id = {subscription_id}" in compiled
            and "kinds.kind = 'Subscription'" in compiled
        ):
            subscription_queries.append(
                (
                    statement._for_update_arg is not None,
                    "kinds.json" in compiled,
                )
            )

    event.listen(test_db, "do_orm_execute", capture_subscription_query)
    try:
        subscription_notification_service.update_follow_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.DEFAULT,
            notification_channel_ids=[456],
            expected_notification_settings_revision=(initial.channel_binding_revision),
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_subscription_query)

    assert subscription_queries == [(False, False), (True, True)]


def test_non_owner_follow_get_does_not_read_subscription_json(test_db, test_user):
    subscription_id = 1040
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    follower = User(
        user_name="narrow-get-follower",
        email="narrow-get-follower@example.com",
        password_hash="synthetic-test-hash",
        is_active=True,
    )
    test_db.add(follower)
    test_db.flush()
    test_db.add(
        SubscriptionFollow(
            subscription_id=subscription_id,
            follower_user_id=follower.id,
            follow_type=FollowType.DIRECT.value,
            invitation_status=InvitationStatus.ACCEPTED.value,
            config=SubscriptionFollowConfig().model_dump_json(),
        )
    )
    test_db.commit()
    subscription_accesses: list[tuple[bool, bool]] = []

    def capture_subscription_access(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        if not any(
            description.get("entity") is Kind
            for description in statement.column_descriptions
        ):
            return
        compiled = str(statement.compile(compile_kwargs={"literal_binds": True}))
        if (
            f"kinds.id = {subscription_id}" in compiled
            and "kinds.kind = 'Subscription'" in compiled
        ):
            subscription_accesses.append(
                (statement._for_update_arg is not None, "kinds.json" in compiled)
            )

    event.listen(test_db, "do_orm_execute", capture_subscription_access)
    try:
        settings = subscription_notification_service.get_follow_settings(
            test_db, subscription_id=subscription_id, user_id=follower.id
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_subscription_access)

    assert settings.notification_settings_revision == 0
    assert subscription_accesses == [(False, False)]


def test_owner_follow_get_uses_one_joined_settings_snapshot(test_db, test_user):
    subscription_id = 1041
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    updated = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=subscription_id,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        expected_channel_binding_revision=0,
    )
    subscription_accesses: list[tuple[bool, bool]] = []

    def capture_subscription_access(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        if not any(
            description.get("entity") is Kind
            for description in statement.column_descriptions
        ):
            return
        compiled = str(statement.compile(compile_kwargs={"literal_binds": True}))
        if (
            f"kinds.id = {subscription_id}" in compiled
            and "kinds.kind = 'Subscription'" in compiled
        ):
            subscription_accesses.append(
                (
                    "kinds.json" in compiled,
                    "subscription_follows.config" in compiled,
                )
            )

    event.listen(test_db, "do_orm_execute", capture_subscription_access)
    try:
        settings = subscription_notification_service.get_follow_settings(
            test_db, subscription_id=subscription_id, user_id=test_user.id
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_subscription_access)

    assert subscription_accesses == [(False, False), (True, True)]
    assert settings.notification_level == updated.notification_level
    assert settings.notification_channel_ids == updated.notification_channel_ids
    assert settings.notification_settings_revision == updated.channel_binding_revision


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
    latest = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=1022, user_id=test_user.id
    )
    assert cancelled["channel_binding_revision"] == latest.channel_binding_revision
    assert cancelled["channel_binding_configs"] == [
        item.model_dump() for item in latest.channel_binding_configs
    ]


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
    current_revision = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=1015, user_id=test_user.id
    ).channel_binding_revision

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
        expected_channel_binding_revision=current_revision,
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
        expected_channel_binding_revision=0,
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
        expected_channel_binding_revision=0,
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
        expected_channel_binding_revision=0,
    )
    current_revision = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=subscription.id, user_id=test_user.id
    ).channel_binding_revision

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
        expected_channel_binding_revision=current_revision,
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
        expected_channel_binding_revision=0,
    )
    current_revision = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=subscription.id, user_id=test_user.id
    ).channel_binding_revision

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
        expected_channel_binding_revision=current_revision,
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
        expected_channel_binding_revision=0,
    )
    current_revision = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=subscription.id, user_id=test_user.id
    ).channel_binding_revision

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
        expected_channel_binding_revision=current_revision,
    )

    config = updated.channel_binding_configs[0].model_dump()
    assert config["group_conversation_id"] == "conversation-456"
    assert "group_mention_user_ids" not in config


def test_binding_session_responses_include_current_revision(test_db, test_user, mocker):
    fake_redis = _FakeRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1026)
    initial = subscription_notification_service.update_developer_settings(
        test_db,
        subscription_id=1026,
        user_id=test_user.id,
        notification_level=NotificationLevel.NOTIFY,
        notification_channel_ids=[123],
        channel_binding_configs=[
            {
                "channel_id": 123,
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": "initial-group",
                "group_name": "Initial Group",
            }
        ],
        expected_channel_binding_revision=0,
    )

    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1026,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    started_response = DeveloperBindingSessionResponse.model_validate(
        started
    ).model_dump()
    assert started_response["channel_binding_revision"] == (
        initial.channel_binding_revision + 1
    )
    assert started_response["notification_level"] == NotificationLevel.NOTIFY.value
    assert started_response["notification_channel_ids"] == [123]
    assert started_response["channel_binding_configs"] == [
        {
            "channel_id": 123,
            "bind_private": True,
            "bind_group": False,
            "group_conversation_id": None,
            "group_name": None,
        }
    ]

    cancelled = subscription_notification_service.cancel_developer_binding_session(
        test_db,
        subscription_id=1026,
        user_id=test_user.id,
        channel_id=123,
        binding_session_id=started["session_id"],
    )
    cancelled_response = DeveloperBindingSessionResponse.model_validate(
        cancelled
    ).model_dump()
    assert cancelled_response["channel_binding_revision"] == (
        started_response["channel_binding_revision"] + 1
    )
    latest = subscription_notification_service.get_developer_settings(
        test_db, subscription_id=1026, user_id=test_user.id
    )
    assert (
        cancelled_response["channel_binding_revision"]
        == latest.channel_binding_revision
    )
    assert cancelled_response["notification_level"] == latest.notification_level.value
    assert cancelled_response["notification_channel_ids"] == [123]
    assert cancelled_response["channel_binding_configs"] == [
        item.model_dump() for item in latest.channel_binding_configs
    ]


def test_binding_revision_update_locks_subscription_row(test_db, test_user):
    subscription_id = 1027
    _create_subscription_kind(
        test_db, owner_user_id=test_user.id, subscription_id=subscription_id
    )
    subscription_selects: list[bool] = []

    def capture_subscription_select(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        if any(
            description.get("entity") is Kind
            for description in statement.column_descriptions
        ):
            subscription_selects.append(statement._for_update_arg is not None)

    event.listen(test_db, "do_orm_execute", capture_subscription_select)
    try:
        subscription_notification_service.update_developer_settings(
            test_db,
            subscription_id=subscription_id,
            user_id=test_user.id,
            notification_level=NotificationLevel.NOTIFY,
            notification_channel_ids=[123],
            channel_binding_configs=[
                {
                    "channel_id": 123,
                    "bind_private": True,
                    "bind_group": False,
                }
            ],
            expected_channel_binding_revision=0,
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_subscription_select)

    assert any(subscription_selects)


def test_cancel_reads_redis_before_subscription_row_lock(test_db, test_user, mocker):
    operations: list[str] = []

    class OrderedRedis(_FakeRedis):
        def get(self, key):
            operations.append("redis_get")
            return super().get(key)

    fake_redis = OrderedRedis()
    mocker.patch(
        "app.services.subscription.notification_service.redis.from_url",
        return_value=fake_redis,
    )
    _create_subscription_kind(test_db, owner_user_id=test_user.id, subscription_id=1028)
    started = subscription_notification_service.start_developer_binding_session(
        test_db,
        subscription_id=1028,
        user_id=test_user.id,
        channel_id=123,
        bind_private=False,
        bind_group=True,
    )
    operations.clear()

    def capture_subscription_lock(orm_execute_state):
        statement = orm_execute_state.statement
        if not getattr(statement, "is_select", False):
            return
        if statement._for_update_arg is None:
            return
        if any(
            description.get("entity") is Kind
            for description in statement.column_descriptions
        ):
            operations.append("subscription_lock")

    event.listen(test_db, "do_orm_execute", capture_subscription_lock)
    try:
        subscription_notification_service.cancel_developer_binding_session(
            test_db,
            subscription_id=1028,
            user_id=test_user.id,
            channel_id=123,
            binding_session_id=started["session_id"],
        )
    finally:
        event.remove(test_db, "do_orm_execute", capture_subscription_lock)

    lock_index = operations.index("subscription_lock")
    assert "redis_get" in operations[:lock_index]
    assert "redis_get" not in operations[lock_index:]
