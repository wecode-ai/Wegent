# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Database lease shared with the Rust connector refresh path."""

from time import time
from typing import Literal
from uuid import uuid4

from sqlalchemy import func, update
from sqlalchemy.orm import Session

from app.models.kind import Kind

OWNER = "$.spec.oauthRefreshOwner"
DEADLINE = "$.spec.oauthRefreshDeadline"
REFRESH_LEASE_SECONDS = 90


def claim(
    db: Session, connection_id: int, refresh: str
) -> tuple[Literal["acquired", "pending", "expired"], str | None]:
    owner = uuid4().hex
    now = (
        func.unix_timestamp() if db.get_bind().dialect.name == "mysql" else int(time())
    )
    row = update(Kind).where(
        Kind.id == connection_id,
        Kind.is_active,
        Kind.json["spec"]["refreshTokenEncrypted"].as_string() == refresh,
    )
    acquired = db.execute(
        row.where(Kind.json["spec"]["oauthRefreshOwner"].as_string().is_(None))
        .values(
            json=func.json_set(
                Kind.json, OWNER, owner, DEADLINE, now + REFRESH_LEASE_SECONDS
            ),
            updated_at=Kind.updated_at,
        )
        .execution_options(synchronize_session=False)
    )
    if acquired.rowcount:
        db.commit()
        return "acquired", owner

    # A stale holder may have consumed the rotating token without saving its
    # replacement. Close that grant rather than sending its old token again.
    expired = db.execute(
        row.where(Kind.json["spec"]["oauthRefreshDeadline"].as_integer() <= now)
        .values(
            json=func.json_remove(
                func.json_set(
                    Kind.json,
                    "$.spec.status",
                    "expired",
                    "$.spec.refreshTokenEncrypted",
                    None,
                ),
                OWNER,
                DEADLINE,
            )
        )
        .execution_options(synchronize_session=False)
    )
    db.commit()
    return ("expired" if expired.rowcount else "pending"), None


def release(db: Session, connection_id: int, owner: str) -> None:
    db.execute(
        update(Kind)
        .where(
            Kind.id == connection_id,
            Kind.json["spec"]["oauthRefreshOwner"].as_string() == owner,
        )
        .values(
            json=func.json_remove(Kind.json, OWNER, DEADLINE),
            updated_at=Kind.updated_at,
        )
        .execution_options(synchronize_session=False)
    )
    db.commit()
