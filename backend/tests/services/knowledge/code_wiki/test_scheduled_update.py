# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.schemas.knowledge import CodeWikiScheduledUpdateRequest
from app.services.knowledge.code_wiki.runner import CodeWikiRunError
from app.services.knowledge.code_wiki.scheduled_update import (
    SCHEDULED_UPDATE_TIMEOUT_SECONDS,
    advance_scheduled_update,
    configure_scheduled_update,
    delete_scheduled_update,
    execute_scheduled_update,
    first_scheduled_time,
    is_code_wiki_scheduled_update,
    scheduled_update_for,
    validate_runner,
)
from app.services.subscription.helpers import validate_subscription_for_read


def schedule(**overrides: Any) -> CodeWikiScheduledUpdateRequest:
    values: dict[str, Any] = {
        "enabled": True,
        "cadence": "weekly",
        "interval_days": 7,
        "weekday": 0,
        "hour": 9,
        "minute": 0,
        "timezone": "Asia/Shanghai",
    }
    values.update(overrides)
    return CodeWikiScheduledUpdateRequest(**values)


def test_first_weekly_slot_never_uses_the_creation_day() -> None:
    monday_at_eight = datetime(2026, 8, 31, 0, 0, tzinfo=timezone.utc)

    result = first_scheduled_time(
        schedule(), now=monday_at_eight, defer_first_execution=True
    )

    assert result == datetime(2026, 9, 7, 1, 0)


def test_first_plan_rejects_an_invalid_timezone(
    test_db: Session, test_user: Any
) -> None:
    wiki = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="wiki",
        namespace="default",
        is_active=True,
        json={"spec": {"kbType": "code_wiki", "name": "Wiki"}},
    )
    test_db.add(wiki)
    test_db.flush()

    with pytest.raises(ValueError, match="Invalid IANA timezone"):
        configure_scheduled_update(
            test_db,
            knowledge_base=wiki,
            data=schedule(enabled=False, timezone="not/a-timezone"),
        )


def test_group_resource_transfer_retargets_the_scheduled_update_owner(
    test_db: Session, test_user: Any
) -> None:
    from app.services.knowledge.code_wiki.scheduled_update import (
        retarget_scheduled_update,
    )

    wiki = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="wiki",
        namespace="team",
        is_active=True,
        json={"spec": {"kbType": "code_wiki", "name": "Wiki"}},
    )
    test_db.add(wiki)
    test_db.flush()
    plan = configure_scheduled_update(
        test_db, knowledge_base=wiki, data=schedule(enabled=False)
    )

    retarget_scheduled_update(
        test_db,
        knowledge_base=wiki,
        name=wiki.name,
        namespace="team",
        user_id=test_user.id + 1,
    )
    wiki.user_id = test_user.id + 1
    test_db.flush()
    test_db.refresh(wiki)
    test_db.refresh(plan)

    assert wiki.user_id == test_user.id + 1
    assert plan.user_id == test_user.id + 1
    assert plan.json["spec"]["codeWikiRef"]["userId"] == test_user.id + 1
    assert scheduled_update_for(test_db, wiki).id == plan.id


def test_a_disabled_schedule_still_rejects_a_non_code_knowledge_base(
    test_db: Session, test_user: Any
) -> None:
    knowledge_base = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name="notes",
        namespace="default",
        is_active=True,
        json={"spec": {"kbType": "notebook"}},
    )
    test_db.add(knowledge_base)
    test_db.flush()

    with pytest.raises(CodeWikiRunError, match="not a Code Wiki"):
        configure_scheduled_update(
            test_db, knowledge_base=knowledge_base, data=schedule(enabled=False)
        )


def test_advancing_preserves_local_wall_clock_across_daylight_saving_time() -> None:
    plan = Kind(
        user_id=1,
        kind="Subscription",
        name="code-wiki-1",
        namespace="default",
        is_active=True,
        json={
            "spec": {
                "codeWikiRef": {
                    "id": 1,
                    "name": "wiki",
                    "namespace": "default",
                    "userId": 1,
                }
            },
            "_internal": {
                "next_execution_time": "2026-03-02T14:00:00",
                "schedule": {"interval_days": 7, "timezone": "America/New_York"},
            },
        },
    )

    advance_scheduled_update(plan, now=datetime(2026, 3, 2, 15, 0))

    assert plan.json["_internal"]["next_execution_time"] == "2026-03-09T13:00:00"
