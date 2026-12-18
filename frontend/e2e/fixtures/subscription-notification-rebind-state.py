"""Drive real subscription binding paths for browser notification E2E."""

import json
import os
import sys
from copy import deepcopy
from typing import Any

from sqlalchemy.engine import make_url


def owned_subscription(db: Any, data: dict[str, Any]) -> tuple[Any, Any]:
    from app.models.kind import Kind
    from app.models.user import User

    prefix = data["prefix"]
    if not prefix.startswith("e2e-recent-"):
        raise ValueError("Unexpected notification rebind fixture prefix")
    owner = db.query(User).filter_by(user_name=prefix).one()
    subscription = (
        db.query(Kind)
        .filter_by(
            id=data["subscription_id"],
            user_id=owner.id,
            namespace="default",
            name=f"{prefix}-subscription",
            kind="Subscription",
            is_active=True,
        )
        .one()
    )
    return owner, subscription


def binding_configs(subscription: Any) -> list[dict[str, Any]]:
    internal = (subscription.json or {}).get("_internal", {})
    bindings = internal.get("notification_channel_bindings", {})
    return [
        {
            "channel_id": int(channel_id),
            "bind_private": bool(binding.get("bind_private", False)),
            "bind_group": bool(binding.get("bind_group", False)),
            "group_conversation_id": binding.get("group_conversation_id"),
            "group_name": binding.get("group_name"),
        }
        for channel_id, binding in sorted(
            bindings.items(), key=lambda item: int(item[0])
        )
    ]


def binding_snapshot(
    db: Any, subscription: Any, channel_id: int | None = None
) -> dict[str, Any]:
    from app.models.subscription_follow import SubscriptionFollow

    follow = (
        db.query(SubscriptionFollow)
        .filter_by(
            subscription_id=subscription.id,
            follower_user_id=subscription.user_id,
        )
        .one_or_none()
    )
    follow_config = json.loads(follow.config or "{}") if follow else {}
    internal = (subscription.json or {}).get("_internal", {})
    bindings = internal.get("notification_channel_bindings", {})
    result: dict[str, Any] = {
        "subscription_id": subscription.id,
        "notification_level": follow_config.get("notification_level", "notify"),
        "notification_channel_ids": follow_config.get("notification_channel_ids", []),
        "channel_binding_revision": internal.get(
            "notification_channel_binding_revision", 0
        ),
        "channel_binding_configs": binding_configs(subscription),
        "channel_bindings": [
            {
                "channel_id": int(key),
                **deepcopy(value),
            }
            for key, value in sorted(bindings.items(), key=lambda item: int(item[0]))
        ],
    }
    if channel_id is not None:
        binding = deepcopy(bindings.get(str(channel_id), {}))
        result.update(
            {
                "channel_id": channel_id,
                "bind_private": bool(binding.get("bind_private", False)),
                "bind_group": bool(binding.get("bind_group", False)),
                "group_conversation_id": binding.get("group_conversation_id"),
                "group_name": binding.get("group_name"),
                "binding_session_id": binding.get("binding_session_id"),
            }
        )
    return result


