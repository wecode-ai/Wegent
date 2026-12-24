# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Team policy validation, copy, update and readback contracts."""

from __future__ import annotations

import pytest
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.models.user import User
from app.schemas.kind import (
    KnowledgeRerankModelRef,
    TeamKnowledgeRerankPolicy,
)
from app.schemas.team import BotInfo, TeamCreate, TeamUpdate
from app.services.adapters.team_kinds import team_kinds_service
from tests.services.adapters.test_team_kinds_copy import (
    _create_bot,
    _create_ghost,
    _create_shell,
)


def test_team_rerank_policy_validation_matches_contract() -> None:
    assert TeamKnowledgeRerankPolicy().model_dump() == {
        "mode": "inherit",
        "modelRef": None,
    }
    normalized = TeamKnowledgeRerankPolicy.model_validate(
        {
            "mode": "override",
            "modelRef": {"name": " rerank-a ", "namespace": " default "},
        }
    )
    assert normalized.model_dump() == {
        "mode": "override",
        "modelRef": {"name": "rerank-a", "namespace": "default"},
    }
    assert TeamKnowledgeRerankPolicy.model_validate(
        {"mode": "disabled", "modelRef": {"name": "ignored"}}
    ).model_dump() == {"mode": "disabled", "modelRef": None}
    for payload in (
        {"mode": "override"},
        {"mode": "override", "modelRef": {"name": " "}},
        {"mode": "override", "modelRef": {"name": "x", "namespace": "  "}},
        {"mode": "override", "modelRef": {"name": "x", "extra": 1}},
        {"mode": "inherit", "extra": 1},
        {"mode": "other"},
    ):
        with pytest.raises(ValidationError):
            TeamKnowledgeRerankPolicy.model_validate(payload)


def test_team_create_update_and_copy_preserve_rerank_policy(
    test_db: Session, test_user: User
) -> None:
    policy = TeamKnowledgeRerankPolicy(
        mode="override",
        modelRef=KnowledgeRerankModelRef(name="rerank-a", namespace="default"),
    )
    _create_shell(test_db)
    _create_ghost(test_db, user_id=test_user.id, name="ghost-policy")
    bot = _create_bot(test_db, user_id=test_user.id, name="policy-bot")
    created = team_kinds_service.create_with_user(
        db=test_db,
        obj_in=TeamCreate(
            name="policy-team",
            bots=[BotInfo(bot_id=bot.id, role="leader", bot_prompt="")],
            workflow={"mode": "solo"},
            knowledge_rerank=policy,
        ),
        user_id=test_user.id,
    )
    assert created["knowledge_rerank"] == {
        "mode": "override",
        "modelRef": {"name": "rerank-a", "namespace": "default"},
    }
    updated = team_kinds_service.update_with_user(
        db=test_db,
        team_id=created["id"],
        obj_in=TeamUpdate(knowledge_rerank=TeamKnowledgeRerankPolicy(mode="disabled")),
        user_id=test_user.id,
    )
    assert updated["knowledge_rerank"] == {"mode": "disabled"}

    copied = team_kinds_service.copy_team(
        db=test_db,
        team_id=created["id"],
        user_id=test_user.id,
        target_namespace="default",
        copy_skills=False,
    )
    assert copied["knowledge_rerank"] == {"mode": "disabled"}
    copied_row = team_kinds_service.get_team_detail(
        test_db, team_id=copied["id"], user_id=test_user.id
    )
    assert copied_row["knowledge_rerank"] == {"mode": "disabled"}
