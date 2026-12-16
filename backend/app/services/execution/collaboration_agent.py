# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Use an explicitly shared Agent's instructions on the recipient's device."""

from typing import Any

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.schemas.kind import Bot, Ghost, Team, TeamMember
from app.schemas.runtime_work import RuntimeName, RuntimeTaskCreateRequest
from app.services.execution.readiness_context import TeamReadinessContext
from app.services.execution.team_readiness import validate_team_execution_readiness
from app.services.execution_permission_scope import execution_resource_scope
from app.services.project_agent_teams import RUNTIME_TO_SHELL
from app.services.readers import KindType
from shared.telemetry.decorators import trace_sync


@trace_sync("runtime_work.collaboration_agent", tracer_name="runtime_work")
@execution_resource_scope()
def personal_agent_intent(
    db: Session, user_id: int, team: Kind, request: RuntimeTaskCreateRequest
) -> RuntimeTaskCreateRequest:
    """Use only the instructions. The recipient supplies the runtime and model."""
    try:
        context = TeamReadinessContext(db, [team], user_id)
        validate_team_execution_readiness(
            db, team=team, execution_user_id=user_id, context=context
        )
        members = Team.model_validate(team.json).spec.members
        bots = [
            _member_instructions(context, team, member, request.runtime)
            for member in members
        ]
    except ValueError as exc:
        # Validation errors can include private configuration from the source.
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY, "Wegent Team is not runnable"
        ) from exc
    instructions = "\n\n".join(
        part
        for part in (bots[0]["system_prompt"], request.project_instructions)
        if part
    )
    return request.model_copy(
        update={"bot": bots, "project_instructions": instructions}
    )


def _member_instructions(
    context: TeamReadinessContext,
    team: Kind,
    member: TeamMember,
    runtime: RuntimeName,
) -> dict[str, Any]:
    """Read the same prefetched graph as readiness, never copy a source config."""
    ref = member.botRef
    bot = context.reader.get_by_name_and_namespace(
        context.db, team.user_id, KindType.BOT, ref.namespace, ref.name
    )
    if bot is None:
        raise ValueError("Missing Bot")
    ghost_ref = Bot.model_validate(bot.json).spec.ghostRef
    ghost = context.reader.get_by_name_and_namespace(
        context.db, team.user_id, KindType.GHOST, ghost_ref.namespace, ghost_ref.name
    )
    if ghost is None:
        raise ValueError("Missing Ghost")
    spec = Ghost.model_validate(ghost.json).spec
    prompt = "\n\n".join(
        part for part in (spec.systemPrompt.strip(), member.prompt) if part
    )
    return {
        "id": bot.id,
        "name": bot.name,
        "namespace": bot.namespace,
        "role": member.role or "worker",
        "system_prompt": f"<base_prompt>\n{prompt}\n</base_prompt>" if prompt else "",
        "shell_type": RUNTIME_TO_SHELL[runtime],
        "capability_mode": "follow_device",
        "exclusive_resources": spec.exclusive_resources,
    }
