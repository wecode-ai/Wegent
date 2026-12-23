# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin system configuration endpoints."""

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.core.wiki_config import CodeWikiStrategyBinding, CodeWikiTeamRef
from app.models.system_config import SystemConfig
from app.models.user import User
from app.schemas.admin import (
    AdminSetupCompleteResponse,
    ChatSloganItem,
    ChatSloganTipsResponse,
    ChatSloganTipsUpdate,
    ChatTipItem,
    CodeWikiGenerationPolicyConfigResponse,
    CodeWikiGenerationPolicyConfigUpdate,
    CodeWikiGenerationStrategyPolicyItem,
    SystemConfigResponse,
    SystemConfigUpdate,
)
from app.schemas.knowledge import (
    KnowledgeBaseRetrievalProfileResponse,
    KnowledgeBaseRetrievalProfileUpdate,
)
from app.schemas.knowledge_rerank import (
    KnowledgeRerankPolicyResponse,
    KnowledgeRerankPolicyUpdate,
)
from app.schemas.marketplace_tags import MarketplaceTagsResponse, MarketplaceTagsUpdate
from app.schemas.quick_launch import (
    QuickLaunchFunctionsResponse,
    QuickLaunchFunctionsUpdate,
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
from app.services.marketplace_tag_service import marketplace_tag_service
from app.services.rag.rerank_policy import build_admin_response, save_system_policy

router = APIRouter()

# Config keys
QUICK_ACCESS_CONFIG_KEY = "quick_access_recommended"
QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY = "quick_launch_functions"
CHAT_SLOGAN_TIPS_CONFIG_KEY = "chat_slogan_tips"
ADMIN_SETUP_CONFIG_KEY = "admin_setup_completed"

# Default slogan and tips configuration
DEFAULT_SLOGAN_TIPS_CONFIG = {
    "slogans": [
        {
            "id": 1,
            "zh": "今天有什么可以帮到你？",
            "en": "What can I help you with today?",
            "mode": "chat",
        },
        {
            "id": 2,
            "zh": "让我们一起写代码吧",
            "en": "Let's code together",
            "mode": "code",
        },
    ],
    "tips": [
        {
            "id": 1,
            "zh": "试试问我：帮我分析这段代码的性能问题",
            "en": "Try asking: Help me analyze the performance issues in this code",
        },
        {
            "id": 2,
            "zh": "你可以上传文件让我帮你处理",
            "en": "You can upload files for me to help you process",
        },
        {
            "id": 3,
            "zh": "我可以帮你生成代码、修复 Bug 或重构现有代码",
            "en": "I can help you generate code, fix bugs, or refactor existing code",
        },
        {
            "id": 4,
            "zh": "试试让我帮你编写单元测试或文档",
            "en": "Try asking me to write unit tests or documentation",
        },
        {
            "id": 5,
            "zh": "我可以解释复杂的代码逻辑，帮助你理解代码库",
            "en": "I can explain complex code logic and help you understand the codebase",
        },
    ],
}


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


@router.get(
    "/system-config/knowledge-rerank",
    response_model=KnowledgeRerankPolicyResponse,
)
def get_knowledge_rerank_policy(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> KnowledgeRerankPolicyResponse:
    """Return the admin-managed knowledge rerank policy and approval health."""
    del current_user
    return build_admin_response(db)


@router.put(
    "/system-config/knowledge-rerank",
    response_model=KnowledgeRerankPolicyResponse,
)
def update_knowledge_rerank_policy(
    policy: KnowledgeRerankPolicyUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
) -> KnowledgeRerankPolicyResponse:
    """Replace the enabled state, default model and approved trusted models."""
    return save_system_policy(db, policy, updated_by=current_user.id)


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


async def get_quick_launch_functions_config(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Get system function launchers shown in the homepage QuickCard.
    """
    config = (
        db.query(SystemConfig)
        .filter(SystemConfig.config_key == QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY)
        .first()
    )
    if not config:
        return QuickLaunchFunctionsResponse(version=0, functions=[])

    config_value = config.config_value or {}
    return QuickLaunchFunctionsResponse(
        version=config.version,
        functions=config_value.get("functions", []),
    )


async def update_quick_launch_functions_config(
    config_data: QuickLaunchFunctionsUpdate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Update system function launchers shown in the homepage QuickCard.
    """
    config_value = {
        "functions": [function.model_dump() for function in config_data.functions]
    }
    config = (
        db.query(SystemConfig)
        .filter(SystemConfig.config_key == QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY)
        .first()
    )

    if not config:
        config = SystemConfig(
            config_key=QUICK_LAUNCH_FUNCTIONS_CONFIG_KEY,
            config_value=config_value,
            version=1,
            updated_by=current_user.id,
        )
        db.add(config)
    else:
        config.config_value = config_value
        config.version = config.version + 1
        config.updated_by = current_user.id

    db.commit()
    db.refresh(config)

    return QuickLaunchFunctionsResponse(
        version=config.version,
        functions=config_value["functions"],
    )


# ==================== Admin Setup Wizard Endpoints ====================
