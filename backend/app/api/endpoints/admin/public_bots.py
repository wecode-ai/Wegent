# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin public bot management endpoints."""

import logging
from typing import Optional
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.kind import Kind
from app.models.user import User
from app.schemas.admin import (
    PublicBotCreate,
    PublicBotListResponse,
    PublicBotResponse,
    PublicBotUpdate,
)
from app.schemas.kind import (
    Ghost,
    Model,
    SkillRefMeta,
    resolve_model_category,
)
from app.services.adapters.shell_utils import get_shell_info_by_name
from app.services.knowledge.public_bindings import (
    get_public_ghost_knowledge_refs,
    validate_public_knowledge_bindings,
)
from app.services.public_bot_ghosts import (
    ghost_json_with_owner,
    ghost_owner_id,
    ghost_reference,
    lock_public_ghost,
    retire_bot_ghost,
    save_bot_ghost,
)

logger = logging.getLogger(__name__)

router = APIRouter()


def _get_model_category_type(model: Kind) -> str:
    """Return a model category, preserving the legacy LLM default."""
    model_json = model.json if isinstance(model.json, dict) else {}
    spec = model_json.get("spec") if isinstance(model_json, dict) else None
    return resolve_model_category(spec)


def _get_bot_ref_info(
    bot: Kind,
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    """Extract ghost, shell, and model reference names from bot json."""
    ghost_name = None
    shell_name = None
    model_name = None

    if bot.json and isinstance(bot.json, dict):
        spec = bot.json.get("spec", {})
        if isinstance(spec, dict):
            ghost_ref = spec.get("ghostRef", {})
            shell_ref = spec.get("shellRef", {})
            model_ref = spec.get("modelRef", {})

            if isinstance(ghost_ref, dict):
                ghost_name = ghost_ref.get("name")
            if isinstance(shell_ref, dict):
                shell_name = shell_ref.get("name")
            if isinstance(model_ref, dict):
                model_name = model_ref.get("name")

    return (ghost_name, shell_name, model_name)


def _get_bot_display_name(bot: Kind) -> Optional[str]:
    """Extract displayName from bot json metadata."""
    if bot.json and isinstance(bot.json, dict):
        metadata = bot.json.get("metadata", {})
        if isinstance(metadata, dict):
            display_name = metadata.get("displayName")
            if display_name and display_name != bot.name:
                return display_name
    return None


def _validate_bot_resource_references(
    db: Session, bot_json: dict
) -> tuple[bool, Optional[str]]:
    """
    Validate the Bot JSON structure and its public Shell and Model references.

    Returns:
        (is_valid, error_message)
    """
    # Defensive type checking
    if not isinstance(bot_json, dict):
        return (False, "Invalid bot JSON: must be an object")

    spec = bot_json.get("spec", {})
    if not isinstance(spec, dict):
        return (False, "Invalid bot JSON: 'spec' must be an object")

    # Validate shellRef
    shell_ref = spec.get("shellRef", {})
    if shell_ref and not isinstance(shell_ref, dict):
        return (False, "Invalid bot JSON: 'spec.shellRef' must be an object")
    if isinstance(shell_ref, dict):
        shell_name = shell_ref.get("name")
        shell_namespace = shell_ref.get("namespace", "default")
        if shell_name and isinstance(shell_name, str):
            shell = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Shell",
                    Kind.name == shell_name,
                    Kind.namespace == shell_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not shell:
                return (
                    False,
                    f"Shell '{shell_namespace}/{shell_name}' is not a public resource. Please create it as a public shell first.",
                )

    primary_model_category = None

    # Validate modelRef (optional)
    model_ref = spec.get("modelRef")
    if model_ref:
        if not isinstance(model_ref, dict):
            return (False, "Invalid bot JSON: 'spec.modelRef' must be an object")
        model_name = model_ref.get("name")
        model_namespace = model_ref.get("namespace", "default")
        if model_name and isinstance(model_name, str):
            model = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Model",
                    Kind.name == model_name,
                    Kind.namespace == model_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not model:
                return (
                    False,
                    f"Model '{model_namespace}/{model_name}' is not a public resource. Please create it as a public model first.",
                )
            primary_model_category = _get_model_category_type(model)

    secondary_model_ref = spec.get("secondaryModelRef")
    if secondary_model_ref:
        if not isinstance(secondary_model_ref, dict):
            return (
                False,
                "Invalid bot JSON: 'spec.secondaryModelRef' must be an object",
            )
        secondary_model_name = secondary_model_ref.get("name")
        secondary_model_namespace = secondary_model_ref.get("namespace", "default")
        if secondary_model_name and isinstance(secondary_model_name, str):
            secondary_model = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Model",
                    Kind.name == secondary_model_name,
                    Kind.namespace == secondary_model_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not secondary_model:
                return (
                    False,
                    f"Model '{secondary_model_namespace}/{secondary_model_name}' is not a public resource. Please create it as a public model first.",
                )
            if _get_model_category_type(secondary_model) != "llm":
                return (
                    False,
                    "Invalid bot JSON: 'spec.secondaryModelRef' must reference "
                    "an LLM model",
                )

    if primary_model_category == "video" and not secondary_model_ref:
        return (
            False,
            "Invalid bot JSON: video Bots require 'spec.secondaryModelRef' "
            "to reference an LLM model",
        )

    return (True, None)


def _apply_public_bot_knowledge_bindings(
    db: Session, bot_json: dict, refs: list[dict] | None, owner_id: int | None = None
) -> tuple[dict, Kind | None]:
    """Validate effective bindings and return any newly managed Ghost."""
    spec = bot_json.get("spec", {}) if isinstance(bot_json, dict) else None
    if not isinstance(spec, dict):
        raise HTTPException(status_code=400, detail="Invalid public Bot spec")
    ghost_ref = spec.get("ghostRef", {})
    if not isinstance(ghost_ref, dict):
        raise HTTPException(status_code=400, detail="Invalid Bot Ghost reference")
    name = ghost_ref.get("name")
    namespace = ghost_ref.get("namespace", "default")
    if name in (None, "") and not refs:
        return bot_json, None
    if not isinstance(name, str) or not name or not isinstance(namespace, str):
        raise HTTPException(
            status_code=400, detail="A public Ghost reference is required"
        )

    ghost = lock_public_ghost(db, name, namespace)
    if ghost is None or not ghost.is_active:
        raise HTTPException(
            status_code=400,
            detail=f"Ghost '{namespace}/{name}' is not an active public resource.",
        )

    existing_refs = get_public_ghost_knowledge_refs(ghost.json)
    validate_public_knowledge_bindings(db, existing_refs if refs is None else refs)
    changed = refs is not None and refs != (existing_refs or [])
    source_owner = ghost_owner_id(ghost)
    if not changed and (source_owner is None or source_owner == owner_id):
        return bot_json, None

    ghost_json = ghost.json
    if changed:
        ghost_json = {
            **ghost_json,
            "spec": {**ghost_json.get("spec", {}), "defaultKnowledgeBaseRefs": refs},
        }
    saved = save_bot_ghost(db, ghost, ghost_json, owner_id)
    return (
        {**bot_json, "spec": {**spec, "ghostRef": {**ghost_ref, "name": saved.name}}},
        saved if saved is not ghost else None,
    )


def _prepare_raw_public_bot(
    db: Session, bot_json: dict, refs: list[dict] | None, owner_id: int | None = None
) -> tuple[dict, Kind | None]:
    is_valid, error_message = _validate_bot_resource_references(db, bot_json)
    if not is_valid:
        raise HTTPException(status_code=400, detail=error_message)
    return _apply_public_bot_knowledge_bindings(db, bot_json, refs, owner_id)


def _normalize_skill_refs(refs: Optional[dict]) -> dict[str, SkillRefMeta]:
    """Normalize raw skill ref dictionaries into SkillRefMeta models."""
    if not refs:
        return {}
    return {
        skill_name: SkillRefMeta.model_validate(ref) for skill_name, ref in refs.items()
    }


def _bot_to_response(bot: Kind, db: Session) -> PublicBotResponse:
    """Convert Kind model to PublicBotResponse with expanded Ghost and Model info."""
    ghost_name, shell_name, model_name = _get_bot_ref_info(bot)
    secondary_model_name = None
    secondary_model_namespace = None
    if bot.json and isinstance(bot.json, dict):
        spec = bot.json.get("spec", {})
        if isinstance(spec, dict):
            secondary_ref = spec.get("secondaryModelRef")
            if isinstance(secondary_ref, dict):
                secondary_model_name = secondary_ref.get("name")
                secondary_model_namespace = secondary_ref.get("namespace", "default")

    # Initialize expanded fields
    system_prompt = None
    mcp_servers = None
    skills = None
    skill_refs = None
    preload_skills = None
    preload_skill_refs = None
    agent_config = None
    default_knowledge_base_refs = None

    # Get Ghost info if available
    if ghost_name:
        ghost_namespace = "default"
        if bot.json and isinstance(bot.json, dict):
            spec = bot.json.get("spec", {})
            if isinstance(spec, dict):
                ghost_ref = spec.get("ghostRef", {})
                if isinstance(ghost_ref, dict):
                    ghost_namespace = ghost_ref.get("namespace", "default")

        ghost = (
            db.query(Kind)
            .filter(
                Kind.user_id == 0,
                Kind.kind == "Ghost",
                Kind.name == ghost_name,
                Kind.namespace == ghost_namespace,
            )
            .first()
        )
        if ghost and ghost.json and isinstance(ghost.json, dict):
            ghost_spec = ghost.json.get("spec", {})
            if isinstance(ghost_spec, dict):
                system_prompt = ghost_spec.get("systemPrompt", "")
                mcp_servers = ghost_spec.get("mcpServers", {})
                skills = ghost_spec.get("skills", [])
                skill_refs = ghost_spec.get("skill_refs", {})
                preload_skills = ghost_spec.get("preload_skills", [])
                preload_skill_refs = ghost_spec.get("preload_skill_refs", {})
                default_knowledge_base_refs = ghost_spec.get(
                    "defaultKnowledgeBaseRefs", []
                )

    # Get Model info if available
    if model_name:
        model_namespace = "default"
        if bot.json and isinstance(bot.json, dict):
            spec = bot.json.get("spec", {})
            if isinstance(spec, dict):
                model_ref = spec.get("modelRef", {})
                if isinstance(model_ref, dict):
                    model_namespace = model_ref.get("namespace", "default")

        model = (
            db.query(Kind)
            .filter(
                Kind.user_id == 0,
                Kind.kind == "Model",
                Kind.name == model_name,
                Kind.namespace == model_namespace,
            )
            .first()
        )
        if model and model.json and isinstance(model.json, dict):
            model_spec = model.json.get("spec", {})
            if isinstance(model_spec, dict):
                # Check if it's a custom config or predefined model
                is_custom = model_spec.get("isCustomConfig", False)
                if is_custom:
                    # Custom model - return modelConfig with protocol
                    model_config = model_spec.get("modelConfig", {})
                    protocol = model_spec.get("protocol")
                    if protocol:
                        agent_config = {**model_config, "protocol": protocol}
                    else:
                        agent_config = model_config
                else:
                    # Predefined model - return bind_model reference
                    metadata = model.json.get("metadata", {})
                    agent_config = {
                        "bind_model": model.name,
                        "bind_model_namespace": model.namespace,
                    }

    return PublicBotResponse(
        id=bot.id,
        name=bot.name,
        namespace=bot.namespace,
        display_name=_get_bot_display_name(bot),
        bot_json=bot.json,
        is_active=bot.is_active,
        created_at=bot.created_at,
        updated_at=bot.updated_at,
        ghost_name=ghost_name,
        shell_name=shell_name,
        model_name=model_name,
        secondary_model_name=secondary_model_name,
        secondary_model_namespace=secondary_model_namespace,
        system_prompt=system_prompt,
        mcp_servers=mcp_servers,
        skills=skills,
        skill_refs=skill_refs,
        preload_skills=preload_skills,
        preload_skill_refs=preload_skill_refs,
        agent_config=agent_config,
        default_knowledge_base_refs=default_knowledge_base_refs,
    )


@router.get("/public-bots", response_model=PublicBotListResponse)
async def list_public_bots(
    page: int = Query(1, ge=1),
    limit: int = Query(20, ge=1, le=1000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Get list of all public bots with pagination
    """
    query = db.query(Kind).filter(Kind.user_id == 0, Kind.kind == "Bot")
    total = query.count()

    # Apply SQL-level pagination
    paginated_bots = (
        query.order_by(Kind.updated_at.desc())
        .offset((page - 1) * limit)
        .limit(limit)
        .all()
    )

    return PublicBotListResponse(
        total=total,
        items=[_bot_to_response(bot, db) for bot in paginated_bots],
    )


def _is_predefined_model(agent_config: dict) -> bool:
    """
    Check if agent_config is a predefined model reference.
    A predefined model config has bind_model (non-empty) and optionally bind_model_type/bind_model_namespace.
    """
    if not agent_config:
        return False
    keys = set(agent_config.keys())
    allowed_keys = {"bind_model", "bind_model_type", "bind_model_namespace"}
    # Check that bind_model exists, is a non-empty string, and all keys are allowed
    bind_model = agent_config.get("bind_model")
    if not bind_model or not isinstance(bind_model, str) or not bind_model.strip():
        return False
    return keys.issubset(allowed_keys)


def _create_public_ghost(
    db: Session,
    bot_name: str,
    namespace: str,
    system_prompt: str,
    mcp_servers: dict,
    skills: list,
    skill_refs: Optional[dict] = None,
    preload_skills: Optional[list[str]] = None,
    preload_skill_refs: Optional[dict] = None,
    default_knowledge_base_refs: Optional[list[dict]] = None,
) -> Kind:
    """Create a public Ghost for the bot."""
    ghost_name = f"{bot_name[:94]}-ghost"

    # An existing Ghost may have been created independently of this Bot.
    if (
        db.query(Kind.id)
        .filter_by(user_id=0, kind="Ghost", name=ghost_name, namespace=namespace)
        .first()
    ):
        ghost_name = f"{bot_name[:61]}-ghost-{uuid4().hex}"

    # Create new ghost
    ghost_spec = {
        "systemPrompt": system_prompt or "",
        "mcpServers": mcp_servers or {},
    }
    if skills:
        ghost_spec["skills"] = skills
    if skill_refs:
        ghost_spec["skill_refs"] = {
            name: ref.model_dump()
            for name, ref in _normalize_skill_refs(skill_refs).items()
        }
    if preload_skills:
        ghost_spec["preload_skills"] = preload_skills
    if preload_skill_refs:
        ghost_spec["preload_skill_refs"] = {
            name: ref.model_dump()
            for name, ref in _normalize_skill_refs(preload_skill_refs).items()
        }
    if default_knowledge_base_refs:
        ghost_spec["defaultKnowledgeBaseRefs"] = default_knowledge_base_refs

    ghost_json = {
        "kind": "Ghost",
        "spec": ghost_spec,
        "status": {"state": "Available"},
        "metadata": {"name": ghost_name, "namespace": namespace},
        "apiVersion": "agent.wecode.io/v1",
    }

    ghost = Kind(
        user_id=0,
        kind="Ghost",
        name=ghost_name,
        namespace=namespace,
        json=ghost_json,
        is_active=True,
    )
    db.add(ghost)
    return ghost


def _create_public_model(
    db: Session, bot_name: str, namespace: str, agent_config: dict
) -> Optional[Kind]:
    """Create a public Model for the bot if agent_config is custom (not predefined)."""
    if not agent_config or _is_predefined_model(agent_config):
        return None

    model_name = f"{bot_name}-model"

    # Extract protocol from agent_config
    protocol = agent_config.get("protocol")
    model_config = {k: v for k, v in agent_config.items() if k != "protocol"}

    # Check if model already exists
    existing_model = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Model",
            Kind.name == model_name,
            Kind.namespace == namespace,
        )
        .first()
    )
    if existing_model:
        # Update existing model
        model_crd = Model.model_validate(existing_model.json)
        model_crd.spec.modelConfig = model_config
        model_crd.spec.isCustomConfig = True
        model_crd.spec.protocol = protocol
        existing_model.json = model_crd.model_dump()
        flag_modified(existing_model, "json")
        return existing_model

    # Create new model
    model_json = {
        "kind": "Model",
        "spec": {
            "modelConfig": model_config,
            "isCustomConfig": True,
            "protocol": protocol,
        },
        "status": {"state": "Available"},
        "metadata": {"name": model_name, "namespace": namespace},
        "apiVersion": "agent.wecode.io/v1",
    }

    model = Kind(
        user_id=0,
        kind="Model",
        name=model_name,
        namespace=namespace,
        json=model_json,
        is_active=True,
    )
    db.add(model)
    return model


def _build_bot_json_from_form_data(
    bot_name: str,
    namespace: str,
    shell_name: str,
    shell_namespace: str,
    ghost_name: str | None,
    model_ref_name: Optional[str],
    model_ref_namespace: str,
    secondary_model_name: Optional[str] = None,
    secondary_model_namespace: str = "default",
    *,
    ghost_namespace: str | None = None,
) -> dict:
    """Build Bot CRD JSON from form data."""
    bot_spec = {"shellRef": {"name": shell_name, "namespace": shell_namespace}}
    if ghost_name:
        bot_spec["ghostRef"] = {
            "name": ghost_name,
            "namespace": ghost_namespace or namespace,
        }
    if model_ref_name:
        bot_spec["modelRef"] = {
            "name": model_ref_name,
            "namespace": model_ref_namespace,
        }
    if secondary_model_name:
        bot_spec["secondaryModelRef"] = {
            "name": secondary_model_name,
            "namespace": secondary_model_namespace,
        }

    return {
        "kind": "Bot",
        "spec": bot_spec,
        "status": {"state": "Available"},
        "metadata": {"name": bot_name, "namespace": namespace},
        "apiVersion": "agent.wecode.io/v1",
    }


@router.post(
    "/public-bots",
    response_model=PublicBotResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_public_bot(
    bot_data: PublicBotCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Create a new public bot (admin only).

    Supports two modes:
    1. Raw JSON mode: Provide bot_json directly. All referenced resources must be public.
    2. Form data mode: Provide shell_name, system_prompt, mcp_servers, skills, agent_config.
       Ghost and Model will be auto-created as public resources.
    """
    # Check if bot with same name and namespace already exists
    existing_bot = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Bot",
            Kind.name == bot_data.name,
            Kind.namespace == bot_data.namespace,
        )
        .first()
    )
    if existing_bot:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Public bot '{bot_data.name}' already exists in namespace '{bot_data.namespace}'",
        )

    # Determine which mode to use
    if bot_data.bot_json:
        bot_json, owned_ghost = _prepare_raw_public_bot(
            db, bot_data.bot_json, bot_data.default_knowledge_base_refs
        )
    elif bot_data.shell_name:
        # Form data mode - auto-create Ghost and optionally Model
        validate_public_knowledge_bindings(db, bot_data.default_knowledge_base_refs)
        logger.info(f"Creating public bot '{bot_data.name}' in form data mode")

        # Validate shell exists as public resource
        shell = (
            db.query(Kind)
            .filter(
                Kind.user_id == 0,
                Kind.kind == "Shell",
                Kind.name == bot_data.shell_name,
                Kind.is_active == True,
            )
            .first()
        )
        if not shell:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Shell '{bot_data.shell_name}' is not a public resource. Please create it as a public shell first.",
            )
        shell_namespace = shell.namespace

        # Create Ghost
        ghost = _create_public_ghost(
            db,
            bot_data.name,
            bot_data.namespace,
            bot_data.system_prompt or "",
            bot_data.mcp_servers or {},
            bot_data.skills or [],
            bot_data.skill_refs or {},
            bot_data.preload_skills or [],
            bot_data.preload_skill_refs or {},
            bot_data.default_knowledge_base_refs or [],
        )
        ghost_name = ghost.name
        owned_ghost = ghost

        # Determine model reference
        model_ref_name = None
        model_ref_namespace = bot_data.namespace

        if bot_data.agent_config:
            if _is_predefined_model(bot_data.agent_config):
                # Reference existing public model
                model_ref_name = bot_data.agent_config.get("bind_model")
                model_ref_namespace = bot_data.agent_config.get(
                    "bind_model_namespace", "default"
                )

                # Validate the referenced model exists as public
                model = (
                    db.query(Kind)
                    .filter(
                        Kind.user_id == 0,
                        Kind.kind == "Model",
                        Kind.name == model_ref_name,
                        Kind.namespace == model_ref_namespace,
                        Kind.is_active == True,
                    )
                    .first()
                )
                if not model:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Model '{model_ref_namespace}/{model_ref_name}' is not a public resource.",
                    )
            else:
                # Create custom model
                created_model = _create_public_model(
                    db, bot_data.name, bot_data.namespace, bot_data.agent_config
                )
                if created_model:
                    model_ref_name = created_model.name
                    model_ref_namespace = created_model.namespace

        secondary_model_name = bot_data.secondary_model_name
        secondary_model_namespace = bot_data.secondary_model_namespace or "default"
        if secondary_model_name:
            secondary_model = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Model",
                    Kind.name == secondary_model_name,
                    Kind.namespace == secondary_model_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not secondary_model:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Model '{secondary_model_namespace}/{secondary_model_name}' is not a public resource.",
                )
            if _get_model_category_type(secondary_model) != "llm":
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="The secondary planning model must be an LLM.",
                )

        # Build bot JSON
        bot_json = _build_bot_json_from_form_data(
            bot_data.name,
            bot_data.namespace,
            bot_data.shell_name,
            shell_namespace,
            ghost_name,
            model_ref_name,
            model_ref_namespace,
            secondary_model_name,
            secondary_model_namespace,
        )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Either 'json' (bot_json) or 'shell_name' must be provided",
        )

    new_bot = Kind(
        user_id=0,
        kind="Bot",
        name=bot_data.name,
        namespace=bot_data.namespace,
        json=bot_json,
        is_active=True,
    )
    db.add(new_bot)
    if owned_ghost is not None:
        db.flush([new_bot])
        owned_ghost.json = ghost_json_with_owner(owned_ghost.json, new_bot.id)
    db.commit()
    db.refresh(new_bot)

    return _bot_to_response(new_bot, db)


