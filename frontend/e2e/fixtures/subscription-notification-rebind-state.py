"""Drive the real subscription binding paths for browser notification E2E."""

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


def binding_snapshot(subscription: Any, channel_id: int) -> dict[str, Any]:
    internal = (subscription.json or {}).get("_internal", {})
    binding = deepcopy(
        internal.get("notification_channel_bindings", {}).get(str(channel_id), {})
    )
    return {
        "subscription_id": subscription.id,
        "channel_id": channel_id,
        "channel_binding_revision": internal.get(
            "notification_channel_binding_revision", 0
        ),
        "bind_private": bool(binding.get("bind_private", False)),
        "bind_group": bool(binding.get("bind_group", False)),
        "group_conversation_id": binding.get("group_conversation_id"),
        "group_name": binding.get("group_name"),
        "binding_session_id": binding.get("binding_session_id"),
    }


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
        name = f"{owner.user_name}-dingtalk"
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

        preferences = json.loads(owner.preferences or "{}")
        preferences.setdefault("im_channels", {})[str(channel.id)] = {
            "channel_type": "dingtalk",
            "sender_id": str(owner.id),
            "sender_staff_id": str(owner.id),
            "last_conversation_id": f"private-{owner.id}",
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
            {"notification_level": "notify", "notification_channel_ids": [channel.id]}
        )

        subscription_json = deepcopy(subscription.json or {})
        internal = subscription_json.setdefault("_internal", {})
        internal["notification_channel_bindings"] = {
            str(channel.id): {
                "bind_private": True,
                "bind_group": True,
                "group_conversation_id": f"old-group-{owner.user_name}",
                "group_name": "Old E2E Group",
            }
        }
        internal["notification_channel_binding_revision"] = 10
        subscription.json = subscription_json
        db.commit()
        return binding_snapshot(subscription, channel.id)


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
            bind_private=True,
            bind_group=True,
        )
        return {
            "started": started,
            "snapshot": binding_snapshot(subscription, data["channel_id"]),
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
            "snapshot": binding_snapshot(subscription, data["channel_id"]),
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
        db.expire_all()
        return binding_snapshot(subscription, data["channel_id"])


def snapshot(data: dict[str, Any]) -> dict[str, Any]:
    from app.db.session import SessionLocal

    with SessionLocal() as db:
        _, subscription = owned_subscription(db, data)
        return binding_snapshot(subscription, data["channel_id"])


def cleanup(data: dict[str, Any]) -> dict[str, Any]:
    import redis

    from app.core.config import settings
    from app.db.session import SessionLocal
    from app.models.kind import Kind

    with SessionLocal() as db:
        owner, _ = owned_subscription(db, data)
        user_id = owner.id
        db.query(Kind).filter(
            Kind.id == data["channel_id"],
            Kind.user_id == 0,
            Kind.kind == "Messager",
            Kind.name == f"{owner.user_name}-dingtalk",
        ).delete(synchronize_session=False)
        db.commit()

    with redis.from_url(settings.REDIS_URL) as client:
        client.delete(
            f"subscription:binding:pending:{user_id}",
            f"subscription:binding:pending:index:{user_id}",
        )
    return {"removed_channel_id": data["channel_id"]}


def main() -> None:
    url = make_url(os.environ["DATABASE_URL"])
    if url.get_backend_name() != "mysql" or url.database != "wegent_test":
        raise RuntimeError(
            "Notification rebind E2E requires isolated MySQL wegent_test"
        )
    data = json.load(sys.stdin)
    operations = {
        "prepare": prepare,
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
