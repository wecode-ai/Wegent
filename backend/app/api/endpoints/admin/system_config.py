# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin system configuration endpoints."""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.core.wiki_config import CodeWikiStrategyBinding, CodeWikiTeamRef
from app.models.user import User
from app.schemas.admin import (
    CodeWikiGenerationPolicyConfigResponse,
    CodeWikiGenerationPolicyConfigUpdate,
    CodeWikiGenerationStrategyPolicyItem,
)
from app.schemas.knowledge import (
    KnowledgeBaseRetrievalProfileResponse,
    KnowledgeBaseRetrievalProfileUpdate,
)
from app.services.knowledge.code_wiki.generation_policy import (
    StoredGenerationPolicy,
    save_generation_policy,
    stored_generation_policy,
)
from app.services.knowledge.code_wiki.generation_strategy import (
    LEGACY,
    selectable_definitions,
)
from app.services.knowledge.retrieval_profile import get_profile, save_profile

router = APIRouter()


@router.get(
    "/system-config/code-wiki-retrieval-profile",
    response_model=KnowledgeBaseRetrievalProfileResponse,
)
def get_knowledge_base_retrieval_profile(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> KnowledgeBaseRetrievalProfileResponse:
    """Return the retrieval profile and its current resource-reference health."""
    del current_user
    retrieval_config, version, health = get_profile(db)
    return KnowledgeBaseRetrievalProfileResponse(
        version=version,
        retrieval_config=retrieval_config,
        health=health,
    )


@router.put(
    "/system-config/code-wiki-retrieval-profile",
    response_model=KnowledgeBaseRetrievalProfileResponse,
)
def update_knowledge_base_retrieval_profile(
    profile: KnowledgeBaseRetrievalProfileUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> KnowledgeBaseRetrievalProfileResponse:
    """Replace the administrator-managed retrieval baseline for new knowledge bases."""
    retrieval_config, version, health = save_profile(
        db,
        retrieval_config=profile.retrieval_config.model_dump(exclude_none=True),
        updated_by=current_user.id,
    )
    return KnowledgeBaseRetrievalProfileResponse(
        version=version,
        retrieval_config=retrieval_config,
        health=health,
    )


def _code_wiki_generation_policy_response(
    stored: StoredGenerationPolicy,
) -> CodeWikiGenerationPolicyConfigResponse:
    """Expose registered strategies while keeping the legacy compatibility binding internal."""

    policy = stored.policy
    fallback_binding = policy.strategies[LEGACY]
    strategies = []
    for definition in selectable_definitions():
        binding = policy.strategies.get(definition.strategy_id)
        if binding is None:
            binding = CodeWikiStrategyBinding(
                enabled=False,
                teamRef=fallback_binding.team_ref,
            )
        strategies.append(
            CodeWikiGenerationStrategyPolicyItem(
                id=definition.strategy_id,
                enabled=binding.enabled,
                team_name=binding.team_ref.name,
                team_namespace=binding.team_ref.namespace,
                display_name=definition.display_name,
                description=definition.description,
            )
        )
    return CodeWikiGenerationPolicyConfigResponse(
        version=stored.version,
        configured=stored.configured,
        default_strategy=policy.default_strategy,
        strategies=strategies,
    )


@router.get(
    "/system-config/code-wiki-generation-policy",
    response_model=CodeWikiGenerationPolicyConfigResponse,
)
def get_code_wiki_generation_policy(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> CodeWikiGenerationPolicyConfigResponse:
    """Return the administrator-managed Code Wiki strategy policy."""

    del current_user
    return _code_wiki_generation_policy_response(stored_generation_policy(db))


@router.put(
    "/system-config/code-wiki-generation-policy",
    response_model=CodeWikiGenerationPolicyConfigResponse,
)
def update_code_wiki_generation_policy(
    policy_input: CodeWikiGenerationPolicyConfigUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> CodeWikiGenerationPolicyConfigResponse:
    """Persist only known strategies after validating their selected Team resources."""

    definitions = {item.strategy_id for item in selectable_definitions()}
    provided = {item.id: item for item in policy_input.strategies}
    if len(provided) != len(policy_input.strategies) or set(provided) != set(
        definitions
    ):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Every registered Code Wiki generation strategy must be configured",
        )
    bindings = {
        strategy_id: CodeWikiStrategyBinding(
            enabled=item.enabled,
            teamRef=CodeWikiTeamRef(
                name=item.team_name,
                namespace=item.team_namespace,
            ),
        )
        for strategy_id, item in provided.items()
    }
    try:
        stored = save_generation_policy(
            db,
            user=current_user,
            default_strategy=policy_input.default_strategy,
            bindings=bindings,
        )
    except ValueError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=str(error)
        ) from error
    return _code_wiki_generation_policy_response(stored)
