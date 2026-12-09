# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.user import User
from app.schemas.team import TeamCreate, TeamUpdate
from app.services.adapters.team_kinds import team_kinds_service


def _create_public_shell(
    db: Session,
    name: str = "ClaudeCode",
    runtime: str = "ClaudeCode",
    *,
    owner_id: int = 0,
    namespace: str = "default",
) -> Kind:
    shell = Kind(
        user_id=owner_id,
        kind="Shell",
        name=name,
        namespace=namespace,
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Shell",
            "metadata": {
                "name": name,
                "namespace": namespace,
                "labels": {"type": "local_engine"},
            },
            "spec": {"shellType": runtime, "baseImage": "test-image:latest"},
            "status": {"state": "Available"},
        },
        is_active=True,
    )
    db.add(shell)
    db.commit()
    db.refresh(shell)
    return shell


def _create_bot(
    db: Session,
    user: User,
    name: str,
    shell: str = "ClaudeCode",
    *,
    shell_namespace: str = "default",
) -> Kind:
    bot = Kind(
        user_id=user.id,
        kind="Bot",
        name=name,
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Bot",
            "metadata": {"name": name, "namespace": "default"},
            "spec": {
                "ghostRef": {"name": f"ghost-{name}", "namespace": "default"},
                "shellRef": {"name": shell, "namespace": shell_namespace},
            },
        },
        is_active=True,
    )
    db.add(bot)
    db.commit()
    db.refresh(bot)
    return bot


def _create_pipeline_team(
    db: Session, user: User, first_bot: Kind, second_bot: Kind
) -> Kind:
    team = Kind(
        user_id=user.id,
        kind="Team",
        name="pipeline-team",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "Team",
            "metadata": {"name": "pipeline-team", "namespace": "default"},
            "spec": {
                "collaborationModel": "pipeline",
                "members": [
                    {
                        "botRef": {
                            "name": first_bot.name,
                            "namespace": first_bot.namespace,
                        },
                        "prompt": "",
                        "role": "leader",
                        "contextPassing": "previous_bot",
                    },
                    {
                        "botRef": {
                            "name": second_bot.name,
                            "namespace": second_bot.namespace,
                        },
                        "prompt": "",
                        "role": "member",
                    },
                ],
                "bind_mode": ["chat"],
            },
            "status": {"state": "Available"},
        },
        is_active=True,
    )
    db.add(team)
    db.commit()
    db.refresh(team)
    return team


def test_get_user_teams_preserves_pipeline_context_passing(
    test_db: Session,
    test_user: User,
) -> None:
    _create_public_shell(test_db)
    first_bot = _create_bot(test_db, test_user, "planner-bot")
    second_bot = _create_bot(test_db, test_user, "reviewer-bot")
    team = _create_pipeline_team(test_db, test_user, first_bot, second_bot)

    teams = team_kinds_service.get_user_teams(
        test_db,
        user_id=test_user.id,
        scope="personal",
    )

    listed_team = next(item for item in teams if item["id"] == team.id)
    assert listed_team["bots"][0]["contextPassing"] == "previous_bot"
    assert listed_team["bots"][1]["contextPassing"] == "none"


def test_pipeline_accepts_mixed_runtime_and_coordinate_requires_same_runtime(
    test_db: Session, test_user: User
) -> None:
    _create_public_shell(test_db)
    _create_public_shell(test_db, "wrapper", owner_id=test_user.id, namespace="project")
    _create_public_shell(test_db, "wrapper", "Codex", owner_id=test_user.id)
    _create_public_shell(test_db, "Codex", "Codex")
    leader = _create_bot(
        test_db, test_user, "orchestrator", "wrapper", shell_namespace="project"
    )
    reviewer = _create_bot(test_db, test_user, "reviewer", "Codex")
    planner = _create_bot(test_db, test_user, "planner")
    workflow = {"mode": "coordinate"}
    mixed_bots = [{"bot_id": leader.id}, {"bot_id": reviewer.id}]
    with pytest.raises(HTTPException, match=r"reviewer \(Codex\)") as exc:
        team_kinds_service.create_with_user(
            test_db,
            obj_in=TeamCreate(
                name="mixed",
                bots=mixed_bots,
                workflow=workflow,
            ),
            user_id=test_user.id,
        )
    assert exc.value.status_code == 400

    team = team_kinds_service.create_with_user(
        test_db,
        obj_in=TeamCreate(
            name="mixed-pipeline",
            bots=mixed_bots,
            workflow={"mode": "pipeline"},
        ),
        user_id=test_user.id,
    )
    team_id = team["id"]
    updated = team_kinds_service.update_with_user(
        test_db,
        team_id=team_id,
        obj_in=TeamUpdate(description="Updated pipeline description"),
        user_id=test_user.id,
    )
    assert updated["description"] == "Updated pipeline description"
    with pytest.raises(HTTPException, match=r"reviewer \(Codex\)") as exc:
        team_kinds_service.update_with_user(
            test_db,
            team_id=team_id,
            obj_in=TeamUpdate(workflow=workflow),
            user_id=test_user.id,
        )
    assert exc.value.status_code == 400
    saved = team_kinds_service.update_with_user(
        test_db,
        team_id=team_id,
        obj_in=TeamUpdate(
            bots=[{"bot_id": leader.id}, {"bot_id": planner.id}],
            workflow=workflow,
        ),
        user_id=test_user.id,
    )
    assert [member["bot_id"] for member in saved["bots"]] == [leader.id, planner.id]
    planner.is_active = False
    test_db.commit()
    saved = team_kinds_service.update_with_user(
        test_db,
        team_id=team_id,
        obj_in=TeamUpdate(description="Updated coordinate description"),
        user_id=test_user.id,
    )
    assert saved["description"] == "Updated coordinate description"
    assert [member["bot_id"] for member in saved["bots"]] == [leader.id]