@router.put("/public-bots/{bot_id}", response_model=PublicBotResponse)
async def update_public_bot(
    bot_data: PublicBotUpdate,
    bot_id: int = Path(..., description="Bot ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Update a public bot (admin only).

    Supports two modes:
    1. Raw JSON mode: Provide bot_json directly. All referenced resources must be public.
    2. Form data mode: Provide shell_name, system_prompt, mcp_servers, skills, agent_config.
       Ghost and Model will be auto-updated as public resources.
    """
    secondary_model_updated = "secondary_model_name" in bot_data.model_fields_set
    bot = (
        db.query(Kind)
        .filter(Kind.id == bot_id, Kind.user_id == 0, Kind.kind == "Bot")
        .with_for_update()
        .first()
    )
    if not bot:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public bot with id {bot_id} not found",
        )

    # Check name uniqueness if being changed
    previous_ghost = ghost_reference(bot.json)
    new_name = bot_data.name if bot_data.name else bot.name
    new_namespace = bot_data.namespace if bot_data.namespace else bot.namespace

    if bot_data.name and bot_data.name != bot.name:
        existing_bot = (
            db.query(Kind)
            .filter(
                Kind.user_id == 0,
                Kind.kind == "Bot",
                Kind.name == bot_data.name,
                Kind.namespace == new_namespace,
            )
            .first()
        )
        if existing_bot:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Public bot '{bot_data.name}' already exists in namespace '{new_namespace}'",
            )

    # Determine which mode to use
    if bot_data.bot_json:
        bot.json, _ = _prepare_raw_public_bot(
            db, bot_data.bot_json, bot_data.default_knowledge_base_refs, bot.id
        )
    elif (
        bot_data.shell_name is not None
        or bot_data.system_prompt is not None
        or bot_data.mcp_servers is not None
        or bot_data.skills is not None
        or bot_data.skill_refs is not None
        or bot_data.preload_skills is not None
        or bot_data.preload_skill_refs is not None
        or bot_data.agent_config is not None
        or secondary_model_updated
        or bot_data.default_knowledge_base_refs is not None
    ):
        # Form data mode - auto-update Ghost and optionally Model
        logger.info(f"Updating public bot '{new_name}' in form data mode")

        # Get current bot spec
        current_spec = bot.json.get("spec", {}) if bot.json else {}
        current_ghost_ref = current_spec.get("ghostRef", {})
        current_shell_ref = current_spec.get("shellRef", {})
        current_model_ref = current_spec.get("modelRef")
        current_secondary_model_ref = current_spec.get("secondaryModelRef")

        # Determine shell reference
        shell_name = (
            bot_data.shell_name
            if bot_data.shell_name
            else current_shell_ref.get("name")
        )
        shell_namespace = current_shell_ref.get("namespace", "default")

        if bot_data.shell_name:
            # Validate new shell exists as public resource
            shell = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Shell",
                    Kind.name == bot_data.shell_name,
                    Kind.is_active == True,
                )
                .first()
            )
            if not shell:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Shell '{bot_data.shell_name}' is not a public resource.",
                )
            shell_namespace = shell.namespace

        # Update Ghost if any ghost-related fields are provided
        ghost_name = current_ghost_ref.get("name")
        ghost_namespace = current_ghost_ref.get("namespace", "default")
        update_ghost = (
            bot_data.system_prompt is not None
            or bot_data.mcp_servers is not None
            or bot_data.skills is not None
            or bot_data.skill_refs is not None
            or bot_data.preload_skills is not None
            or bot_data.preload_skill_refs is not None
            or (not ghost_name and bool(bot_data.default_knowledge_base_refs))
        )
        refs = bot_data.default_knowledge_base_refs
        if update_ghost:
            existing_ghost = (
                lock_public_ghost(db, ghost_name, ghost_namespace)
                if ghost_name
                else None
            )
            if existing_ghost is not None and not existing_ghost.is_active:
                raise HTTPException(
                    status_code=409, detail="The referenced public Ghost is inactive."
                )

            if existing_ghost:
                ghost_crd = Ghost.model_validate(existing_ghost.json)
                if bot_data.system_prompt is not None:
                    ghost_crd.spec.systemPrompt = bot_data.system_prompt
                if bot_data.mcp_servers is not None:
                    ghost_crd.spec.mcpServers = bot_data.mcp_servers
                if bot_data.skills is not None:
                    ghost_crd.spec.skills = bot_data.skills
                if bot_data.skill_refs is not None:
                    ghost_crd.spec.skill_refs = (
                        _normalize_skill_refs(bot_data.skill_refs) or None
                    )
                if bot_data.preload_skills is not None:
                    ghost_crd.spec.preload_skills = bot_data.preload_skills
                if bot_data.preload_skill_refs is not None:
                    ghost_crd.spec.preload_skill_refs = (
                        _normalize_skill_refs(bot_data.preload_skill_refs) or None
                    )
                existing_refs = get_public_ghost_knowledge_refs(existing_ghost.json)
                validate_public_knowledge_bindings(
                    db, existing_refs if refs is None else refs
                )
                ghost_json = ghost_crd.model_dump()
                changed_bindings = refs is not None and refs != (existing_refs or [])
                if changed_bindings:
                    ghost_json["spec"]["defaultKnowledgeBaseRefs"] = refs
                if changed_bindings or ghost_owner_id(existing_ghost) is not None:
                    ghost_name = save_bot_ghost(
                        db, existing_ghost, ghost_json, bot.id
                    ).name
                else:
                    existing_ghost.json = ghost_json
            else:
                validate_public_knowledge_bindings(db, refs)
                ghost = _create_public_ghost(
                    db,
                    new_name,
                    new_namespace,
                    bot_data.system_prompt or "",
                    bot_data.mcp_servers or {},
                    bot_data.skills or [],
                    bot_data.skill_refs or {},
                    bot_data.preload_skills or [],
                    bot_data.preload_skill_refs or {},
                    refs,
                )
                ghost_name = ghost.name
                ghost_namespace = ghost.namespace
                ghost.json = ghost_json_with_owner(ghost.json, bot.id)

        # Determine model reference
        model_ref_name = current_model_ref.get("name") if current_model_ref else None
        model_ref_namespace = (
            current_model_ref.get("namespace", new_namespace)
            if current_model_ref
            else new_namespace
        )

        if bot_data.agent_config is not None:
            if _is_predefined_model(bot_data.agent_config):
                # Reference existing public model
                model_ref_name = bot_data.agent_config.get("bind_model")
                model_ref_namespace = bot_data.agent_config.get(
                    "bind_model_namespace", "default"
                )

                # Validate the referenced model exists as public
                model = (
                    db.query(Kind)
                    .filter(
                        Kind.user_id == 0,
                        Kind.kind == "Model",
                        Kind.name == model_ref_name,
                        Kind.namespace == model_ref_namespace,
                        Kind.is_active == True,
                    )
                    .first()
                )
                if not model:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Model '{model_ref_namespace}/{model_ref_name}' is not a public resource.",
                    )
            elif bot_data.agent_config:
                # Create or update custom model
                created_model = _create_public_model(
                    db, new_name, new_namespace, bot_data.agent_config
                )
                if created_model:
                    model_ref_name = created_model.name
                    model_ref_namespace = created_model.namespace
            else:
                # Empty agent_config means no model binding
                model_ref_name = None

        if secondary_model_updated:
            secondary_model_name = bot_data.secondary_model_name or None
            secondary_model_namespace = bot_data.secondary_model_namespace or "default"
        elif isinstance(current_secondary_model_ref, dict):
            secondary_model_name = current_secondary_model_ref.get("name")
            secondary_model_namespace = current_secondary_model_ref.get(
                "namespace", "default"
            )
        else:
            secondary_model_name = None
            secondary_model_namespace = "default"

        if secondary_model_name:
            secondary_model = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Model",
                    Kind.name == secondary_model_name,
                    Kind.namespace == secondary_model_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not secondary_model:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Model '{secondary_model_namespace}/{secondary_model_name}' is not a public resource.",
                )
            if _get_model_category_type(secondary_model) != "llm":
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="The secondary planning model must be an LLM.",
                )

        # Build updated bot JSON
        updated_json = _build_bot_json_from_form_data(
            new_name,
            new_namespace,
            shell_name,
            shell_namespace,
            ghost_name,
            model_ref_name,
            model_ref_namespace,
            secondary_model_name,
            secondary_model_namespace,
            ghost_namespace=ghost_namespace,
        )
        if not update_ghost:
            updated_json, _ = _apply_public_bot_knowledge_bindings(
                db, updated_json, refs, bot.id
            )
        bot.json = updated_json
        flag_modified(bot, "json")

    elif bot_data.is_active is True and not bot.is_active:
        bot.json, _ = _apply_public_bot_knowledge_bindings(db, bot.json, None, bot.id)

    # Update basic fields
    if bot_data.name is not None:
        bot.name = bot_data.name
    if bot_data.namespace is not None:
        bot.namespace = bot_data.namespace
    if bot_data.is_active is not None:
        bot.is_active = bot_data.is_active

    retire_bot_ghost(db, previous_ghost, bot.id, ghost_reference(bot.json))
    db.commit()
    db.refresh(bot)

    return _bot_to_response(bot, db)


@router.delete("/public-bots/{bot_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_public_bot(
    bot_id: int = Path(..., description="Bot ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Delete a public bot (admin only).
    Deletion is blocked if any public teams (active or inactive) reference this bot.
    """
    bot = (
        db.query(Kind)
        .filter(Kind.id == bot_id, Kind.user_id == 0, Kind.kind == "Bot")
        .with_for_update()
        .first()
    )
    if not bot:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public bot with id {bot_id} not found",
        )

    # Check if any public teams (active or inactive) reference this bot
    teams_using_bot = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Team",
        )
        .all()
    )

    referencing_teams = []
    for team in teams_using_bot:
        # Defensive validation: ensure team.json is a dict
        if not isinstance(team.json, dict):
            continue
        spec = team.json.get("spec", {})
        # Defensive validation: ensure spec is a dict
        if not isinstance(spec, dict):
            continue
        members = spec.get("members", [])
        # Defensive validation: ensure members is a list
        if not isinstance(members, list):
            continue
        for member in members:
            # Defensive validation: ensure member is a dict
            if not isinstance(member, dict):
                continue
            bot_ref = member.get("botRef")
            # Defensive validation: ensure botRef is a dict
            if not isinstance(bot_ref, dict):
                continue
            if (
                bot_ref.get("name") == bot.name
                and bot_ref.get("namespace", "default") == bot.namespace
            ):
                referencing_teams.append(team.name)
                break

    if referencing_teams:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot delete bot '{bot.name}' because it is referenced by public teams: {', '.join(referencing_teams)}",
        )

    retire_bot_ghost(db, ghost_reference(bot.json), bot.id)
    db.delete(bot)
    db.commit()

    return None