def prepare(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal
    from app.models.kind import Kind
    from app.models.subscription_follow import (
        FollowType,
        InvitationStatus,
        SubscriptionFollow,
    )

    with SessionLocal() as db:
        owner, subscription = owned_subscription(db, data)
        channel_count = int(data.get("channel_count", 1))
        if channel_count < 1 or channel_count > 2:
            raise ValueError("Expected one or two notification channels")
        channels = []
        for index in range(channel_count):
            suffix = "" if channel_count == 1 else f"-{index + 1}"
            name = f"{owner.user_name}-dingtalk{suffix}"
            channel = (
                db.query(Kind)
                .filter_by(user_id=0, kind="Messager", name=name, namespace="default")
                .one_or_none()
            )
            if channel is None:
                channel = Kind(
                    user_id=0,
                    kind="Messager",
                    name=name,
                    namespace="default",
                    is_active=True,
                    json={
                        "kind": "Messager",
                        "metadata": {"name": name, "namespace": "default"},
                        "spec": {
                            "channelType": "dingtalk",
                            "isEnabled": True,
                            "config": {},
                        },
                    },
                )
                db.add(channel)
                db.flush()
            channels.append(channel)

        preferences = json.loads(owner.preferences or "{}")
        im_channels = preferences.setdefault("im_channels", {})
        for channel in channels:
            im_channels[str(channel.id)] = {
                "channel_type": "dingtalk",
                "sender_id": str(owner.id),
                "sender_staff_id": str(owner.id),
                "last_conversation_id": f"private-{owner.id}-{channel.id}",
            }
        owner.preferences = json.dumps(preferences)

        follow = (
            db.query(SubscriptionFollow)
            .filter_by(subscription_id=subscription.id, follower_user_id=owner.id)
            .one_or_none()
        )
        if follow is None:
            follow = SubscriptionFollow(
                subscription_id=subscription.id,
                follower_user_id=owner.id,
                follow_type=FollowType.DIRECT.value,
                invited_by_user_id=0,
                invitation_status=InvitationStatus.ACCEPTED.value,
                config="",
            )
            db.add(follow)
        follow.config = json.dumps(
            {
                "notification_level": "notify",
                "notification_channel_ids": [channels[0].id],
            }
        )

        subscription_json = deepcopy(subscription.json or {})
        internal = subscription_json.setdefault("_internal", {})
        bindings = {}
        for index, channel in enumerate(channels):
            bindings[str(channel.id)] = {
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": (
                    f"old-group-{owner.user_name}"
                    if channel_count == 1
                    else f"old-group-{index + 1}-{owner.user_name}"
                ),
                "group_name": (
                    "Old E2E Group" if index == 0 else f"Old E2E Group {index + 1}"
                ),
            }
        internal["notification_channel_bindings"] = bindings
        internal["notification_channel_binding_revision"] = 10
        subscription.json = subscription_json
        db.commit()
        result = binding_snapshot(db, subscription, channels[0].id)
        result["channel_ids"] = [channel.id for channel in channels]
        return result


