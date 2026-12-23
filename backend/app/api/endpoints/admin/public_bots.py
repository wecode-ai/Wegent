# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin public bot management endpoints."""

import logging
from typing import Optional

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
from app.schemas.kind import Ghost, Model, SkillRefMeta, resolve_model_category
from app.services.adapters.shell_utils import get_shell_info_by_name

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
    Validate that all resources referenced by the bot (Ghost, Shell, Model) are public.

    Returns:
        (is_valid, error_message)
    """
    # Defensive type checking
    if not isinstance(bot_json, dict):
        return (False, "Invalid bot JSON: must be an object")

    spec = bot_json.get("spec", {})
    if not isinstance(spec, dict):
        return (False, "Invalid bot JSON: 'spec' must be an object")

    # Validate ghostRef
    ghost_ref = spec.get("ghostRef", {})
    if ghost_ref and not isinstance(ghost_ref, dict):
        return (False, "Invalid bot JSON: 'spec.ghostRef' must be an object")
    if isinstance(ghost_ref, dict):
        ghost_name = ghost_ref.get("name")
        ghost_namespace = ghost_ref.get("namespace", "default")
        if ghost_name and isinstance(ghost_name, str):
            ghost = (
                db.query(Kind)
                .filter(
                    Kind.user_id == 0,
                    Kind.kind == "Ghost",
                    Kind.name == ghost_name,
                    Kind.namespace == ghost_namespace,
                    Kind.is_active == True,
                )
                .first()
            )
            if not ghost:
                return (
                    False,
                    f"Ghost '{ghost_namespace}/{ghost_name}' is not a public resource. Please create it as a public ghost first.",
                )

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


def _build_bot_json_from_form_data(
    bot_name: str,
    namespace: str,
    shell_name: str,
    shell_namespace: str,
    ghost_name: str,
    model_ref_name: Optional[str],
    model_ref_namespace: str,
    secondary_model_name: Optional[str] = None,
    secondary_model_namespace: str = "default",
) -> dict:
    """Build Bot CRD JSON from form data."""
    bot_spec = {
        "ghostRef": {"name": ghost_name, "namespace": namespace},
        "shellRef": {"name": shell_name, "namespace": shell_namespace},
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