def prepare_draft(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal
    from app.models.kind import Kind
    from app.models.user import User

    with SessionLocal() as db:
        owner = db.query(User).filter_by(user_name=data["prefix"]).one()
        name = f"{owner.user_name}-dingtalk-draft"
        channel = (
            db.query(Kind)
            .filter_by(user_id=0, kind="Messager", name=name, namespace="default")
            .one_or_none()
        )
        if channel is None:
            channel = Kind(
                user_id=0,
                kind="Messager",
                name=name,
                namespace="default",
                is_active=True,
                json={
                    "kind": "Messager",
                    "metadata": {"name": name, "namespace": "default"},
                    "spec": {
                        "channelType": "dingtalk",
                        "isEnabled": True,
                        "config": {
                            "user_mapping_mode": "select_user",
                            "user_mapping_config": {"target_user_id": owner.id},
                        },
                    },
                },
            )
            db.add(channel)
            db.flush()
        preferences = json.loads(owner.preferences or "{}")
        preferences.setdefault("im_channels", {})[str(channel.id)] = {
            "channel_type": "dingtalk",
            "sender_id": str(owner.id),
            "sender_staff_id": str(owner.id),
            "last_conversation_id": f"private-draft-{owner.id}",
        }
        owner.preferences = json.dumps(preferences)
        db.commit()
        return {"channel_id": channel.id, "channel_ids": [channel.id]}


def confirm_draft(data: dict[str, Any]) -> dict[str, Any]:
    import asyncio

    from dingtalk_stream import AckMessage, CallbackMessage

    from app.db.session import SessionLocal
    from app.models.user import User
    from app.services.channels.dingtalk.handler import WegentChatbotHandler
    from app.services.channels.messager_config import get_channel_user_mapping_config

    with SessionLocal() as db:
        owner = db.query(User).filter_by(user_name=data["prefix"]).one()
        user_id = owner.id

    callback = CallbackMessage()
    callback.headers.extensions = {}
    callback.data = {
        "msgId": f"draft-binding-{data['session_id']}",
        "msgtype": "text",
        "text": {"content": ""},
        "senderId": "draft-stream-sender",
        "senderStaffId": str(user_id),
        "senderNick": "Draft E2E",
        "chatbotUserId": "draft-stream-bot",
        "conversationId": data["group_conversation_id"],
        "conversationType": "2",
        "conversationTitle": data["group_name"],
        "sessionWebhook": "http://127.0.0.1:9/session-webhook",
    }
    handler = WegentChatbotHandler(
        use_ai_card=False,
        get_user_mapping_config=lambda: get_channel_user_mapping_config(
            data["channel_id"]
        ),
        channel_id=data["channel_id"],
    )
    status, message = asyncio.run(handler.process(callback))
    if status != AckMessage.STATUS_OK:
        raise RuntimeError(f"DingTalk Stream binding failed: {message}")
    return {"status": status}


def start(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal
    from app.services.subscription.notification_service import (
        subscription_notification_service,
    )

    with SessionLocal() as db:
        owner, subscription = owned_subscription(db, data)
        started = subscription_notification_service.start_developer_binding_session(
            db,
            subscription_id=subscription.id,
            user_id=owner.id,
            channel_id=data["channel_id"],
            bind_private=data.get("bind_private", True),
            bind_group=data.get("bind_group", True),
        )
        return {
            "started": started,
            "snapshot": binding_snapshot(db, subscription, data["channel_id"]),
        }


def confirm(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal
    from app.services.subscription.notification_service import (
        subscription_notification_service,
    )

    with SessionLocal() as db:
        owner, subscription = owned_subscription(db, data)
        completed = (
            subscription_notification_service.handle_dingtalk_binding_from_message(
                db,
                user_id=owner.id,
                channel_id=data["channel_id"],
                conversation_type="group",
                conversation_id=data["group_conversation_id"],
                sender_id=str(owner.id),
                sender_staff_id=str(owner.id),
                group_name=data["group_name"],
            )
        )
        return {
            "completed": completed,
            "snapshot": binding_snapshot(db, subscription, data["channel_id"]),
        }


def emit_stale(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal
    from app.services.subscription.websocket import emit_subscription_group_info

    with SessionLocal() as db:
        owner, subscription = owned_subscription(db, data)
        emit_subscription_group_info(
            user_id=owner.id,
            channel_id=data["channel_id"],
            group_name="Stale E2E Group",
            group_conversation_id="stale-e2e-group",
            subscription_id=subscription.id,
            session_id=data["session_id"],
        )
        return binding_snapshot(db, subscription, data["channel_id"])


def snapshot(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal

    with SessionLocal() as db:
        _, subscription = owned_subscription(db, data)
        return binding_snapshot(db, subscription, data.get("channel_id"))


def cleanup(data: dict[str, Any]) -> dict[str, Any]:
    import redis

    from app.core.config import settings
    from app.db.session import SessionLocal
    from app.models.kind import Kind

    with SessionLocal() as db:
        from app.models.user import User

        owner = db.query(User).filter_by(user_name=data["prefix"]).one()
        user_id = owner.id
        channel_ids = data.get("channel_ids") or [data["channel_id"]]
        db.query(Kind).filter(
            Kind.id.in_(channel_ids),
            Kind.user_id == 0,
            Kind.kind == "Messager",
        ).delete(synchronize_session=False)
        db.commit()

    with redis.from_url(settings.REDIS_URL) as client:
        client.delete(
            f"subscription:binding:pending:{user_id}",
            f"subscription:binding:pending:index:{user_id}",
        )
    return {"removed_channel_ids": channel_ids}


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError(
            "Notification rebind E2E requires isolated MySQL wegent_test"
        )
    data = json.load(sys.stdin)
    operations = {
        "prepare": prepare,
        "prepare_draft": prepare_draft,
        "confirm_draft": confirm_draft,
        "start": start,
        "confirm": confirm,
        "emit_stale": emit_stale,
        "snapshot": snapshot,
        "cleanup": cleanup,
    }
    try:
        operation = operations[data["operation"]]
    except KeyError as exc:
        raise ValueError("Unsupported notification rebind fixture operation") from exc
    print("REBIND_E2E_STATE " + json.dumps(operation(data)), flush=True)


if __name__ == "__main__":
    main()
