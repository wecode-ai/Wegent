# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Unified task request builder for execution.

Builds ExecutionRequest from database models with full CRD resolution.
This module consolidates the logic from the former ChatConfigBuilder,
providing complete Bot, Model, Ghost, Shell, and Skill resolution.
"""

import json
import logging
from functools import cache, partial
from typing import TYPE_CHECKING, Any, Callable, List, Optional, Union

from pydantic import BaseModel, ValidationError
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.constants import CLIENT_ORIGIN_WEWORK
from app.models.project import Project
from app.models.subtask import Subtask
from app.models.task import TaskResource
from app.schemas.kind import Bot, Ghost, Shell
from app.schemas.kind import Skill as SkillCRD
from app.schemas.kind import Team, TeamMember
from app.schemas.project import ProjectConfig
from app.services.auth import create_skill_identity_token
from app.services.execution.git_credentials import (
    build_execution_git_user_info,
    classify_git_auth_transport,
    extract_git_domain,
)
from app.services.execution.provider_guidance import (
    apply_provider_configuration_guidance,
    build_provider_configuration_prompt,
)
from app.services.execution.skill_generation import (
    apply_skill_generation_to_skills,
)
from app.services.execution.skill_mcp import extract_skill_mcp_servers
from app.services.execution_permission_scope import execution_resource_scope
from app.services.ghost_capabilities import (
    MergedGhostCapabilities,
    load_ghost_chain,
    merge_ghost_capabilities,
)
from app.services.mcp_provider_registry import (
    get_mcp_service_by_skill_name,
    list_mcp_providers,
)
from app.services.readers import KindType, kindReader
from app.services.skill_binding_service import (
    SkillBindingContext,
    skill_binding_service,
)
from app.services.skill_resolution import (
    build_skill_ref_meta,
    find_skill_by_name,
    find_skill_by_ref,
    get_runtime_skill_shells,
)
from app.services.user_mcp_oauth import is_secure_mcp_url, user_mcp_oauth_service
from app.services.user_mcp_service import MCP_AUTH_MODE_OAUTH, user_mcp_service
from app.stores.tasks import subtask_store, task_store
from shared.models import ExecutionRequest
from shared.models.db import Kind, User

if TYPE_CHECKING:  # The connector services import this module's dependencies.
    from app.services.connector_apps import ConnectorApp

LoadConnectorAvailability = Callable[
    [], tuple[list["ConnectorApp"], list["ConnectorApp"]]
]

logger = logging.getLogger(__name__)
SELECTED_KB_PRELOAD_SKILL = "wegent-knowledge"
WEB_RUNTIME_GUIDANCE_MARKER = "<wegent_runtime_guidance>"
WEB_RUNTIME_GUIDANCE_CLOSE = "</wegent_runtime_guidance>"
SYSTEM_RESOURCE_USER_ID = 0
BOARD_WEGENT_TASK_SOURCES = {
    "project_automation",
}
BOARD_MCP_GUIDANCE = """
<wegent_board_runtime>
This execution is bound to a Wework board item. The injected
wegent-wework-space MCP is the source of truth for the board. Call
get_current_context before board operations; do not probe Backend routes,
read authentication files, or guess project/item identifiers. Use the MCP
tools to read, create, update, assign, comment, attach, and inspect deliveries.
</wegent_board_runtime>
""".strip()


def _normalize_provider_keyword_text(value: str) -> str:
    """Normalize provider keyword text for stable substring matching."""

    return "".join(value.casefold().split())


def _first_present_project_id(*values: Any) -> Optional[int]:
    """Return the first project id that is explicitly present, preserving 0."""

    for value in values:
        if value is None:
            continue
        return value
    return None


def _is_wework_standalone_chat_project(
    task: TaskResource,
    project_id: Optional[int],
) -> bool:
    """Return whether the task should use a standalone Wework chat workspace."""

    return (
        getattr(task, "client_origin", None) == CLIENT_ORIGIN_WEWORK and project_id == 0
    )


class TaskRequestBuilder:
    """Unified task request builder.

    Builds ExecutionRequest from database models with full CRD resolution.
    This class consolidates the logic from the former ChatConfigBuilder,
    providing complete Bot, Model, Ghost, Shell, and Skill resolution.

    Usage:
        builder = TaskRequestBuilder(db)
        request = builder.build(
            subtask=subtask,
            task=task,
            user=user,
            team=team,
            message=message,
            override_model_name="gpt-4",
            preload_skills=["skill1", "skill2"],
        )
    """

    def __init__(self, db: Session):
        """Initialize the task request builder.

        Args:
            db: Database session
        """
        self.db = db
        # Cache shell info by (user_id, namespace, shell_name)
        # to avoid repeated database queries while keeping per-shell isolation.
        self._cached_shell_info: dict[tuple[int, str, str], dict] = {}
        self._cached_ghost_chains: dict[
            tuple[int, str, str, bool], list[tuple[Kind, Ghost]]
        ] = {}
        self._cached_ghost_capabilities: dict[
            tuple[int, str, str], MergedGhostCapabilities
        ] = {}

    def _get_bot_ghost_chain(
        self,
        bot: Kind,
        team: Kind,
        *,
        allow_invalid_base: bool = False,
    ) -> list[tuple[Kind, Ghost]]:
        """Return base Ghost first and the bot's own Ghost last."""
        bot_crd = Bot.model_validate(bot.json)
        ghost_ref = bot_crd.spec.ghostRef
        cache_key = (
            team.user_id,
            ghost_ref.namespace,
            ghost_ref.name,
            allow_invalid_base,
        )
        ghost_cache = getattr(self, "_cached_ghost_chains", None)
        if ghost_cache is None:
            ghost_cache = {}
            self._cached_ghost_chains = ghost_cache
        cached = ghost_cache.get(cache_key)
        if cached is not None:
            return cached

        chain = load_ghost_chain(
            self.db,
            owner_user_id=team.user_id,
            ghost_ref=ghost_ref,
            allow_invalid_base=allow_invalid_base,
        )
        ghost_cache[cache_key] = chain
        return chain

    def _get_bot_ghost_capabilities(
        self,
        bot: Kind,
        team: Kind,
    ) -> MergedGhostCapabilities:
        bot_crd = Bot.model_validate(bot.json)
        ghost_ref = bot_crd.spec.ghostRef
        cache_key = (team.user_id, ghost_ref.namespace, ghost_ref.name)
        capability_cache = getattr(self, "_cached_ghost_capabilities", None)
        if capability_cache is None:
            capability_cache = {}
            self._cached_ghost_capabilities = capability_cache
        cached = capability_cache.get(cache_key)
        if cached is not None:
            return cached

        merged = merge_ghost_capabilities(self._get_bot_ghost_chain(bot, team))
        capability_cache[cache_key] = merged
        return merged

    def build(
        self,
        subtask: Subtask,
        task: TaskResource,
        user: User,
        team: Kind,
        message: Union[str, list],
        *,
        # Feature toggles
        enable_tools: bool = True,
        enable_web_search: bool = False,
        enable_clarification: bool = False,
        enable_deep_thinking: bool = True,
        # Skill configuration
        skill_names: Optional[List[str]] = None,
        preload_skills: Optional[List[str]] = None,
        user_selected_skills: Optional[List[str]] = None,
        # Knowledge base
        knowledge_base_ids: Optional[List[int]] = None,
        document_ids: Optional[List[int]] = None,
        is_user_selected_kb: bool = True,
        # Session
        history_limit: Optional[int] = None,
        new_session: bool = False,
        allow_new_session_fallback: bool = False,
        previous_bot_id: Optional[int] = None,
        attachments: Optional[List[dict]] = None,
        # Subscription
        is_subscription: bool = False,
        system_mcp_config: Optional[dict] = None,
        include_wework_space_mcp: bool = False,
        # Tracing
        trace_context: Optional[dict] = None,
        # Model override (from ChatConfigBuilder)
        override_model_name: Optional[str] = None,
        force_override: bool = False,
        runtime_model_config: Optional[dict[str, Any]] = None,
        use_secondary_model_for_generation_chat: Optional[bool] = None,
        team_member_prompt: Optional[str] = None,
        web_runtime_guidance: bool = False,
        include_runner_policies: bool = False,
        user_generation: Optional[dict[str, Any]] = None,
    ) -> ExecutionRequest:
        """Build ExecutionRequest from database models.

        Args:
            subtask: The subtask to execute
            task: The parent task
            user: The user who initiated the task
            team: The team (agent) configuration
            message: The user message/prompt
            enable_tools: Whether to enable tool usage
            enable_web_search: Whether to enable web search
            enable_clarification: Whether to enable clarification mode
            enable_deep_thinking: Whether to enable deep thinking mode
            skill_names: List of skill names to load (deprecated, use preload_skills)
            preload_skills: List of skills to preload into system prompt
            user_selected_skills: List of user-selected skills
            knowledge_base_ids: List of knowledge base IDs
            document_ids: List of document IDs
            is_user_selected_kb: Whether knowledge bases are user-selected
            history_limit: Maximum number of history messages
            new_session: Whether to start a new session
            allow_new_session_fallback: Whether an unproven continuation may
                start a new session; only selected continuation callers set it
            attachments: List of attachment dictionaries
            is_subscription: Whether this is a subscription task
            system_mcp_config: System MCP configuration
            include_wework_space_mcp: Whether to expose the Wework board MCP
            trace_context: OpenTelemetry trace context
            override_model_name: Optional model name to override bot's model
            force_override: If True, override takes highest priority
            runtime_model_config: Optional already-resolved runtime model config
            use_secondary_model_for_generation_chat: Explicit override for whether
                video/image tasks should execute with the Bot's secondary text model.
                By default, direct video/image task modes retain the generation model,
                while Chat mode uses the secondary model.
            team_member_prompt: Optional additional prompt from team member
            web_runtime_guidance: Whether to inject Wegent web UI runtime guidance
            include_runner_policies: Return lead Bot routing for executor materialization

        Returns:
            ExecutionRequest ready for dispatch
        """
        include_wework_space_mcp = (
            include_wework_space_mcp or self._is_board_wegent_task(task)
        )
        # Parse team CRD
        team_crd = Team.model_validate(team.json)

        # Get bot for this subtask
        # In pipeline mode, subtask.bot_ids contains the specific bot for this stage
        # Otherwise, use the first bot from team members
        stage_member = None
        if team_crd.spec.collaborationModel == "pipeline":
            from app.services.adapters.pipeline_stage import (
                resolve_pipeline_stage_bot,
                validate_pipeline_team,
            )

            validate_pipeline_team(task, team)
            stage_member, bot = resolve_pipeline_stage_bot(
                self.db, task, team, team_crd
            )
            if subtask.bot_ids and bot.id != subtask.bot_ids[0]:
                raise ValueError("Pipeline stage Bot identity changed")
            team_member_prompt = stage_member.prompt
        else:
            bot = self._get_bot_for_subtask(subtask, team, team_crd)
        if not bot:
            raise ValueError(f"No bot found for team {team.name}")

        # Build workspace configuration first to get git_domain for user info matching
        workspace = self._build_workspace(task)

        # Extract git fields from workspace for executor compatibility
        # Executor's download_code() expects top-level git_url, branch_name, etc.
        git_url = None
        git_domain = None
        git_repo = None
        git_repo_id = None
        branch_name = None
        if workspace and workspace.get("repository"):
            repo = workspace["repository"]
            git_url = repo.get("gitUrl")
            git_domain = repo.get("gitDomain") or extract_git_domain(git_url)
            git_repo = repo.get("gitRepo")
            git_repo_id = repo.get("gitRepoId")
            branch_name = repo.get("branchName") or workspace.get("branch")

        project_workspace = workspace.get("project") or {}

        # Build user info with git_domain to match correct git account
        user_info = self._build_user_info(user, git_domain)
        git_auth_transport = classify_git_auth_transport(user_info)

        # Get model config with full resolution (decryption, placeholder replacement)
        if use_secondary_model_for_generation_chat is None:
            use_secondary_model_for_generation_chat = (
                self._should_use_secondary_model_for_generation_chat(task)
            )
        model_resolution: dict[str, bool] = {}
        model_config = self._get_model_config(
            bot=bot,
            user_id=user.id,
            user_name=user.user_name,
            override_model_name=override_model_name,
            force_override=force_override,
            task_id=task.id,
            team_id=team.id,
            team_name=team.name,
            team_namespace=team.namespace,
            runtime_model_config=runtime_model_config,
            use_secondary_model_for_chat=use_secondary_model_for_generation_chat,
            resolution_meta=model_resolution,
        )

        # Get base system prompt from Ghost
        system_prompt = self._get_base_system_prompt(
            bot=bot, team=team, team_crd=team_crd, team_member_prompt=team_member_prompt
        )
        if include_wework_space_mcp:
            system_prompt = f"{system_prompt.rstrip()}\n\n{BOARD_MCP_GUIDANCE}"

        # Get skills for the bot (full resolution from Ghost)
        # Convert preload_skills to the format expected by _get_bot_skills
        effective_preload_skills = list(preload_skills or [])

        # When clarification mode is enabled, auto-inject the interactive skill.
        # This replaces the old prompt-injection approach with the MCP skill approach,
        # allowing the AI to use the interactive_form_question tool for interactive clarification forms.
        if enable_clarification:
            effective_preload_skills = self._inject_clarification_skill(
                effective_preload_skills
            )

        effective_preload_skills = self._inject_conditional_provider_skills(
            user=user,
            message=message,
            preload_skills=effective_preload_skills,
        )

        # Get subscription-manager skill as available (non-preloaded) skill
        # This provides preview_subscription and create_subscription MCP tools
        # but does NOT inject it into the system prompt - model loads it on demand
        extra_available_skills = self._inject_subscription_manager_skill(
            is_subscription=is_subscription,
        )
        binding_context = self._build_skill_binding_context(task=task, team=team)
        user_default_skill_refs = skill_binding_service.list_user_default_skill_refs(
            self.db,
            user.id,
            context=binding_context,
        )
        for skill_ref in user_default_skill_refs:
            if skill_ref.get("force_preload"):
                effective_preload_skills.append(skill_ref)
            else:
                extra_available_skills.append(skill_ref)

        user_preload_skills = None
        if effective_preload_skills:
            user_preload_skills = [
                {"name": s} if isinstance(s, str) else s
                for s in effective_preload_skills
            ]

        user_available_skills = None
        if extra_available_skills:
            user_available_skills = [
                {"name": s} if isinstance(s, str) else s for s in extra_available_skills
            ]

        load_connector_availability = cache(
            partial(self._load_connector_availability, user)
        )
        resolved_skills, resolved_preload_skills, resolved_user_selected, skill_refs = (
            self._get_bot_skills(
                bot=bot,
                team=team,
                user=user,
                user_id=user.id,
                user_preload_skills=user_preload_skills,
                user_available_skills=user_available_skills,
                load_connector_availability=load_connector_availability,
            )
        )
        apply_skill_generation_to_skills(
            resolved_skills=resolved_skills,
            team_user_id=team.user_id,
            generation=user_generation,
            prompt=message if isinstance(message, str) else None,
        )
        preload_skill_refs = {
            name: skill_refs[name]
            for name in resolved_preload_skills
            if name in skill_refs
        }

        # Build bot configuration
        bot_config = self._build_bot_config(
            team,
            team_crd,
            bot,
            user_id=user.id,
            user_name=user.user_name,
            task_id=task.id,
            override_model_name=override_model_name,
            force_override=force_override,
            runtime_model_config=(
                model_config
                if model_resolution.get("used_secondary_model")
                else runtime_model_config
            ),
            **({"include_runner_policies": True} if include_runner_policies else {}),
            **({"stage_member": stage_member} if stage_member else {}),
        )

        # Get collaboration model
        collaboration_model = team_crd.spec.collaborationModel or "solo"

        native_coordinate = (
            collaboration_model == "coordinate"
            and bot_config
            and bot_config[0].get("shell_type") in {"ClaudeCode", "Codex"}
        )
        leader_config = bot_config[0] if bot_config else {}
        leader_refs = leader_config.get("skill_refs") or {}
        configured_leader_skills = {
            name: (leader_refs.get(name) or {}).get("skill_id")
            for name in leader_config.get("skills") or []
        }
        self._merge_runtime_skills(
            bot_configs=bot_config[:1] if native_coordinate else bot_config,
            resolved_skills=resolved_skills,
            skill_refs=skill_refs,
            team=team,
        )
        self._attach_selected_connector_skill_servers(
            resolved_skills, resolved_preload_skills
        )

        # Generate task-scoped identities before finalizing MCP capabilities.
        auth_token = self._generate_auth_token(task, subtask, user)
        skill_identity_token = self._generate_skill_identity_token(task, subtask, user)
        chat_connector_modes = (
            self._connector_loading_modes(
                user, load_connector_availability=load_connector_availability
            )
            if auth_token and self._bot_uses_chat_shell(bot, user.id)
            else None
        )
        (
            connector_skills,
            connector_preload_skills,
            matched_lazy_connector_slugs,
        ) = self._connector_skill_configs(
            bot=bot,
            user=user,
            auth_token=auth_token,
            message=message,
            loading_modes=chat_connector_modes,
            excluded_slugs={
                skill["connector_slug"]
                for skill in resolved_skills
                if skill.get("connector_slug") and skill.get("mcpServers")
            },
        )
        if connector_skills:
            resolved_skills = [*resolved_skills, *connector_skills]
            for skill_name in connector_preload_skills:
                if skill_name not in resolved_preload_skills:
                    resolved_preload_skills.append(skill_name)
                if skill_name not in resolved_user_selected:
                    resolved_user_selected.append(skill_name)
            logger.info(
                "[TaskRequestBuilder] Added %d lazy connector skill(s): %s; preloaded=%s",
                len(connector_skills),
                [skill["name"] for skill in connector_skills],
                connector_preload_skills,
            )

        # Coding shells read MCP servers from the Bot config, so authorized
        # connector apps are attached there unless a device executor already
        # exposes its local ``wegent_apps`` proxy.
        has_local_device = bool(
            self._extract_task_device_id(task)
            or (workspace.get("project") or {}).get("device_id")
        )

        managed_mcp_config: dict[str, dict] = {}
        if include_wework_space_mcp:
            from app.mcp_server.server import get_mcp_wework_space_config

            managed_mcp_config = get_mcp_wework_space_config(
                settings.WEGENT_BACKEND_PUBLIC_URL.rstrip("/"), auth_token
            )
            if bot_config:
                managed_bot_servers = [
                    {"name": name, **config}
                    for name, config in managed_mcp_config.items()
                ]
                managed_names = {server["name"] for server in managed_bot_servers}
                existing_bot_servers = bot_config[0].get("mcp_servers", []) or []
                bot_config[0]["mcp_servers"] = [
                    server
                    for server in existing_bot_servers
                    if server.get("name") not in managed_names
                ] + managed_bot_servers

        # Bind each coding Bot to its own resolved MCP definitions.
        if bot_config:
            shell_type = bot_config[0].get("shell_type", "")
            if shell_type in {"ClaudeCode", "Codex"}:
                manual_codex_team = (
                    shell_type == "Codex"
                    and native_coordinate
                    and len(bot_config) > 1
                    and any(
                        config.get("capability_mode") != "follow_device"
                        for config in bot_config
                    )
                )
                if native_coordinate:
                    bot_config[0]["native_capability_scope"] = "bot"
                    for member in bot_config[1:]:
                        member_skills: list[dict] = []
                        member_refs: dict[str, dict] = {}
                        self._extend_resolved_skills_from_bot_configs(
                            bot_configs=[member],
                            resolved_skills=member_skills,
                            skill_refs=member_refs,
                            team=team,
                            user=user,
                            load_connector_availability=load_connector_availability,
                        )
                        self._sync_skill_refs_to_bot_configs([member], member_refs)
                        if manual_codex_team and not has_local_device:
                            self._attach_selected_connector_skill_servers(
                                [
                                    skill
                                    for skill in member_skills
                                    if "mcpServers" not in skill
                                ],
                                list(member_refs),
                            )
                        self._prepare_mcp_for_coding_executor(member, member_skills)
                if manual_codex_team and not has_local_device:
                    self._attach_selected_connector_skill_servers(
                        [
                            skill
                            for skill in resolved_skills
                            if "mcpServers" not in skill
                            and configured_leader_skills.get(skill["name"])
                            in (None, skill.get("skill_id"))
                        ],
                        list(configured_leader_skills),
                    )
                self._prepare_mcp_for_coding_executor(bot_config[0], resolved_skills)
                if not has_local_device and not manual_codex_team:
                    self._attach_connector_mcp_for_coding_shell(
                        bot_config[0],
                        user=user,
                        auth_token=auth_token,
                        message=message,
                        load_connector_availability=load_connector_availability,
                    )

        # Build MCP servers configuration (with auto-injection for subscription tasks)
        mcp_servers = self._build_mcp_servers(
            bot,
            team,
            user=user,
            is_subscription=is_subscription,
            auth_token=auth_token,
            matched_lazy_connector_slugs=matched_lazy_connector_slugs,
            connector_loading_modes=chat_connector_modes,
        )
        if managed_mcp_config:
            managed_servers = []
            for name, config in managed_mcp_config.items():
                server = {"name": name, **config}
                headers = server.pop("headers", None)
                if headers:
                    # ExecutionRequest's established MCP contract uses
                    # ``auth``; OpenAI transport serializes it as
                    # ``server_auth`` for both Chat Shell and code shells.
                    server["auth"] = headers
                managed_servers.append(server)
            managed_names = {server["name"] for server in managed_servers}
            mcp_servers = [
                server
                for server in mcp_servers
                if server.get("name") not in managed_names
            ]
            mcp_servers.extend(managed_servers)

        # Determine if group chat
        is_group_chat = self._is_group_chat(task)

        # Auto-determine new_session for pipeline mode
        # In pipeline mode, new_session should be True when stage changes (different bot)
        # This ensures each pipeline stage has independent context
        if collaboration_model == "pipeline" and previous_bot_id is not None:
            current_bot_id = bot.id if bot else None
            if previous_bot_id != current_bot_id:
                new_session = True
                logger.info(
                    "[TaskRequestBuilder] Pipeline: stage changed "
                    "(previous_bot_id=%s, current_bot_id=%s), using new session",
                    previous_bot_id,
                    current_bot_id,
                )

        if web_runtime_guidance:
            project_workspace = workspace.get("project") or {}
            task_device_id = self._extract_task_device_id(
                task
            ) or project_workspace.get("device_id")
            device_type = self._get_device_type(user.id, task_device_id)
            shell_type = bot_config[0].get("shell_type", "") if bot_config else ""
            system_prompt = self._append_web_runtime_guidance(
                system_prompt,
                shell_type=shell_type,
                device_type=device_type,
                has_device_id=bool(task_device_id),
                execution_target_type=project_workspace.get("execution_target_type"),
                workspace_source=project_workspace.get("workspace_source"),
                workspace_path=project_workspace.get("project_workspace_path"),
            )
        request_project_id = _first_present_project_id(
            project_workspace.get("project_id"), task.project_id
        )
        resolved_bot_name = getattr(bot, "name", "") or (
            bot_config[0].get("name", "") if bot_config else ""
        )
        resolved_bot_namespace = getattr(bot, "namespace", None) or "default"
        fork_runtime = self._extract_task_fork_runtime(task)
        fork_sessions = self._extract_inherited_sessions(fork_runtime)
        inherited_sessions, legacy_session_bindings = self._build_session_context(
            task=task,
            user=user,
            bot_configs=bot_config,
            fork_sessions=fork_sessions,
            executor_deleted=getattr(subtask, "executor_deleted_at", False),
            new_session=new_session,
            is_subscription=is_subscription,
        )
        legacy_session_fallback = self._should_start_new_session(
            allow_new_session_fallback=allow_new_session_fallback,
            new_session=new_session,
            task=task,
            user=user,
            bot_configs=bot_config,
            inherited_sessions=inherited_sessions,
            legacy_session_bindings=legacy_session_bindings,
        )
        if legacy_session_fallback:
            # The caller authorized a safe fresh-session fallback for this
            # continuation, which has no authenticated prior-session evidence.
            new_session = True

        execution_request = ExecutionRequest(
            task_id=task.id,
            task_title=task.json.get("spec", {}).get("title"),
            subtask_id=subtask.id,
            team_id=team.id,
            team_name=team.name,
            team_namespace=team.namespace,
            user=user_info,
            user_id=user.id,
            user_name=user.user_name,
            bot=bot_config,
            bot_name=resolved_bot_name,
            bot_namespace=resolved_bot_namespace,
            model_config=model_config,
            system_prompt=system_prompt,
            prompt=message,
            enable_tools=enable_tools,
            enable_web_search=enable_web_search,
            enable_clarification=enable_clarification,
            enable_deep_thinking=enable_deep_thinking,
            enable_tool_output_guard=self._is_tool_output_guard_enabled(user),
            skill_names=[s["name"] for s in resolved_skills],
            skill_configs=resolved_skills,
            preload_skills=resolved_preload_skills,
            user_selected_skills=user_selected_skills or resolved_user_selected,
            skill_refs=skill_refs,
            preload_skill_refs=preload_skill_refs,
            mcp_servers=mcp_servers,
            knowledge_base_ids=knowledge_base_ids,
            document_ids=document_ids,
            is_user_selected_kb=is_user_selected_kb,
            workspace=workspace,
            project_id=request_project_id,
            standalone_chat_workspace=_is_wework_standalone_chat_project(
                task, request_project_id
            ),
            workspace_source=project_workspace.get("workspace_source"),
            project_workspace_path=project_workspace.get("project_workspace_path"),
            execution_target_type=project_workspace.get("execution_target_type"),
            project_plugin_ids=self._project_plugin_ids(bot_config),
            # Git fields extracted from workspace for executor compatibility
            git_url=git_url,
            git_domain=git_domain,
            git_repo=git_repo,
            git_repo_id=git_repo_id,
            branch_name=branch_name,
            git_auth_transport=git_auth_transport,
            message_id=subtask.message_id,
            user_message_id=None,
            is_group_chat=is_group_chat,
            history_limit=history_limit,
            new_session=new_session,
            legacy_session_fallback=legacy_session_fallback,
            fork_runtime=fork_runtime,
            inherited_sessions=inherited_sessions,
            legacy_session_bindings=legacy_session_bindings,
            collaboration_model=collaboration_model,
            mode=collaboration_model,
            task_mode=self._derive_task_mode(task),
            auth_token=auth_token,
            skill_identity_token=skill_identity_token,
            backend_url=settings.BACKEND_INTERNAL_URL,
            attachments=attachments or [],
            is_subscription=is_subscription,
            system_mcp_config=system_mcp_config,
            task_data=self._build_request_task_data(user),
            trace_context=trace_context,
            executor_name=getattr(subtask, "executor_name", None),
            executor_namespace=getattr(subtask, "executor_namespace", None),
        )
        apply_provider_configuration_guidance(execution_request)
        logger.info(
            "[TaskRequestBuilder] Execution request attachment diagnostics: "
            "task_id=%s, subtask_id=%s, shell_type=%s, attachments=%d, "
            "attachment_ids=%s, has_auth_token=%s, backend_url_present=%s",
            execution_request.task_id,
            execution_request.subtask_id,
            bot_config[0].get("shell_type", "") if bot_config else "",
            len(execution_request.attachments),
            [attachment.get("id") for attachment in execution_request.attachments],
            bool(execution_request.auth_token),
            bool(execution_request.backend_url),
        )
        return execution_request

    @staticmethod
    def _project_plugin_ids(bot_configs: list[dict]) -> list[str]:
        plugin_ids: set[str] = set()
        for bot_config in bot_configs:
            plugins = bot_config.get("plugins")
            if not isinstance(plugins, list):
                continue
            for plugin in plugins:
                if not isinstance(plugin, dict):
                    continue
                plugin_id = plugin.get("id")
                if isinstance(plugin_id, str) and plugin_id.strip():
                    plugin_ids.add(plugin_id.strip())
        return sorted(plugin_ids)

    @staticmethod
    def _is_board_wegent_task(task: TaskResource) -> bool:
        """Identify a native Wegent Task created for one board execution."""

        task_json = task.json if isinstance(task.json, dict) else {}
        metadata = task_json.get("metadata")
        labels = metadata.get("labels") if isinstance(metadata, dict) else None
        if not isinstance(labels, dict):
            return False
        return bool(
            labels.get("source") in BOARD_WEGENT_TASK_SOURCES
            and labels.get("weworkSpaceProjectId")
            and labels.get("weworkSpaceTaskId")
        )

    @staticmethod
    def _extract_task_fork_runtime(task: TaskResource) -> dict[str, Any] | None:
        task_json = task.json if isinstance(task.json, dict) else {}
        spec = task_json.get("spec") if isinstance(task_json.get("spec"), dict) else {}
        fork = spec.get("fork") if isinstance(spec.get("fork"), dict) else {}
        runtime = fork.get("runtime")
        return runtime if isinstance(runtime, dict) else None

    @staticmethod
    def _extract_inherited_sessions(
        fork_runtime: dict[str, Any] | None,
    ) -> list[dict[str, Any]]:
        if not fork_runtime:
            return []
        sessions = fork_runtime.get("sessions")
        if not isinstance(sessions, list):
            return []
        return [session for session in sessions if isinstance(session, dict)]

    def _build_session_context(
        self,
        *,
        task: TaskResource,
        user: User,
        bot_configs: list[dict[str, Any]],
        fork_sessions: list[dict[str, Any]],
        executor_deleted: bool,
        new_session: bool,
        is_subscription: bool = False,
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        needs_bindings = (
            not new_session
            and task.user_id == user.id
            and any(
                config.get("shell_type") in {"Codex", "ClaudeCode"}
                for config in bot_configs
            )
        )
        persisted = []
        if executor_deleted or needs_bindings:
            if (
                is_subscription
                or getattr(task, "is_active", None) == TaskResource.STATE_SUBSCRIPTION
            ):
                persisted = self._merge_inherited_sessions(
                    subtask_store.list_recent_executor_sessions_by_task(
                        self.db,
                        task_id=task.id,
                        owner_user_id=user.id,
                        bot_ids=[
                            config["id"] for config in bot_configs if config.get("id")
                        ],
                    )
                )
            else:
                persisted = self._extract_persisted_sessions(
                    subtask_store.list_assistant_by_task(
                        self.db, task_id=task.id, owner_user_id=user.id
                    )
                )
        inherited = self._merge_inherited_sessions(
            fork_sessions, persisted if executor_deleted else []
        )
        bindings = (
            self._build_legacy_session_bindings(task, user, bot_configs, persisted)
            if needs_bindings
            else []
        )
        return inherited, bindings

    @staticmethod
    def _should_start_new_session(
        *,
        allow_new_session_fallback: bool,
        new_session: bool,
        task: TaskResource,
        user: User,
        bot_configs: list[dict[str, Any]],
        inherited_sessions: list[dict[str, Any]],
        legacy_session_bindings: list[dict[str, Any]],
    ) -> bool:
        """Whether an unproven owner continuation may start a fresh session."""

        return (
            allow_new_session_fallback
            and not new_session
            and task.user_id == user.id
            and any(
                config.get("shell_type") in {"Codex", "ClaudeCode"}
                for config in bot_configs
            )
            and not inherited_sessions
            and not legacy_session_bindings
        )

    @staticmethod
    def _build_legacy_session_bindings(
        task: TaskResource,
        user: User,
        bot_configs: list[dict[str, Any]],
        persisted_sessions: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        if task.user_id != user.id:
            return []
        engines = {
            "Codex": ("codex", "threadId"),
            "ClaudeCode": ("claudecode", "sessionId"),
        }
        allowed = {
            (str(config.get("id")), engines[config["shell_type"]][0]): engines[
                config["shell_type"]
            ][1]
            for config in bot_configs
            if config.get("shell_type") in engines
            and str(config.get("id", "")).isascii()
            and str(config.get("id", "")).isdigit()
            and int(config["id"]) > 0
        }
        bindings = []
        # Owner filtering cannot authenticate historical writes retroactively.
        for session in persisted_sessions:
            engine = str(session.get("agent", "")).replace(" ", "").lower()
            key = allowed.get((str(session.get("botId")), engine))
            session_id = session.get(key) if key else None
            if (
                not isinstance(session_id, str)
                or not session_id
                or not all(
                    char.isascii() and (char.isalnum() or char in "-_")
                    for char in session_id
                )
            ):
                continue
            bindings.append({**session, "task_id": task.id, "user_id": user.id})
        return bindings

    @staticmethod
    def _extract_persisted_sessions(subtasks: list[Any]) -> list[dict[str, Any]]:
        """Extract the latest successful session for each bot and engine.

        Subscriptions can accumulate many successful sessions while reusing one
        task. Returning one session globally loses older sessions for other
        bots when a newer session belongs to a different bot, so retain the
        newest session per bot and engine identity.
        """
        latest_by_identity: dict[tuple[str, str], dict[str, Any]] = {}
        for subtask in reversed(subtasks):
            status = getattr(subtask, "status", None)
            if status is not None and status != "COMPLETED":
                continue
            result = getattr(subtask, "result", None)
            if not isinstance(result, dict):
                continue
            session = TaskRequestBuilder._normalize_executor_session(
                result.get("executor_session")
            )
            if session:
                identity = (
                    str(session.get("botId") or ""),
                    str(session.get("agent") or "").replace(" ", "").lower(),
                )
                latest_by_identity.setdefault(identity, session)
        return list(latest_by_identity.values())

    @staticmethod
    def _normalize_executor_session(session: Any) -> dict[str, Any] | None:
        if not isinstance(session, dict):
            return None
        agent = session.get("agent")
        session_id = session.get("sessionId") or session.get("session_id")
        thread_id = session.get("threadId") or session.get("thread_id")
        if not agent or not (session_id or thread_id):
            return None

        normalized: dict[str, Any] = {"agent": str(agent)}
        if session_id:
            normalized["sessionId"] = str(session_id)
        if thread_id:
            normalized["threadId"] = str(thread_id)
        bot_id = session.get("botId", session.get("bot_id"))
        if bot_id is not None:
            normalized["botId"] = bot_id
        return normalized

    @staticmethod
    def _merge_inherited_sessions(
        *session_groups: list[dict[str, Any]],
    ) -> list[dict[str, Any]]:
        merged: list[dict[str, Any]] = []
        seen: set[tuple[str, str, str, str]] = set()
        for sessions in session_groups:
            for session in sessions:
                normalized = TaskRequestBuilder._normalize_executor_session(session)
                if not normalized:
                    continue
                identity = (
                    str(normalized.get("agent") or ""),
                    str(normalized.get("botId") or ""),
                    str(normalized.get("sessionId") or ""),
                    str(normalized.get("threadId") or ""),
                )
                if identity in seen:
                    continue
                seen.add(identity)
                merged.append(normalized)
        return merged

    def resolve_request_preload_skills(
        self,
        *,
        request: ExecutionRequest,
        bot: Kind,
        team: Kind,
        user: User,
    ) -> ExecutionRequest:
        """Resolve request-level preload skills into full skill and MCP config.

        This is used when downstream context processing adds preload skills after the
        initial build phase, such as selected knowledge bases that must turn into a
        concrete public skill with coding-executor MCP wiring.
        """
        requested_skill_names = []
        for skill_name in [
            *(request.preload_skills or []),
            *(request.user_selected_skills or []),
        ]:
            if isinstance(skill_name, str) and skill_name not in requested_skill_names:
                requested_skill_names.append(skill_name)

        if not requested_skill_names:
            return request

        existing_skill_names = {
            skill_name
            for skill_name in (request.skill_names or [])
            if isinstance(skill_name, str)
        }
        missing_skill_names = [
            skill_name
            for skill_name in requested_skill_names
            if skill_name not in existing_skill_names
        ]
        if not missing_skill_names:
            apply_provider_configuration_guidance(request)
            return request

        if not request.task_data:
            request.task_data = self._build_request_task_data(user)

        user_preload_skills = []
        for skill_name in requested_skill_names:
            skill_ref = (request.skill_refs or {}).get(skill_name, {})
            explicit_ref = {
                "name": skill_name,
                "namespace": skill_ref.get("namespace", "default"),
                "is_public": skill_ref.get("is_public", False),
            }
            if skill_ref.get("skill_id") is not None:
                explicit_ref["skill_id"] = skill_ref["skill_id"]

            if get_mcp_service_by_skill_name(skill_name):
                explicit_ref["namespace"] = "default"
                explicit_ref["is_public"] = True

            if skill_name == SELECTED_KB_PRELOAD_SKILL and request.knowledge_base_ids:
                explicit_ref["namespace"] = "default"
                explicit_ref["is_public"] = True

            user_preload_skills.append(explicit_ref)

        (
            resolved_skills,
            resolved_preload_skills,
            resolved_user_selected,
            skill_refs,
        ) = self._get_bot_skills(
            bot=bot,
            team=team,
            user=user,
            user_id=user.id,
            user_preload_skills=user_preload_skills,
        )

        self._merge_runtime_skills(
            bot_configs=(
                request.bot[:1]
                if request.bot
                and request.collaboration_model == "coordinate"
                and request.bot[0].get("shell_type") in {"ClaudeCode", "Codex"}
                else request.bot
            ),
            resolved_skills=resolved_skills,
            skill_refs=skill_refs,
            team=team,
        )
        self._attach_selected_connector_skill_servers(
            resolved_skills, resolved_preload_skills
        )

        preload_skill_refs = {
            name: skill_refs[name]
            for name in resolved_preload_skills
            if name in skill_refs
        }

        request.skill_configs = resolved_skills
        request.skill_names = [skill["name"] for skill in resolved_skills]
        request.preload_skills = resolved_preload_skills
        request.user_selected_skills = resolved_user_selected
        request.skill_refs = skill_refs
        request.preload_skill_refs = preload_skill_refs
        apply_provider_configuration_guidance(request)

        if not request.bot:
            return request

        bot_config = request.bot[0]
        if (
            request.collaboration_model == "coordinate"
            and len(request.bot) > 1
            and bot_config.get("shell_type") == "Codex"
            and bot.json.get("spec", {}).get("ghostRef")
        ):
            latest = self._get_bot_ghost_capabilities(bot, team).exclusive_resources
            if latest:
                # Initial MCP grants are still present alongside the new Skills.
                bot_config["exclusive_resources"] = list(
                    dict.fromkeys([*bot_config.get("exclusive_resources", []), *latest])
                )
        existing_bot_skills = set(bot_config.get("skills", []))
        for skill_name in missing_skill_names:
            if skill_name not in existing_bot_skills:
                bot_config.setdefault("skills", []).append(skill_name)
                existing_bot_skills.add(skill_name)
        self._sync_skill_refs_to_bot_configs([bot_config], skill_refs)

        if bot_config.get("shell_type") in {"ClaudeCode", "Codex"}:
            new_skill_configs = [
                skill_config
                for skill_config in resolved_skills
                if skill_config.get("name") in missing_skill_names
            ]
            if new_skill_configs:
                self._prepare_mcp_for_coding_executor(bot_config, new_skill_configs)

        logger.info(
            "[TaskRequestBuilder] Resolved request preload skills: added=%s, total_skills=%s",
            missing_skill_names,
            request.skill_names,
        )

        return request

    def _build_skill_binding_context(
        self,
        *,
        task: TaskResource,
        team: Kind,
    ) -> SkillBindingContext:
        """Build runtime context for filtering user automatic Skill bindings."""
        return SkillBindingContext(
            mode=self._derive_task_mode(task),
            agent_id=team.id,
            project_id=getattr(task, "project_id", None),
            group_namespace=(team.namespace if team.namespace != "default" else None),
        )

    def _derive_task_mode(self, task: TaskResource) -> str:
        payload = task.json if isinstance(task.json, dict) else {}
        metadata = payload.get("metadata", {})
        labels = metadata.get("labels", {}) if isinstance(metadata, dict) else {}
        return str(labels.get("taskType") or labels.get("type") or "chat")

    def _should_use_secondary_model_for_generation_chat(
        self,
        task: TaskResource,
    ) -> bool:
        """Use a planning LLM only for generation Bots running in Chat mode."""
        return self._derive_task_mode(task).strip().lower() not in {"video", "image"}

    @staticmethod
    def _append_web_runtime_guidance(
        system_prompt: str,
        *,
        shell_type: str | None,
        device_type: str | None,
        has_device_id: bool,
        execution_target_type: str | None,
        workspace_source: str | None,
        workspace_path: str | None,
    ) -> str:
        """Append Wegent web UI runtime guidance to the system prompt."""
        if WEB_RUNTIME_GUIDANCE_MARKER in (system_prompt or ""):
            return system_prompt

        environment = TaskRequestBuilder._describe_web_runtime_environment(
            shell_type=shell_type,
            device_type=device_type,
            has_device_id=has_device_id,
            execution_target_type=execution_target_type,
        )
        workspace_details = []
        if workspace_source:
            workspace_details.append(f"- workspace source: {workspace_source}")
        if workspace_path:
            workspace_details.append(f"- workspace path: {workspace_path}")

        guidance_lines = [
            WEB_RUNTIME_GUIDANCE_MARKER,
            "This request was started from the Wegent web UI.",
            "Runtime environment:",
            f"- You are running in: {environment}.",
            *workspace_details,
            "",
            "User-facing file access:",
            "- Do not assume the user can access local paths, container paths, "
            "terminal sessions, or files you create directly.",
            "- For final user-facing deliverables, follow the runtime-provided "
            "artifact declaration or file-delivery instructions before your final "
            "response. Writing a file alone does not publish an artifact card.",
            "- After successful delivery, mention the filename and direct the user "
            "to its artifact card in the conversation to preview or download it. "
            "Do not claim a downloadable artifact is available if delivery failed "
            "or was not performed.",
            '- Use "View the task files" / "查看任务文件" only for browsing workspace '
            "files, such as source code or intermediate files, not as a substitute "
            "for delivering final user-facing files.",
            "- Keep paths in your answer as useful context when relevant, but do "
            "not present a runtime path as the only way for the user to get a file.",
            "",
            "Interaction rules:",
            "- Match Wegent's web interaction model instead of giving generic "
            "sandbox or local-terminal instructions.",
            "- If the task runs on a selected device, remember that generated "
            "files remain on that device; the artifact card provides access after "
            "successful declaration, without uploading file contents to Backend.",
            WEB_RUNTIME_GUIDANCE_CLOSE,
        ]
        guidance = "\n".join(guidance_lines)
        base_prompt = (system_prompt or "").rstrip()
        if not base_prompt:
            return guidance
        return f"{base_prompt}\n\n{guidance}"

    @staticmethod
    def _describe_web_runtime_environment(
        *,
        shell_type: str | None,
        device_type: str | None,
        has_device_id: bool,
        execution_target_type: str | None,
    ) -> str:
        """Build a concise execution environment label for web guidance."""
        if has_device_id:
            if device_type in {"local", "app"}:
                return "local device selected in Wegent"
            if device_type == "cloud":
                return "cloud device or remote sandbox selected in Wegent"
            return "selected Wegent device"

        if execution_target_type == "cloud":
            return "Wegent-managed cloud sandbox"
        if execution_target_type == "local":
            return "local device configured for this workspace project"

        if shell_type in {"ClaudeCode", "Agno", "Codex"}:
            return "Wegent-managed disposable execution sandbox"
        if shell_type == "Dify":
            return "external service configured by the selected bot"
        if shell_type == "Chat":
            return "Wegent web chat runtime"

        return "Wegent-managed execution runtime"

    @staticmethod
    def _extract_task_device_id(task: TaskResource) -> str | None:
        """Extract the selected device ID from task CRD JSON if present."""
        task_json = task.json if isinstance(task.json, dict) else {}
        spec = task_json.get("spec", {})
        if not isinstance(spec, dict):
            return None
        device_id = spec.get("device_id")
        if isinstance(device_id, str) and device_id.strip():
            return device_id.strip()
        return None

    def _get_device_type(self, user_id: int, device_id: str | None) -> str | None:
        """Resolve a Device CRD type without making request building depend on it."""
        if not device_id:
            return None

        try:
            from app.services.device.identity import owned_active_device

            device = owned_active_device(self.db, user_id, device_id)
        except Exception as e:
            logger.warning(
                "[TaskRequestBuilder] Failed to resolve device type for %s: %s",
                device_id,
                e,
            )
            return None

        device_json = device.json if device and isinstance(device.json, dict) else {}
        spec = device_json.get("spec", {}) if isinstance(device_json, dict) else {}
        device_type = spec.get("deviceType") if isinstance(spec, dict) else None
        return device_type if isinstance(device_type, str) else None

    # =========================================================================
    # Bot Resolution (from ChatConfigBuilder)
    # =========================================================================

    def _get_bot_for_subtask(
        self, subtask: Subtask, team: Kind, team_crd: Team
    ) -> Kind | None:
        """Get the bot for a specific subtask.

        In pipeline mode, subtask.bot_ids contains the specific bot for this stage.
        This method first tries to use the bot from subtask.bot_ids, then falls back
        to the first bot from team members.

        Args:
            subtask: The subtask to get bot for
            team: Team Kind object
            team_crd: Parsed Team CRD

        Returns:
            Bot Kind object or None if not found
        """
        # First, try to get bot from subtask.bot_ids (for pipeline mode)
        if subtask.bot_ids:
            bot_id = subtask.bot_ids[0]
            bot = (
                self.db.query(Kind)
                .filter(
                    Kind.id == bot_id,
                    Kind.kind == "Bot",
                    Kind.is_active,
                )
                .first()
            )
            if bot:
                logger.info(
                    "[TaskRequestBuilder] Using bot from subtask.bot_ids: "
                    "bot_id=%d, bot_name=%s",
                    bot_id,
                    bot.name,
                )
                return bot
            else:
                logger.warning(
                    "[TaskRequestBuilder] Bot not found for subtask.bot_ids[0]=%d, "
                    "falling back to first team member",
                    bot_id,
                )

        # Fallback to first bot from team members
        return self._get_first_bot(team, team_crd)

    def _get_first_bot(self, team: Kind, team_crd: Team) -> Kind | None:
        """Get the first bot from team members.

        Args:
            team: Team Kind object
            team_crd: Parsed Team CRD

        Returns:
            Bot Kind object or None if not found
        """
        if not team_crd.spec.members:
            logger.error("Team %s has no members", team.name)
            return None

        first_member = team_crd.spec.members[0]

        bot = kindReader.get_by_name_and_namespace(
            self.db,
            team.user_id,
            KindType.BOT,
            first_member.botRef.namespace,
            first_member.botRef.name,
        )

        if not bot:
            logger.error(
                "Bot not found: name=%s, namespace=%s",
                first_member.botRef.name,
                first_member.botRef.namespace,
            )

        return bot

    # =========================================================================
    # Model Configuration (from ChatConfigBuilder)
    # =========================================================================

    def _get_model_config(
        self,
        bot: Kind,
        user_id: int,
        user_name: str,
        override_model_name: str | None,
        force_override: bool,
        task_id: int,
        team_id: int,
        team_name: str = "",
        team_namespace: str | None = None,
        runtime_model_config: dict[str, Any] | None = None,
        use_secondary_model_for_chat: bool = False,
        resolution_meta: dict[str, bool] | None = None,
    ) -> dict[str, Any]:
        """Get model configuration for the bot.

        This method provides full model resolution including:
        - Database lookup for model configuration
        - Environment variable placeholder replacement
        - API key decryption
        - Custom placeholder replacement (user_id, task_id, etc.)
        - Secondary model config for video models

        Args:
            bot: Bot Kind object
            user_id: User ID
            user_name: User name for placeholder replacement
            override_model_name: Optional model name override
            force_override: Whether override takes priority
            task_id: Task ID for placeholder replacement
            team_id: Team ID for placeholder replacement
            team_name: Team (agent) name for identity header placeholder replacement
            team_namespace: Team (agent) namespace for identity header replacement
            runtime_model_config: Optional already-resolved runtime model config
            use_secondary_model_for_chat: Whether a video/image Chat agent should
                use its secondary text model.
            resolution_meta: Optional result metadata for the caller.

        Returns:
            Model configuration dictionary
        """
        if runtime_model_config:
            return dict(runtime_model_config)

        policy = (bot.json or {}).get("spec", {}).get("model_policy")
        if policy is not None:
            from app.schemas.runner_routing import ModelPolicy
            from app.services.runner_cloud_models import fixed_model_config
            from app.services.runner_routing import routing_error

            selected = ModelPolicy.model_validate(policy)
            if selected.mode != "fixed":
                raise routing_error(
                    "RUNNER_MODEL_REQUIRED", "Choose a model before running this agent"
                )
            return fixed_model_config(self.db, user_id, selected.model)

        from app.services.chat.config.model_resolver import (
            _process_model_config_placeholders,
            get_model_config_for_bot,
        )

        # Get base model config (extracts from DB and handles env placeholders + decryption)
        # Use user_id instead of team.user_id to support:
        # 1. Flow tasks where Flow owner may have different models than Team owner
        # 2. User's private models should be accessible based on the current user
        model_config = get_model_config_for_bot(
            self.db,
            bot,
            user_id,
            override_model_name=override_model_name,
            force_override=force_override,
        )

        # Build agent_config and task_data for placeholder replacement
        bot_spec = bot.json.get("spec", {}) if bot.json else {}
        agent_config = bot_spec.get("agent_config", {})
        user_info = {"id": user_id, "name": user_name}
        task_data = ExecutionRequest(
            task_id=task_id,
            team_id=team_id,
            team_name=team_name,
            team_namespace=team_namespace,
            user=user_info,
        )

        # Process all placeholders in model_config (api_key + default_headers)
        model_config = _process_model_config_placeholders(
            model_config=model_config,
            user_id=user_id,
            user_name=user_name,
            agent_config=agent_config,
            task_data=task_data,
        )

        model_type = str(model_config.get("modelType") or "llm").lower()
        # Generation Bots bind the generation model as modelRef. Chat orchestration
        # uses secondaryModelRef for reasoning and Skill invocation when configured.
        if model_type in ("video", "image"):
            secondary_model_config = self._get_secondary_model_config(
                bot=bot,
                user_id=user_id,
                user_name=user_name,
                task_id=task_id,
                team_id=team_id,
                team_name=team_name,
                team_namespace=team_namespace,
            )
            logger.info(
                "[TaskRequestBuilder] Generation model routing: "
                "task_id=%s, model_type=%s, use_secondary_model_for_chat=%s, "
                "has_secondary_model=%s",
                task_id,
                model_type,
                use_secondary_model_for_chat,
                secondary_model_config is not None,
            )
            if secondary_model_config:
                if (
                    str(secondary_model_config.get("modelType") or "llm").lower()
                    != "llm"
                ):
                    raise ValueError(
                        "The secondary model for a generation agent must be an LLM"
                    )
                if use_secondary_model_for_chat:
                    if resolution_meta is not None:
                        resolution_meta["used_secondary_model"] = True
                    return secondary_model_config

                # Tool execution retains the primary generation model and exposes
                # the secondary LLM to intent-analysis helpers.
                model_config["secondary_model_config"] = secondary_model_config
            elif use_secondary_model_for_chat:
                raise ValueError(
                    "A video/image Chat agent requires an LLM secondary model"
                )

        return model_config

    @execution_resource_scope()
    def _get_secondary_model_config(
        self,
        bot: Kind,
        user_id: int,
        user_name: str,
        task_id: int,
        team_id: int,
        team_name: str = "",
        team_namespace: str | None = None,
    ) -> dict[str, Any] | None:
        """Get secondary model configuration from bot's secondaryModelRef.

        Used for auxiliary tasks like intent analysis in video/image generation
        follow-up conversations.

        Args:
            bot: Bot Kind object
            user_id: User ID
            user_name: User name for placeholder replacement
            task_id: Task ID for placeholder replacement
            team_id: Team ID for placeholder replacement
            team_name: Team (agent) name for identity header placeholder replacement
            team_namespace: Team (agent) namespace for identity header replacement

        Returns:
            Secondary model configuration dictionary or None if not configured
        """
        from app.services.chat.config.model_resolver import (
            PublicModelAccessDeniedError,
            _extract_model_config,
            _find_model_with_namespace,
            _process_model_config_placeholders,
        )

        bot_crd = Bot.model_validate(bot.json)

        if not bot_crd.spec or not bot_crd.spec.secondaryModelRef:
            logger.debug(
                "[TaskRequestBuilder] No secondaryModelRef configured for bot=%s",
                bot.name,
            )
            return None

        secondary_model_ref = bot_crd.spec.secondaryModelRef
        model_name = secondary_model_ref.name

        # Find the secondary model
        try:
            model_kind, model_spec = _find_model_with_namespace(
                self.db, model_name, user_id
            )
        except PublicModelAccessDeniedError:
            # The bot's secondary model became whitelist-restricted after it was
            # configured. For this user it is unusable, so report it exactly like
            # a model that no longer exists and skip the auxiliary config.
            logger.warning(
                "[TaskRequestBuilder] Secondary model '%s' is restricted to "
                "whitelisted users for user_id=%s; treating it as not found",
                model_name,
                user_id,
            )
            return None

        if not model_spec:
            logger.warning(
                "[TaskRequestBuilder] Secondary model not found: name=%s",
                model_name,
            )
            return None

        # Extract and process model config
        secondary_config = _extract_model_config(model_spec)

        # Process placeholders
        bot_spec = bot.json.get("spec", {}) if bot.json else {}
        agent_config = bot_spec.get("agent_config", {})
        user_info = {"id": user_id, "name": user_name}
        task_data = ExecutionRequest(
            task_id=task_id,
            team_id=team_id,
            team_name=team_name,
            team_namespace=team_namespace,
            user=user_info,
        )

        secondary_config = _process_model_config_placeholders(
            model_config=secondary_config,
            user_id=user_id,
            user_name=user_name,
            agent_config=agent_config,
            task_data=task_data,
        )

        logger.info(
            "[TaskRequestBuilder] Resolved secondaryModelRef: model=%s",
            model_name,
        )

        return secondary_config

    # =========================================================================
    # System Prompt (from ChatConfigBuilder)
    # =========================================================================

    def _get_base_system_prompt(
        self,
        bot: Kind,
        team: Kind,
        team_crd: Team,
        team_member_prompt: str | None,
    ) -> str:
        """Get base system prompt for the bot (without enhancements).

        This method returns only the base system prompt from Ghost + team member prompt.
        Prompt enhancements (clarification, deep thinking, skills) are handled
        internally by chat_shell based on the enable_* flags.

        Args:
            bot: Bot Kind object
            team: Team Kind object
            team_crd: Parsed Team CRD
            team_member_prompt: Optional additional prompt from team member

        Returns:
            Base system prompt (Ghost prompt + team member prompt)
        """
        if team_member_prompt is None:
            team_member = self._find_team_member_for_bot(team_crd, bot)
            if team_member:
                team_member_prompt = team_member.prompt
                logger.debug(
                    "[TaskRequestBuilder] Found matching member prompt for bot=%s: %s",
                    bot.name,
                    team_member_prompt[:50] if team_member_prompt else None,
                )
            else:
                logger.warning(
                    "[TaskRequestBuilder] No team member matched bot=%s in team=%s",
                    bot.name,
                    team.name,
                )

        ghost_chain = self._get_bot_ghost_chain(bot, team)
        own_prompt = ghost_chain[-1][1].spec.systemPrompt.strip() if ghost_chain else ""
        prompts = [own_prompt] if own_prompt else []
        if team_member_prompt:
            prompts.append(team_member_prompt)
        combined = "\n\n".join(prompts)
        return f"<base_prompt>\n{combined}\n</base_prompt>" if combined else ""

    @staticmethod
    def _team_member_matches_bot(member: TeamMember, bot: Kind) -> bool:
        return (
            member.botRef.name == bot.name and member.botRef.namespace == bot.namespace
        )

    @classmethod
    def _find_team_member_for_bot(cls, team_crd: Team, bot: Kind) -> TeamMember | None:
        for member in team_crd.spec.members or []:
            if cls._team_member_matches_bot(member, bot):
                return member
        return None

    def _build_runtime_system_prompt(
        self, bot: Kind, user_id: int, team_member_prompt: str | None
    ) -> str:
        from app.services.chat.config.model_resolver import get_bot_system_prompt

        return get_bot_system_prompt(self.db, bot, user_id, team_member_prompt)

    # =========================================================================
    # Shell Type Resolution (from ChatConfigBuilder)
    # =========================================================================

    def _resolve_shell_type(self, bot: Kind, user_id: int) -> str:
        """Resolve shell_type from bot's shellRef.

        This method queries the Shell CRD to get the shell_type.
        It's called once per builder instance and the result is cached.

        Args:
            bot: Bot Kind object
            user_id: User ID for shell lookup

        Returns:
            Shell type string (e.g., "Chat", "ClaudeCode", "Agno")
        """
        shell_info = self._resolve_shell_info(bot, user_id)
        return shell_info["shell_type"]

    @execution_resource_scope()
    def _resolve_shell_info(self, bot: Kind, user_id: int) -> dict:
        """Resolve shell info from bot's shellRef.

        This method queries the Shell CRD to get shell_type and base_image.
        It's called once per builder instance and the result is cached.

        Search order:
        1. User's private shell (user_id == user_id, namespace == shell_ref.namespace)
        2. Group shell (any user_id, namespace == shell_ref.namespace) - for group scenarios
        3. Public shell (user_id == 0)

        Args:
            bot: Bot Kind object
            user_id: User ID for shell lookup

        Returns:
            dict: {"shell_type": str, "base_image": Optional[str]}
        """
        bot_crd = Bot.model_validate(bot.json)

        # Default values
        shell_type = "Chat"
        base_image = None

        if not (bot_crd.spec and bot_crd.spec.shellRef):
            return {
                "shell_type": shell_type,
                "base_image": base_image,
            }

        shell_ref = bot_crd.spec.shellRef
        cache_key = (user_id, shell_ref.namespace, shell_ref.name)

        # Return cached value if available
        cached = self._cached_shell_info.get(cache_key)
        if cached is not None:
            return cached

        from app.services.adapters.shell_utils import get_shell_by_name

        shell = get_shell_by_name(
            self.db,
            shell_ref.name,
            user_id,
            shell_ref.namespace,
        )
        if shell is None:
            raise ValueError(
                f"Shell reference '{shell_ref.namespace}/{shell_ref.name}' is unavailable"
            )

        # Extract shell_type and base_image from Shell CRD
        if shell and shell.json:
            shell_crd = Shell.model_validate(shell.json)
            if shell_crd.spec:
                if shell_crd.spec.shellType:
                    shell_type = shell_crd.spec.shellType
                base_image = shell_crd.spec.baseImage

        logger.debug(
            "[TaskRequestBuilder] Resolved shell_info for bot=%s (shell_ref=%s/%s): shell_type=%s, base_image=%s",
            bot_crd.metadata.name if bot_crd.metadata else "unknown",
            shell_ref.namespace,
            shell_ref.name,
            shell_type,
            base_image,
        )

        resolved_shell_info = {
            "shell_type": shell_type,
            "base_image": base_image,
        }
        self._cached_shell_info[cache_key] = resolved_shell_info
        return resolved_shell_info

    # =========================================================================
    # Skill Resolution (from ChatConfigBuilder)
    # =========================================================================

    def _get_bot_skills(
        self,
        bot: Kind,
        team: Kind,
        user: User,
        user_id: int,
        user_preload_skills: list | None = None,
        user_available_skills: list | None = None,
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> tuple[list[dict], list[str], list[str], dict[str, dict]]:
        """Get skills for the bot from Ghost, plus any additional skills from frontend.

        Returns tuple of:
        - List of skill metadata including tools configuration
        - List of resolved preload skill names (from Ghost CRD + user selected skills)
        - List of user-selected skill names (skills explicitly chosen by user for this message)
        - Dict mapping skill name to skill reference metadata (skill_id, namespace, is_public)

        The tools field contains tool declarations from SKILL.md frontmatter,
        which are used by SkillToolRegistry to dynamically create tool instances.

        Args:
            bot: Bot Kind object
            team: Team Kind object
            user_id: User ID for skill lookup
            user_preload_skills: Optional list of user-selected skills to preload.
                Each item can be a dict with {name, namespace, is_public} or a SkillRef object.
            user_available_skills: Optional list of skills to make available (but NOT preload).
                These skills appear in skill_names so the model can load them on demand,
                but they are NOT injected into the system prompt automatically.
                Each item can be a dict with {name, namespace, is_public}.

        Returns:
            Tuple of (skills, preload_skills, user_selected_skills, skill_refs)
        """
        from app.schemas.kind import Skill as SkillCRD

        bot_crd = Bot.model_validate(bot.json)
        logger.info(
            "[_get_bot_skills] Bot: name=%s, ghostRef=%s",
            bot.name,
            bot_crd.spec.ghostRef if bot_crd.spec else None,
        )

        if not bot_crd.spec or not bot_crd.spec.ghostRef:
            logger.warning(
                "[_get_bot_skills] Bot has no ghostRef, returning empty skills"
            )
            return [], [], [], {}

        ghost_chain = self._get_bot_ghost_chain(bot, team)
        if not ghost_chain:
            logger.warning(
                "[_get_bot_skills] Ghost not found: name=%s, namespace=%s",
                bot_crd.spec.ghostRef.name,
                bot_crd.spec.ghostRef.namespace,
            )
            return [], [], [], {}

        include_ghost_capabilities = bot_crd.spec.capability_mode != "follow_device"
        build_skill_data = partial(
            self._build_skill_data,
            user=user,
            load_connector_availability=(
                load_connector_availability
                or cache(partial(self._load_connector_availability, user))
            ),
        )
        merged = self._get_bot_ghost_capabilities(bot, team)
        logger.debug(
            "[_get_bot_skills] Merged Ghost capabilities: skills=%s, preload_skills=%s",
            merged.skills,
            merged.preload_skills,
        )

        # Initialize result containers
        skills: list[dict] = []
        preload_skills: list[str] = []
        user_selected_skills: list[str] = []
        existing_skill_names: set[str] = set()
        skill_refs: dict[str, dict] = {}

        # Build preload set from Ghost CRD
        ghost_preload_set = (
            set(merged.preload_skills) if include_ghost_capabilities else set()
        )

        # Process Ghost skills
        ghost_skill_refs = merged.skill_refs
        ghost_preload_skill_refs = merged.preload_skill_refs
        if include_ghost_capabilities and merged.skills:
            for skill_name in merged.skills:
                ghost_skill_ref = ghost_skill_refs.get(skill_name)
                if ghost_skill_ref:
                    skill = self._find_attached_skill_by_ref(
                        skill_name,
                        skill_id=ghost_skill_ref.skill_id,
                    )
                else:
                    skill = self._find_skill(skill_name, team)
                if skill:
                    skill_data = build_skill_data(skill)
                    skills.append(skill_data)
                    existing_skill_names.add(skill_name)

                    # The Ghost selects identity; the current Skill supplies its version.
                    skill_refs[skill_name] = build_skill_ref_meta(skill)

                    # Add to preload and user_selected if configured in Ghost
                    # All preloaded skills are treated as user-selected so the model
                    # receives the "prioritize this skill" notice in the system prompt
                    if skill_name in ghost_preload_set:
                        preload_skills.append(skill_name)
                        user_selected_skills.append(skill_name)
                        ghost_preload_ref = ghost_preload_skill_refs.get(skill_name)
                        if ghost_preload_ref:
                            preload_skill = (
                                skill
                                if ghost_preload_ref.skill_id == skill.id
                                else self._find_attached_skill_by_ref(
                                    skill_name, skill_id=ghost_preload_ref.skill_id
                                )
                            )
                            if preload_skill is None:
                                raise ValueError(
                                    f"Preloaded Skill not found: {skill_name}"
                                )
                            skill_refs[skill_name] = build_skill_ref_meta(preload_skill)
                            skills[-1] = build_skill_data(preload_skill)
                        logger.info(
                            "[_get_bot_skills] Skill '%s' added to preload and user_selected (from Ghost)",
                            skill_name,
                        )

        # Process user-selected skills from frontend
        if user_preload_skills:
            logger.info(
                "[_get_bot_skills] Processing %d user-selected skills: %s",
                len(user_preload_skills),
                user_preload_skills,
            )

            # Get team namespace for fallback skill lookup
            team_namespace = team.namespace if team.namespace else "default"

            for add_skill in user_preload_skills:
                # Handle both dict and Pydantic model (SkillRef)
                if isinstance(add_skill, BaseModel):
                    # Pydantic model - access attributes directly
                    skill_name = add_skill.name
                    skill_namespace = getattr(add_skill, "namespace", "default")
                    is_public = getattr(add_skill, "is_public", False)
                    skill_id = getattr(add_skill, "skill_id", None)
                else:
                    # Dict - use .get() method
                    skill_name = add_skill.get("name")
                    skill_namespace = add_skill.get("namespace", "default")
                    is_public = add_skill.get("is_public", False)
                    skill_id = add_skill.get("skill_id")

                # Check if already processed from Ghost skills
                if skill_name in existing_skill_names:
                    # Skill exists, just add to preload if not already there
                    if skill_name not in preload_skills:
                        preload_skills.append(skill_name)
                    # Always mark as user-selected since user explicitly chose it
                    if skill_name not in user_selected_skills:
                        user_selected_skills.append(skill_name)
                    # Explicit user selection should override same-name skill reference
                    resolved_selected_skill = self._find_skill_by_ref(
                        skill_name,
                        skill_namespace,
                        is_public,
                        user_id,
                        team_namespace=team_namespace,
                        skill_id=skill_id,
                    )
                    if resolved_selected_skill:
                        skill_refs[skill_name] = build_skill_ref_meta(
                            resolved_selected_skill
                        )
                        skills = [
                            (
                                build_skill_data(resolved_selected_skill)
                                if item["name"] == skill_name
                                else item
                            )
                            for item in skills
                        ]
                    logger.info(
                        "[_get_bot_skills] Skill '%s' added to preload and user_selected (user selected, already in Ghost)",
                        skill_name,
                    )
                    continue

                # Find and add new skill (with team_namespace fallback)
                skill = self._find_skill_by_ref(
                    skill_name,
                    skill_namespace,
                    is_public,
                    user_id,
                    team_namespace=team_namespace,
                    skill_id=skill_id,
                )
                if skill:
                    skill_data = build_skill_data(skill)
                    skills.append(skill_data)
                    existing_skill_names.add(skill_name)
                    preload_skills.append(skill_name)
                    user_selected_skills.append(skill_name)

                    # Build skill_refs entry for user-selected skill
                    skill_refs[skill_name] = build_skill_ref_meta(skill)

                    logger.info(
                        "[_get_bot_skills] Added user-selected skill '%s' to skills, preload, and user_selected",
                        skill_name,
                    )
                else:
                    logger.warning(
                        "[_get_bot_skills] User-selected skill not found: name=%s, namespace=%s, is_public=%s, team_namespace=%s",
                        skill_name,
                        skill_namespace,
                        is_public,
                        team_namespace,
                    )

        # Process user_available_skills: add to skills list but NOT to preload_skills
        # These skills are available for on-demand loading via load_skill tool
        if user_available_skills:
            team_namespace = team.namespace if team.namespace else "default"
            for avail_skill in user_available_skills:
                if isinstance(avail_skill, BaseModel):
                    skill_name = avail_skill.name
                    skill_namespace = getattr(avail_skill, "namespace", "default")
                    is_public = getattr(avail_skill, "is_public", False)
                    skill_id = getattr(avail_skill, "skill_id", None)
                else:
                    skill_name = avail_skill.get("name")
                    skill_namespace = avail_skill.get("namespace", "default")
                    is_public = avail_skill.get("is_public", False)
                    skill_id = avail_skill.get("skill_id")

                # Skip if already in skills list
                if skill_name in existing_skill_names:
                    logger.debug(
                        "[_get_bot_skills] Available skill '%s' already in skills list, skipping",
                        skill_name,
                    )
                    continue

                # Find and add skill to available list only (no preload)
                skill = self._find_skill_by_ref(
                    skill_name,
                    skill_namespace,
                    is_public,
                    user_id,
                    team_namespace=team_namespace,
                    skill_id=skill_id,
                )
                if skill:
                    skill_data = build_skill_data(skill)
                    skills.append(skill_data)
                    existing_skill_names.add(skill_name)
                    skill_refs[skill_name] = build_skill_ref_meta(skill)
                    logger.info(
                        "[_get_bot_skills] Added available skill '%s' (not preloaded)",
                        skill_name,
                    )
                else:
                    logger.warning(
                        "[_get_bot_skills] Available skill not found: name=%s, namespace=%s, is_public=%s",
                        skill_name,
                        skill_namespace,
                        is_public,
                    )

        logger.info(
            "[_get_bot_skills] Final result: preload_skills=%s, user_selected_skills=%s, total skills=%d, skill_refs=%s",
            preload_skills,
            user_selected_skills,
            len(skills),
            list(skill_refs.keys()),
        )
        return skills, preload_skills, user_selected_skills, skill_refs

    def _find_skill(self, skill_name: str, team: Kind) -> Kind | None:
        """Find skill by name.

        Search order:
        1. User's skill in default namespace (personal)
        2. ANY skill in team's namespace (group-level, from any user)
        3. Public skill (user_id=0)

        Args:
            skill_name: Skill name
            team: Team Kind object

        Returns:
            Skill Kind object or None if not found
        """
        return find_skill_by_name(
            self.db,
            skill_name=skill_name,
            owner_user_id=team.user_id,
            team_namespace=team.namespace or "default",
        )

    def _find_skill_by_ref(
        self,
        skill_name: str,
        namespace: str,
        is_public: bool,
        user_id: int,
        team_namespace: str | None = None,
        skill_id: int | None = None,
    ) -> Kind | None:
        """Find skill by name, namespace, and public flag.

        This method is used for additional skills from frontend where we have
        explicit namespace and is_public information.

        Search order for non-public skills:
        1. Current user's skill in specified namespace (personal)
        2. ANY user's skill in specified namespace (group-level, for group namespaces)
        3. ANY user's skill in team namespace (if different from specified namespace)
        4. Current user's skill in default namespace (fallback)

        Args:
            skill_name: Skill name
            namespace: Skill namespace
            is_public: Whether the skill is public (user_id=0)
            user_id: User ID for skill lookup
            team_namespace: Optional team namespace to search (for group-level skills)

        Returns:
            Skill Kind object or None if not found
        """
        return find_skill_by_ref(
            self.db,
            skill_name=skill_name,
            namespace=namespace,
            is_public=is_public,
            user_id=user_id,
            team_namespace=team_namespace,
            skill_id=skill_id,
        )

    def _find_attached_skill_by_ref(
        self,
        skill_name: str,
        *,
        skill_id: int,
    ) -> Kind | None:
        """Resolve an exact Skill dependency already validated on Agent save."""
        return (
            self.db.query(Kind)
            .filter(
                Kind.id == skill_id,
                Kind.kind == "Skill",
                Kind.name == skill_name,
                Kind.is_active == True,  # noqa: E712
            )
            .first()
        )

    @staticmethod
    def _build_request_task_data(user: User | None) -> dict[str, Any] | None:
        """Build runtime task data exposed to MCP placeholder substitution."""
        if not user:
            return None

        preferences = getattr(user, "preferences", None)
        user_mcps = user_mcp_service.get_enabled_decrypted_mcp_preferences(preferences)
        if not user_mcps:
            return None

        return {"user_mcps": user_mcps}

    @staticmethod
    def _is_tool_output_guard_enabled(user: User | None) -> bool:
        """Return whether source-level tool output truncation is enabled."""
        # The frontend toggle has been removed. Persisted user preferences are
        # intentionally ignored so tool-output guarding behaves consistently for
        # all users unless chat_shell disables it via deployment kill switch.
        return True

    def _build_skill_data(
        self,
        skill: Kind,
        *,
        user: User | None = None,
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> dict:
        """Build skill data dictionary from a Skill Kind object.

        Args:
            skill: Skill Kind object from database
            user: Optional user, reserved for future skill runtime expansion

        Returns:
            Dictionary containing skill metadata for chat configuration
        """
        skill_crd = SkillCRD.model_validate(skill.json)

        skill_data = {
            "name": skill_crd.metadata.name,
            "description": skill_crd.spec.description,
            "prompt": skill_crd.spec.prompt,
            "displayName": skill_crd.spec.displayName,
            "skill_id": skill.id,
            "skill_user_id": skill.user_id,
        }

        # Include optional fields if present
        runtime_shells = get_runtime_skill_shells(skill)
        if runtime_shells:
            skill_data["bindShells"] = runtime_shells
        if skill_crd.spec.config:
            skill_data["config"] = skill_crd.spec.config

        if skill_crd.spec.runtime:
            skill_data["runtime"] = skill_crd.spec.runtime.model_dump(exclude_none=True)

        if skill_crd.spec.mcpServers:
            skill_data["mcpServers"] = skill_crd.spec.mcpServers

        is_public_default_runtime_skill = (
            skill.user_id == 0 and skill_crd.metadata.namespace == "default"
        )
        runtime_service = (
            get_mcp_service_by_skill_name(skill_crd.metadata.name)
            if is_public_default_runtime_skill
            else None
        )
        if runtime_service:
            provider, service = runtime_service
            if service.get("connector_slug"):
                # Connector-managed services normally run through the
                # `wegent-connectors` bridge, but historical users may still
                # hold a personal Streamable HTTP URL (API key mode). Keep that
                # configuration working instead of forcing a re-authorization.
                configured_server = None
                connector_connected = False
                slug = str(service["connector_slug"])
                if user:
                    configured_server = user_mcp_service.get_enabled_mcp_server(
                        getattr(user, "preferences", None),
                        provider["provider_id"],
                        service["service_id"],
                    )
                user_id = getattr(user, "id", None)
                if user_id is not None:
                    from app.services.connector_builtin_apps import (
                        resolve_builtin_connector_slug,
                    )

                    available, pending = (
                        load_connector_availability()
                        if load_connector_availability is not None
                        else self._load_connector_availability(user)
                    )
                    slug = resolve_builtin_connector_slug(
                        self.db, slug, [*available, *pending]
                    )
                    connector_connected = any(app.slug == slug for app in available)
                skill_data["connector_slug"] = slug
                skill_data["connector_available"] = connector_connected
                # Once the connector app is authorized it owns the tool surface;
                # keeping both paths would expose every tool twice.
                if not configured_server or connector_connected:
                    skill_data.pop("mcpServers", None)
                elif user:
                    self._apply_user_mcp_oauth_header(
                        skill_data,
                        user=user,
                        provider_id=provider["provider_id"],
                        service=service,
                    )
            elif provider["configuration_mode"] == "user":
                configured_server = None
                if user:
                    configured_server = user_mcp_service.get_enabled_mcp_server(
                        getattr(user, "preferences", None),
                        provider["provider_id"],
                        service["service_id"],
                    )

                if not configured_server:
                    skill_data.pop("mcpServers", None)
                    skill_data["configuration_required"] = True
                    skill_data["prompt"] = build_provider_configuration_prompt(
                        provider, service
                    )
                elif user:
                    self._apply_user_mcp_oauth_header(
                        skill_data,
                        user=user,
                        provider_id=provider["provider_id"],
                        service=service,
                    )

        if skill_crd.spec.tools:
            skill_data["tools"] = [
                tool.model_dump(exclude_none=True) for tool in skill_crd.spec.tools
            ]

        if skill_crd.spec.provider:
            skill_data["provider"] = {
                "module": skill_crd.spec.provider.module,
                "class": skill_crd.spec.provider.class_name,
            }
            # For HTTP mode: include download URL for remote skill binary loading
            # Only for public skills (user_id=0) for security
            if skill.user_id == 0:
                base_url = settings.BACKEND_INTERNAL_URL.rstrip("/")
                skill_data["binary_download_url"] = (
                    f"{base_url}/api/internal/skills/{skill.id}/binary"
                )

        return skill_data

    def _apply_user_mcp_oauth_header(
        self,
        skill_data: dict[str, Any],
        *,
        user: User,
        provider_id: str,
        service: dict[str, Any],
    ) -> None:
        """Attach an OAuth bearer header to an OAuth-authorized provider MCP.

        Personal StreamableHttp URLs carry their own credential, so only the
        OAuth mode needs an injected Authorization header.
        """
        servers = skill_data.get("mcpServers")
        if not isinstance(servers, dict):
            return
        service_id = str(service.get("service_id") or "")
        server_name = str(service.get("server_name") or "")
        legacy_server_name = server_name.replace("_", "-")
        server = servers.get(server_name)
        if server is None:
            # Older public Skills used hyphenated provider server names. Keep
            # OAuth working while those deployed Skill assets are upgraded.
            server = servers.get(legacy_server_name)
        if not isinstance(server, dict):
            logger.warning(
                "[MCP-OAUTH] Provider MCP server not found for %s/%s: "
                "expected %s or %s",
                provider_id,
                service_id,
                server_name,
                legacy_server_name,
            )
            return

        if (
            user_mcp_service.get_service_auth_mode(
                getattr(user, "preferences", None), provider_id, service_id
            )
            != MCP_AUTH_MODE_OAUTH
        ):
            return

        config = user_mcp_service.get_provider_service_config(
            getattr(user, "preferences", None), provider_id, service_id
        )
        if not is_secure_mcp_url(str(config.get("url") or "")):
            logger.warning(
                "[MCP-OAUTH] Refusing to attach an OAuth bearer header over an "
                "insecure transport for %s/%s",
                provider_id,
                service_id,
            )
            return

        access_token = user_mcp_oauth_service.ensure_access_token_sync(
            self.db,
            user=user,
            provider_id=provider_id,
            service_id=service_id,
        )
        if not access_token:
            logger.warning(
                "[MCP-OAUTH] No usable access token for %s/%s; "
                "the provider skill will start unauthenticated",
                provider_id,
                service_id,
            )
            return

        logger.info(
            "[MCP-OAUTH] Attached bearer authorization for %s/%s",
            provider_id,
            service_id,
        )

        headers = dict(server.get("headers") or {})
        headers["Authorization"] = f"Bearer {access_token}"
        server["headers"] = headers

    # =========================================================================
    # Bot Configuration Building
    # =========================================================================

    def _build_bot_config(
        self,
        team: Kind,
        team_crd: Team,
        first_bot: Kind,
        user_id: int,
        override_model_name: str | None = None,
        force_override: bool = False,
        runtime_model_config: dict[str, Any] | None = None,
        user_name: str = "",
        task_id: int | None = None,
        stage_member: TeamMember | None = None,
        include_runner_policies: bool = False,
    ) -> list[dict]:
        """Build bot configuration list.

        Args:
            team: Team Kind object
            team_crd: Parsed Team CRD
            first_bot: First bot Kind object (already resolved)
            user_id: User ID for model resolution
            override_model_name: Optional model name override from task
            force_override: Whether override takes priority
            runtime_model_config: Optional already-resolved runtime model config
            user_name: Current user name for member model placeholders
            task_id: Current task ID for member model placeholders

        Returns:
            List of bot configuration dictionaries
        """
        from app.services.chat.config.model_resolver import (
            build_agent_config_for_bot,
            extract_and_process_model_config,
        )

        members = team_crd.spec.members or []
        collaboration_model = team_crd.spec.collaborationModel or "solo"
        codex_coordinate = collaboration_model == "coordinate" and (
            self._resolve_shell_info(first_bot, team.user_id)["shell_type"] == "Codex"
        )

        bot_members: list[tuple[Kind, TeamMember | None]] = []
        if collaboration_model == "pipeline":
            bot_members.append(
                (
                    first_bot,
                    stage_member or self._find_team_member_for_bot(team_crd, first_bot),
                )
            )
        else:
            for member in members:
                if self._team_member_matches_bot(member, first_bot):
                    bot = first_bot
                else:
                    bot = kindReader.get_by_name_and_namespace(
                        self.db,
                        team.user_id,
                        KindType.BOT,
                        member.botRef.namespace,
                        member.botRef.name,
                    )

                if bot:
                    bot_members.append((bot, member))

        bot_configs = []
        for bot, member in bot_members:
            bot_crd = Bot.model_validate(bot.json)
            bot_spec = bot_crd.spec

            # Get raw bot JSON for extra fields not in BotSpec schema
            bot_json = bot.json or {}
            bot_spec_json = bot_json.get("spec", {})

            # Get shell_type and base_image from Shell CRD
            shell_info = self._resolve_shell_info(bot, team.user_id)
            shell_type = shell_info["shell_type"]
            base_image = shell_info["base_image"]

            # Get ghost info for MCP servers and skills.
            ghost_mcp_servers = []
            ghost_skills = []
            ghost_skill_refs = {}
            ghost_plugins = []
            ghost_exclusive_resources = []
            ghost_preload_skills = []

            if bot_spec.ghostRef:
                if bot_spec.capability_mode == "follow_device":
                    try:
                        chain = self._get_bot_ghost_chain(
                            bot, team, allow_invalid_base=True
                        )
                    except ValueError:
                        logger.warning(
                            "Could not load Ghost resource declarations for follow-device bot=%s",
                            bot.name,
                        )
                    else:
                        ghost_exclusive_resources = list(
                            dict.fromkeys(
                                resource
                                for _, ghost in chain
                                for resource in ghost.spec.exclusive_resources
                            )
                        )
                else:
                    merged = self._get_bot_ghost_capabilities(bot, team)
                    ghost_exclusive_resources = merged.exclusive_resources
                    ghost_skill_refs = {
                        name: ref.model_dump()
                        for name, ref in merged.skill_refs.items()
                    }
                    ghost_mcp_servers = [
                        {"name": name, **config}
                        for name, config in merged.mcp_servers.items()
                    ]
                    ghost_skills = list(merged.skills)
                    ghost_plugins = list(merged.plugins)
                    ghost_preload_skills = list(merged.preload_skills)

            # Resolve agent_config from model binding
            if runtime_model_config:
                agent_config = self._build_runtime_agent_config(runtime_model_config)
            else:
                agent_config = build_agent_config_for_bot(
                    self.db,
                    bot,
                    user_id,
                    override_model_name=override_model_name,
                    force_override=force_override,
                )
                if (
                    codex_coordinate
                    and bot.id != first_bot.id
                    and agent_config.get("env")
                ):
                    member_model_config = extract_and_process_model_config(
                        model_spec={"modelConfig": agent_config},
                        user_id=user_id,
                        user_name=user_name,
                        agent_config=bot_spec_json.get("agent_config", {}),
                        task_data=ExecutionRequest(
                            task_id=task_id,
                            team_id=team.id,
                            team_name=team.name,
                            team_namespace=team.namespace,
                            user={"id": user_id, "name": user_name},
                        ),
                    )
                    agent_config = self._build_runtime_agent_config(
                        {**agent_config["env"], **member_model_config}
                    )

            bot_config = {
                "id": bot.id,
                "name": bot.name,
                "shell_type": shell_type,
                "agent_config": agent_config,
                "system_prompt": self._build_runtime_system_prompt(
                    bot,
                    team.user_id,
                    member.prompt if member else None,
                ),
                "mcp_servers": ghost_mcp_servers,
                "plugins": ghost_plugins,
                "exclusive_resources": ghost_exclusive_resources,
                "skills": ghost_skills,
                "skill_refs": ghost_skill_refs,
                "preload_skills": ghost_preload_skills if ghost_skills else [],
                "capability_mode": bot_spec.capability_mode,
                "role": member.role if member and member.role else "worker",
                "base_image": base_image,
            }
            if include_runner_policies and not bot_configs:
                # The coordinator resolves routing from the lead Bot on the selected executor.
                for key in ("execution_policy", "model_policy"):
                    policy = getattr(bot_spec, key)
                    if policy is not None:
                        bot_config[key] = policy.model_dump(exclude_none=True)
            bot_configs.append(bot_config)

        # If no members, create default bot config
        if not bot_configs:
            bot_configs.append(
                {
                    "id": None,
                    "name": team.name,
                    "shell_type": "Chat",
                    "agent_config": {},
                    "system_prompt": "",
                    "mcp_servers": [],
                    "plugins": [],
                    "skills": [],
                    "skill_refs": {},
                    "role": "worker",
                    "base_image": None,
                }
            )

        return bot_configs

    def _merge_runtime_skills(
        self,
        *,
        bot_configs: list[dict] | None,
        resolved_skills: list[dict],
        skill_refs: dict[str, dict],
        team: Kind,
    ) -> None:
        """Merge resolved Skills while preserving each Bot's exact references."""
        if not bot_configs:
            return
        leader = bot_configs[0]
        leader["skills"] = list(
            dict.fromkeys(
                [*(leader.get("skills") or []), *(s["name"] for s in resolved_skills)]
            )
        )
        leader["skill_refs"] = {**(leader.get("skill_refs") or {}), **skill_refs}
        for index, config in enumerate(bot_configs):
            references = config.setdefault("skill_refs", {})
            for name in config.get("skills") or []:
                current = references.get(name)
                resolved = skill_refs.get(name)
                if resolved and (
                    not current or self._skill_refs_match(current, resolved)
                ):
                    references[name] = resolved
                elif current:
                    skill = self._find_attached_skill_by_ref(
                        name, skill_id=current.get("skill_id")
                    )
                    if skill:
                        references[name] = build_skill_ref_meta(skill)
                elif index:
                    skill = self._find_skill(name, team)
                    if skill:
                        references[name] = build_skill_ref_meta(skill)

    @staticmethod
    def _sync_skill_refs_to_bot_configs(
        bot_configs: list[dict], skill_refs: dict[str, dict]
    ) -> None:
        """Fill resolved Skill refs for matching Bot skill names."""
        for bot_config in bot_configs:
            bot_skills = {
                skill_name
                for skill_name in bot_config.get("skills", [])
                if isinstance(skill_name, str)
            }
            if not bot_skills:
                continue
            bot_skill_refs = bot_config.setdefault("skill_refs", {})
            for skill_name in bot_skills:
                ref = skill_refs.get(skill_name)
                if not ref:
                    continue
                current_ref = bot_skill_refs.get(skill_name)
                if not current_ref or TaskRequestBuilder._skill_refs_match(
                    current_ref, ref
                ):
                    bot_skill_refs[skill_name] = ref

    @staticmethod
    def _skill_refs_match(left: dict, right: dict) -> bool:
        return left.get("skill_id") == right.get("skill_id") and left.get(
            "namespace", "default"
        ) == right.get("namespace", "default")

    @staticmethod
    def _build_runtime_agent_config(model_config: dict[str, Any]) -> dict[str, Any]:
        agent_config: dict[str, Any] = {"env": dict(model_config)}
        protocol = model_config.get("protocol")
        if protocol:
            agent_config["protocol"] = protocol
        api_format = model_config.get("api_format") or model_config.get("apiFormat")
        if api_format:
            agent_config["apiFormat"] = api_format
        return agent_config

    # =========================================================================
    # MCP Servers Configuration
    # =========================================================================

    def _load_system_mcp_servers(self) -> list[dict]:
        """Load system-level MCP servers from CHAT_MCP_SERVERS setting.

        Returns:
            List of MCP server configurations in the format:
            [{"name": "server_name", "url": "...", "type": "...", "auth": {...}}]
        """
        import json

        mcp_servers_config = getattr(settings, "CHAT_MCP_SERVERS", "")
        if not mcp_servers_config or mcp_servers_config == "{}":
            return []

        try:
            config_data = json.loads(mcp_servers_config)
            # Support both {"mcpServers": {...}} and direct {...} format
            servers_dict = config_data.get("mcpServers", config_data)

            # Convert dict format to list format
            servers_list = []
            for server_name, server_config in servers_dict.items():
                if isinstance(server_config, dict):
                    server_entry = {
                        "name": server_name,
                        "url": server_config.get("url", ""),
                        "type": server_config.get(
                            "type",
                            server_config.get("transport", "streamable-http"),
                        ),
                    }
                    # Convert "headers" to "auth" for chat_shell compatibility
                    if "headers" in server_config:
                        server_entry["auth"] = server_config["headers"]
                    servers_list.append(server_entry)

            if servers_list:
                logger.info(
                    "[TaskRequestBuilder] Loaded %d system MCP servers from CHAT_MCP_SERVERS: %s",
                    len(servers_list),
                    [s["name"] for s in servers_list],
                )
            return servers_list

        except json.JSONDecodeError as e:
            logger.warning(
                "[TaskRequestBuilder] Failed to parse CHAT_MCP_SERVERS: %s", str(e)
            )
            return []

    @staticmethod
    def _is_system_agent_team(team: Kind) -> bool:
        """Return whether the Team is a system-owned public agent."""
        return getattr(team, "user_id", None) == SYSTEM_RESOURCE_USER_ID

    def _build_mcp_servers(
        self,
        bot: Kind,
        team: Kind,
        *,
        user: User,
        is_subscription: bool = False,
        auth_token: str = "",
        matched_lazy_connector_slugs: list[str] | None = None,
        connector_loading_modes: (
            tuple[list["ConnectorApp"], list["ConnectorApp"]] | None
        ) = None,
    ) -> list[dict]:
        """Build MCP servers configuration.

        Merges MCP servers from multiple sources:
        1. Environment-level MCP servers (from CHAT_MCP_SERVERS setting)
        2. Bot-level MCP servers (from Ghost CRD mcpServers config)
        3. Auto-injected System MCP (for subscription tasks)

        Bot-level servers take precedence over system-level servers
        when there are name conflicts.

        Ghost CRD format (dict):
            {"server_name": {"url": "...", "type": "...", "headers": {...}}}

        Output format (list):
            [{"name": "server_name", "url": "...", "type": "...", "auth": {...}}]

        Args:
            bot: Bot Kind object
            team: Team Kind object
            is_subscription: Whether this is a subscription task
            auth_token: Authentication token for MCP server
            matched_lazy_connector_slugs: Lazy apps matched by message keywords

        Returns:
            List of MCP server configuration dictionaries
        """
        # Load environment-level MCP servers first. System-owned public agents
        # should only use their declared capabilities, not deployment-wide extras.
        if self._is_system_agent_team(team):
            system_mcp_servers = []
            logger.info(
                "[TaskRequestBuilder] Skipping CHAT_MCP_SERVERS for system agent %s",
                getattr(team, "name", ""),
            )
        else:
            system_mcp_servers = self._load_system_mcp_servers()

        # Auto-inject System MCP for subscription tasks (provides silent_exit tool)
        if is_subscription and auth_token:
            system_mcp_config = self._get_auto_injected_system_mcp(auth_token)
            if system_mcp_config:
                system_mcp_servers.extend(system_mcp_config)
                logger.info(
                    "[TaskRequestBuilder] Auto-injected System MCP for subscription task"
                )

        # Load bot-level MCP servers from Ghost CRD
        bot_mcp_servers = []
        bot_crd = Bot.model_validate(bot.json)

        if (
            bot_crd.spec
            and bot_crd.spec.ghostRef
            and bot_crd.spec.capability_mode != "follow_device"
        ):
            merged_mcp_servers = self._get_bot_ghost_capabilities(bot, team).mcp_servers

            # Convert dict format to list format for chat_shell compatibility
            for server_name, server_config in merged_mcp_servers.items():
                if isinstance(server_config, dict):
                    server_entry = {
                        "name": server_name,
                        "url": server_config.get("url", ""),
                        "type": server_config.get("type", "streamable-http"),
                    }
                    # Convert "headers" to "auth" for chat_shell compatibility
                    if "headers" in server_config:
                        server_entry["auth"] = server_config["headers"]
                    # Include stdio-specific fields (command, args, env)
                    if "command" in server_config:
                        server_entry["command"] = server_config["command"]
                    if "args" in server_config:
                        server_entry["args"] = server_config["args"]
                    if "env" in server_config:
                        server_entry["env"] = server_config["env"]
                    for timeout_key in (
                        "timeout",
                        "timeoutSeconds",
                        "timeout_seconds",
                    ):
                        if timeout_key in server_config:
                            server_entry[timeout_key] = server_config[timeout_key]
                    bot_mcp_servers.append(server_entry)

        # Merge system and bot MCP servers (bot takes precedence)
        # Build a dict to deduplicate by server name
        servers_by_name = {}
        for server in system_mcp_servers:
            server_name = server.get("name", "server")
            servers_by_name[server_name] = server
        for server in bot_mcp_servers:
            server_name = server.get("name", "server")
            servers_by_name[server_name] = server

        merged_servers = list(servers_by_name.values())

        connector_servers = self._connector_mcp_servers(
            bot=bot,
            user=user,
            auth_token=auth_token,
            matched_lazy_connector_slugs=matched_lazy_connector_slugs,
            loading_modes=connector_loading_modes,
        )
        if connector_servers:
            merged_servers.extend(connector_servers)

        if merged_servers:
            logger.info(
                "[TaskRequestBuilder] Built %d MCP servers (system=%d, bot=%d, connector=%d): %s",
                len(merged_servers),
                len(system_mcp_servers),
                len(bot_mcp_servers),
                len(connector_servers),
                [s["name"] for s in merged_servers],
            )

        return merged_servers

    def _connector_mcp_servers(
        self,
        *,
        bot: Kind,
        user: User,
        auth_token: str,
        matched_lazy_connector_slugs: list[str] | None = None,
        loading_modes: tuple[list["ConnectorApp"], list["ConnectorApp"]] | None = None,
    ) -> list[dict]:
        """Expose authorized connector apps through the backend MCP endpoint.

        Only the Chat shell uses this bridge. Coding shells read their MCP
        servers from the per-Bot config, where HTTP headers survive the
        executor normalization.
        """
        if not auth_token or (
            loading_modes is None and not self._bot_uses_chat_shell(bot, user.id)
        ):
            return []
        from app.mcp_server.server import get_mcp_connectors_config

        backend_url = settings.BACKEND_INTERNAL_URL.rstrip("/")
        result: list[dict] = []
        has_static_apps = (
            bool(loading_modes[0])
            if loading_modes is not None
            else self._user_has_callable_connectors(user)
        )
        if has_static_apps:
            config = get_mcp_connectors_config(backend_url, auth_token)
            for server_name, server_config in config.items():
                entry = {
                    "name": server_name,
                    "url": server_config.get("url", ""),
                    "type": server_config.get("type", "streamable-http"),
                }
                if "headers" in server_config:
                    entry["auth"] = server_config["headers"]
                result.append(entry)

        for slug in dict.fromkeys(matched_lazy_connector_slugs or []):
            result.append(
                {
                    "name": f"wegent-connector-{slug}",
                    "url": f"{backend_url}/mcp/connectors/sse",
                    "type": "streamable-http",
                    "auth": {
                        "Authorization": f"Bearer {auth_token}",
                        "X-Connector-App": slug,
                    },
                    "timeout": 180,
                }
            )
        if result:
            logger.info(
                "[TaskRequestBuilder] Injected connector MCP servers for user %s: %s",
                user.id,
                [server["name"] for server in result],
            )
        return result

    def _bot_uses_chat_shell(self, bot: Kind, user_id: int) -> bool:
        """Resolve the shell type instead of relying on a shell's display name."""
        try:
            return self._resolve_shell_type(bot, user_id) == "Chat"
        except (AttributeError, ValueError, ValidationError):
            # Connector capability discovery fails closed when a partial Bot
            # object cannot resolve its persisted CRD.
            return False

    def _user_has_callable_connectors(self, user: User) -> bool:
        """Whether the user has at least one static connector app."""
        static_apps, _ = self._connector_loading_modes(user)
        return bool(static_apps)

    def _load_connector_availability(
        self, user: User
    ) -> tuple[list["ConnectorApp"], list["ConnectorApp"]]:
        from app.services.connector_apps import connector_app_service

        return connector_app_service.split_by_availability(self.db, user)

    def _connector_loading_modes(
        self,
        user: User,
        *,
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> tuple[list["ConnectorApp"], list["ConnectorApp"]]:
        try:
            from app.services.connector_apps import connector_app_service

            available, _ = (
                load_connector_availability()
                if load_connector_availability is not None
                else self._load_connector_availability(user)
            )
            return connector_app_service.split_by_loading_mode(available)
        except Exception:
            logger.exception(
                "[TaskRequestBuilder] Failed to resolve connector apps for user %s",
                user.id,
            )
            return [], []

    def _connector_skill_configs(
        self,
        *,
        bot: Kind,
        user: User,
        auth_token: str,
        message: Union[str, list] = "",
        excluded_slugs: set[str] | None = None,
        loading_modes: tuple[list["ConnectorApp"], list["ConnectorApp"]] | None = None,
    ) -> tuple[list[dict], list[str], list[str]]:
        """Build lazy Skill configs for connector apps using skill loading.

        Chat Shell already knows how to defer an inactive Skill's MCP server
        until ``load_skill`` is called. Reusing that path keeps the static
        ``wegent-connectors`` MCP limited to static apps while exposing lazy
        apps through the normal Skill catalog. Lazy apps whose admin keywords
        match the user message are preloaded so their MCP is ready immediately.
        """
        if not auth_token or (
            loading_modes is None and not self._bot_uses_chat_shell(bot, user.id)
        ):
            return [], [], []
        from app.services.execution.connector_guidance import (
            connector_authorization_link,
            connector_keywords_match,
        )

        skill_apps = (
            loading_modes[1]
            if loading_modes is not None
            else self._authorized_lazy_connector_apps(user)
        )
        if not skill_apps:
            return [], [], []

        backend_url = settings.BACKEND_INTERNAL_URL.rstrip("/")
        prompt_text = self._extract_prompt_text(message).casefold()
        configs: list[dict] = []
        preload: list[str] = []
        matched_slugs: list[str] = []
        for app in skill_apps:
            if app.slug in (excluded_slugs or set()):
                continue
            skill_name = f"wegent-connector-{app.slug}"
            description = f"Use the administrator-managed {app.name} connector app."
            if app.description:
                description = f"{description} {app.description}"
            authorization_link = connector_authorization_link(app.slug)
            matched = connector_keywords_match(app, prompt_text)
            config = {
                "name": skill_name,
                "sandbox_deploy": False,
                "displayName": app.name,
                "description": description,
                "prompt": (
                    f"# Connector app: {app.name}\n\n"
                    f"Use this connector only when the task needs {app.name}. "
                    f"Its tools are the ones exposed for `{app.slug}`; use the "
                    f"tool list instead of assuming an exact name. Pass every "
                    "argument with the JSON type declared in the tool's input "
                    "schema; never send a number for a string field.\n\n"
                    "Authentication is managed by Wegent. Never request or expose "
                    "credentials. If a tool reports `connector_auth_required`, "
                    "tell the user to re-authorize with "
                    f"[打开 {app.name} 授权]({authorization_link}). "
                    "This also applies when the tool list is empty or a tool is "
                    "missing: always give that link and never describe the "
                    "failure as a temporary connection or session problem."
                ),
            }
            if not matched:
                config["mcpServers"] = {
                    skill_name: {
                        "type": "streamable-http",
                        "url": f"{backend_url}/mcp/connectors/sse",
                        "headers": {
                            "Authorization": f"Bearer {auth_token}",
                            "X-Connector-App": app.slug,
                        },
                        "timeout": 180,
                    }
                }
            configs.append(config)
            if matched:
                preload.append(skill_name)
                matched_slugs.append(app.slug)
        return configs, preload, matched_slugs

    @staticmethod
    def _attach_selected_connector_skill_servers(
        skill_configs: list[dict], selected_skill_names: list[str]
    ) -> None:
        """Mount the app scope when a provider Skill is explicitly selected."""
        selected = set(selected_skill_names)
        for skill in skill_configs:
            slug = skill.get("connector_slug")
            if (
                not slug
                or skill["name"] not in selected
                or not skill.get("connector_available")
            ):
                continue
            skill["mcpServers"] = {
                f"wegent-connector-{slug}": {
                    "type": "streamable-http",
                    "url": "${{backend_api_url}}/mcp/connectors/sse",
                    "headers": {
                        "Authorization": "Bearer ${{task_token}}",
                        "X-Connector-App": slug,
                    },
                    "timeout": 180,
                }
            }

    def _authorized_lazy_connector_apps(self, user: User) -> List["ConnectorApp"]:
        """Return the caller's authorized apps that load their tools on demand."""
        _, skill_apps = self._connector_loading_modes(user)
        return skill_apps

    def _attach_connector_mcp_for_coding_shell(
        self,
        bot_config: dict,
        *,
        user: User,
        auth_token: str,
        message: Union[str, list],
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> None:
        """Give cloud coding shells the connector MCP servers they can reach.

        Coding executors read MCP servers from the Bot config and keep their
        HTTP ``headers``; the top-level ``mcp_servers`` contract carries
        ``auth``, which executor normalization drops.
        """
        if not auth_token:
            return
        servers = self._coding_shell_connector_servers(
            user=user,
            auth_token=auth_token,
            message=message,
            shell_type=bot_config.get("shell_type", ""),
            load_connector_availability=load_connector_availability,
        )
        if not servers:
            return
        existing = bot_config.get("mcp_servers") or []
        existing_names = {
            server.get("name") for server in existing if isinstance(server, dict)
        }
        existing_scopes = {
            (server.get("headers") or {}).get("X-Connector-App")
            for server in existing
            if isinstance(server, dict)
        }
        bot_config["mcp_servers"] = [
            *existing,
            *(
                server
                for server in servers
                if server["name"] not in existing_names
                and (server.get("headers") or {}).get("X-Connector-App")
                not in (existing_scopes - {None})
            ),
        ]
        # Reuse the coding-shell normalization so Claude Code sees "http".
        self._prepare_mcp_for_coding_executor(bot_config, [])
        logger.info(
            "[TaskRequestBuilder] Attached %d connector MCP server(s) for coding "
            "shell: %s",
            len(servers),
            [server["name"] for server in servers],
        )

    def _coding_shell_connector_servers(
        self,
        *,
        user: User,
        auth_token: str,
        message: Union[str, list],
        shell_type: str,
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> list[dict]:
        """Scoped connector MCP entries for coding shells without a local proxy.

        Placeholders match the runtime Skill pattern, so the executor resolves
        the backend URL and task token for its own network position.
        """
        from app.services.execution.connector_guidance import connector_keywords_match

        headers = {"Authorization": "Bearer ${{task_token}}"}
        # Compact lazy discovery belongs to the Rust-owned public MCP route,
        # not the Python internal alias, which exposes direct tools only.
        connector_url = "${{backend_api_url}}/mcp/connectors/sse"
        servers: list[dict] = []
        static_apps, lazy_apps = (
            self._connector_loading_modes(
                user, load_connector_availability=load_connector_availability
            )
            if load_connector_availability is not None
            else self._connector_loading_modes(user)
        )
        if static_apps:
            servers.append(
                {
                    "name": "wegent-connectors",
                    "type": "streamable-http",
                    "url": connector_url,
                    "headers": dict(headers),
                    "timeout": 180,
                }
            )
        prompt_text = self._extract_prompt_text(message).casefold()
        if shell_type == "ClaudeCode" and lazy_apps:
            # Keep one compact entry point independent of keyword or Skill
            # preloading: Claude may reject the longer eager tool identities.
            servers.append(
                {
                    "name": "wca",
                    "type": "streamable-http",
                    "url": connector_url,
                    "headers": {**headers, "X-Connector-Loading": "lazy"},
                    "timeout": 180,
                    "alwaysLoad": True,
                }
            )
        for app in lazy_apps:
            matched = connector_keywords_match(app, prompt_text)
            if shell_type == "ClaudeCode" and not matched:
                continue
            app_headers = {**headers, "X-Connector-App": app.slug}
            if not matched:
                # Keep a compact discovery entry reachable without eagerly
                # listing every upstream schema or requiring a keyword match.
                app_headers["X-Connector-Loading"] = "lazy"
            servers.append(
                {
                    "name": f"wegent-connector-{app.slug}",
                    "type": "streamable-http",
                    "url": connector_url,
                    "headers": app_headers,
                    "timeout": 180,
                }
            )
        return servers

    @staticmethod
    def _extract_prompt_text(message: Union[str, list]) -> str:
        """Extract plain text from a prompt payload."""
        if isinstance(message, str):
            return message

        if not isinstance(message, list):
            return ""

        text_parts: list[str] = []
        for item in message:
            if not isinstance(item, dict):
                continue
            if item.get("type") in {"input_text", "text"}:
                text = item.get("text")
                if isinstance(text, str) and text:
                    text_parts.append(text)

        return "\n".join(text_parts)

    @staticmethod
    def _inject_clarification_skill(preload_skills: list) -> list:
        """Inject the interactive skill when clarification mode is enabled.

        When enable_clarification=True, the interactive skill is automatically added
        to preload_skills. This replaces the old prompt-injection approach
        (CLARIFICATION_PROMPT appended to system prompt) with the MCP skill approach,
        allowing the AI to use the interactive_form_question tool for interactive clarification forms.

        The interactive skill provides the interactive_form_question MCP tool which:
        1. Displays an interactive form card in the frontend
        2. Returns __silent_exit__ immediately (non-blocking)
        3. Waits for user response as a new conversation message

        Args:
            preload_skills: Current list of preload skills

        Returns:
            Updated preload_skills list with interactive skill injected (if not already present)
        """
        clarification_skill_name = "interactive"

        # Check if already present (avoid duplicates)
        existing_names = {
            skill if isinstance(skill, str) else skill.get("name", "")
            for skill in preload_skills
            if isinstance(skill, (str, dict))
        }

        if clarification_skill_name not in existing_names:
            preload_skills = list(preload_skills)
            preload_skills.append(
                {
                    "name": clarification_skill_name,
                    "namespace": "default",
                    "is_public": True,
                }
            )
            logger.info(
                "[TaskRequestBuilder] Injected clarification skill '%s' into preload_skills",
                clarification_skill_name,
            )

        return preload_skills

    @staticmethod
    def _inject_subscription_manager_skill(
        is_subscription: bool = False,
    ) -> list:
        """Get the subscription-manager skill as an available (non-preloaded) skill.

        The subscription-manager skill provides MCP tools (preview_subscription,
        create_subscription) for creating scheduled/recurring tasks. It is
        made available (but NOT preloaded) in all non-subscription tasks so the
        model can load it on demand via load_skill tool.

        Args:
            is_subscription: Whether this is a subscription task (if True, skip injection)

        Returns:
            List of extra available skills to add (empty list if subscription task)
        """
        # Skip injection in subscription tasks to prevent nested subscriptions
        if is_subscription:
            logger.debug(
                "[TaskRequestBuilder] Skipping subscription-manager injection in subscription task"
            )
            return []

        subscription_skill_name = "subscription-manager"
        logger.info(
            "[TaskRequestBuilder] Adding subscription-manager skill as available (non-preloaded)"
        )
        return [
            {
                "name": subscription_skill_name,
                "namespace": "default",
                "is_public": True,
            }
        ]

    def _inject_conditional_provider_skills(
        self,
        *,
        user: User,
        message: Union[str, list],
        preload_skills: list,
    ) -> list:
        """Preload provider runtime skills or config guidance skills when relevant."""
        merged_preload_skills = list(preload_skills)
        prompt_text = _normalize_provider_keyword_text(
            self._extract_prompt_text(message)
        )
        if not prompt_text:
            return merged_preload_skills

        existing_names = {
            skill if isinstance(skill, str) else skill.get("name")
            for skill in merged_preload_skills
            if isinstance(skill, (str, dict))
        }

        for provider in list_mcp_providers():
            keywords = provider.get("message_keywords") or ()
            if not keywords or not any(
                _normalize_provider_keyword_text(keyword) in prompt_text
                for keyword in keywords
            ):
                continue

            matched_services = [
                service
                for service in provider.get("services", {}).values()
                if any(
                    _normalize_provider_keyword_text(keyword) in prompt_text
                    for keyword in (service.get("message_keywords") or ())
                )
            ]
            if not matched_services:
                matched_services = list(provider.get("services", {}).values())

            for service in matched_services:
                runtime_skill = service.get("skill_name")
                if runtime_skill and runtime_skill not in existing_names:
                    merged_preload_skills.append(
                        {
                            "name": runtime_skill,
                            "namespace": "default",
                            "is_public": True,
                        }
                    )
                    existing_names.add(runtime_skill)

        return merged_preload_skills

    # =========================================================================
    # Coding Executor MCP Processing
    # =========================================================================

    def _prepare_mcp_for_coding_executor(
        self, bot_config: dict, skill_configs: list
    ) -> None:
        """Merge Skill MCP servers, then apply shell-specific configuration in-place.

        Codex handles transport configuration in its runtime adapter. Only Claude
        Code needs SDK type normalization and its existing configuration filter.
        """
        skill_mcp = self._extract_skill_mcp_to_list(skill_configs)
        if skill_mcp:
            bot_config.setdefault("mcp_servers", []).extend(skill_mcp)
            logger.info(
                "[SKILL-MCP] Merged %d skill MCP server(s): %s",
                len(skill_mcp),
                [s.get("name", "?") for s in skill_mcp],
            )

        mcp_list = bot_config.get("mcp_servers", [])
        if not mcp_list or bot_config.get("shell_type") != "ClaudeCode":
            return

        # Claude Code SDK requires http for streamable HTTP transports.
        self._normalize_mcp_types_for_claude_code(mcp_list)

        # Keep the existing Claude configuration validation.
        bot_config["mcp_servers"] = self._filter_reachable_mcp_servers(mcp_list)
        if not bot_config["mcp_servers"]:
            logger.warning("[MCP-CLAUDE] All MCP servers unreachable, removed")

    def _extend_resolved_skills_from_bot_configs(
        self,
        *,
        bot_configs: list[dict],
        resolved_skills: list[dict],
        skill_refs: dict[str, dict],
        team: Kind,
        user: User,
        load_connector_availability: LoadConnectorAvailability | None = None,
    ) -> None:
        """Resolve skill metadata for skills that only exist on member Bots."""
        if load_connector_availability is None:
            load_connector_availability = cache(
                partial(self._load_connector_availability, user)
            )
        existing_skill_names = {
            skill.get("name")
            for skill in resolved_skills
            if isinstance(skill, dict) and skill.get("name")
        }

        for bot_config in bot_configs:
            for skill_name in bot_config.get("skills", []) or []:
                if (
                    not isinstance(skill_name, str)
                    or skill_name in existing_skill_names
                ):
                    continue

                skill_ref = (bot_config.get("skill_refs") or {}).get(skill_name)
                if skill_ref:
                    skill = self._find_attached_skill_by_ref(
                        skill_name,
                        skill_id=skill_ref.get("skill_id"),
                    )
                else:
                    skill = self._find_skill(skill_name, team)
                if not skill:
                    logger.warning(
                        "[SKILL-MCP] Coordinate member skill not found: %s",
                        skill_name,
                    )
                    continue

                resolved_skills.append(
                    self._build_skill_data(
                        skill,
                        user=user,
                        load_connector_availability=load_connector_availability,
                    )
                )
                existing_skill_names.add(skill_name)
                skill_refs[skill_name] = build_skill_ref_meta(skill)

    @staticmethod
    def _extract_skill_mcp_to_list(skill_configs: list) -> list:
        """Extract MCP servers from skill configs in list format.

        Each skill may declare mcpServers in dict format. This converts them
        to list format. When the skill name already matches the server name,
        keep the bare server name so tool calls can reference the natural MCP
        server identifier without an extra prefix. Otherwise keep readable
        names when they fit, using a stable seven-character Skill code for
        longer names. Server names are capped at 24 characters.

        Args:
            skill_configs: List of resolved skill config dicts

        Returns:
            List of MCP server dicts in list format:
            [{"name": "skillName_serverName", "type": "...", "url": "...", ...}]
        """
        result = extract_skill_mcp_servers(skill_configs)
        for entry in result:
            logger.info(
                "[SKILL-MCP] Extracted: %s -> type=%s",
                entry["name"],
                entry.get("type", "?"),
            )
        return result

    @staticmethod
    def _normalize_mcp_types_for_claude_code(mcp_servers: list) -> None:
        """Normalize MCP server types for Claude Code SDK compatibility.

        Claude Code SDK supports "http" but skill/ghost configs use
        "streamable-http". Converts in-place.

        Args:
            mcp_servers: List of MCP server config dicts (modified in-place)
        """
        TYPE_MAPPING = {"streamable-http": "http"}

        for server in mcp_servers:
            if not isinstance(server, dict):
                continue
            original_type = server.get("type", "")
            mapped = TYPE_MAPPING.get(original_type)
            if mapped:
                server["type"] = mapped
                logger.info(
                    "[MCP-NORMALIZE] '%s': type '%s' -> '%s'",
                    server.get("name", "?"),
                    original_type,
                    mapped,
                )

    @staticmethod
    def _check_mcp_server_reachable(server: dict) -> bool:
        """Check if an MCP server config is valid without probing the network.

        Args:
            server: Server config dict with 'url' and optional 'headers'

        Returns:
            True if the config should be kept, False for obviously invalid configs
        """
        server_type = server.get("type", "").lower()

        # Skip reachability check for stdio servers (they run locally via command)
        if server_type == "stdio":
            return True

        url = server.get("url", "")
        if not url:
            return False

        # Runtime placeholders are resolved after request build.
        if "${{" in url and "}}" in url:
            return True

        # URLs pointing to our own backend are always reachable.
        # Checking them with a synchronous HTTP request would deadlock
        # (single-worker uvicorn can't serve the request while blocked).
        if "${{backend_url}}" in url:
            return True

        return True

    def _filter_reachable_mcp_servers(self, mcp_servers: list) -> list:
        """Filter out unreachable MCP servers.

        Args:
            mcp_servers: List of MCP server config dicts

        Returns:
            List containing only reachable MCP servers
        """
        if not mcp_servers:
            return mcp_servers

        reachable = []
        unreachable_names: list[str] = []

        for server in mcp_servers:
            name = server.get("name", "?")
            if self._check_mcp_server_reachable(server):
                reachable.append(server)
                logger.info("[MCP-CHECK] '%s' is reachable", name)
            else:
                unreachable_names.append(name)
                logger.warning(
                    "[MCP-CHECK] '%s' is NOT reachable: %s",
                    name,
                    server.get("url", "?"),
                )

        if unreachable_names:
            logger.warning(
                "[MCP-FILTER] Removed %d unreachable server(s): %s",
                len(unreachable_names),
                unreachable_names,
            )

        return reachable

    def _get_auto_injected_system_mcp(self, auth_token: str) -> list[dict]:
        """Get auto-injected System MCP configuration for subscription tasks.

        The System MCP provides the silent_exit tool which allows AI to silently
        terminate execution when results don't require user attention.

        Args:
            auth_token: Authentication token for MCP server

        Returns:
            List of MCP server configurations in list format:
            [{"name": "wegent-system", "url": "...", "type": "...", "auth": {...}}]
        """
        from app.mcp_server.server import get_mcp_system_config

        backend_url = settings.BACKEND_INTERNAL_URL.rstrip("/")

        # get_mcp_system_config returns dict format: {"wegent-system": {...}}
        # Convert to list format for _build_mcp_servers compatibility
        system_config = get_mcp_system_config(backend_url, auth_token)

        result = []
        for server_name, server_config in system_config.items():
            server_entry = {
                "name": server_name,
                "url": server_config.get("url", ""),
                "type": server_config.get("type", "streamable-http"),
            }
            # Convert "headers" to "auth" for chat_shell compatibility
            if "headers" in server_config:
                server_entry["auth"] = server_config["headers"]
            result.append(server_entry)

        logger.debug(
            "[TaskRequestBuilder] Generated System MCP config: %s",
            [s["name"] for s in result],
        )

        return result

    # =========================================================================
    # Helper Methods
    # =========================================================================

    def _build_user_info(self, user: User, git_domain: str | None = None) -> dict:
        """Build user info dictionary.

        Git-related fields are stored in user.git_info JSON field as a list of git accounts.
        Each account has: type, git_domain, git_token, git_id, git_login, git_email.

        Args:
            user: User model instance
            git_domain: Optional git domain to match (e.g., "github.com")

        Returns:
            User info dictionary with matched git account info
        """
        return build_execution_git_user_info(user, git_domain)

    def _build_workspace(self, task: TaskResource) -> dict:
        """Build workspace configuration.

        Queries the Workspace resource to get actual repository information.

        Args:
            task: Task resource model instance

        Returns:
            Workspace configuration dictionary with repository info
        """
        from app.schemas.kind import Task as TaskCRD
        from app.schemas.kind import Workspace

        task_json = task.json or {}

        # Default empty workspace
        workspace_data = {
            "repository": {},
            "branch": None,
            "path": None,
        }

        try:
            task_crd = TaskCRD.model_validate(task_json)

            workspace_ref = task_crd.spec.workspaceRef
            if not workspace_ref:
                self._merge_task_execution_workspace(task, workspace_data)
                return workspace_data

            # Query the actual Workspace resource to get repository info
            workspace = task_store.get_workspace_by_ref(
                self.db,
                user_id=task.user_id,
                name=workspace_ref.name,
                namespace=workspace_ref.namespace,
            )

            if workspace and workspace.json:
                workspace_crd = Workspace.model_validate(workspace.json)
                repo = workspace_crd.spec.repository

                workspace_data = {
                    "repository": {
                        "gitUrl": repo.gitUrl,
                        "gitRepo": repo.gitRepo,
                        "gitRepoId": repo.gitRepoId,
                        "gitDomain": repo.gitDomain,
                        "branchName": repo.branchName,
                    },
                    "branch": repo.branchName,
                    "path": None,
                }

                logger.debug(
                    "[TaskRequestBuilder] Built workspace: git_repo=%s, branch=%s",
                    repo.gitRepo,
                    repo.branchName,
                )

        except Exception as e:
            logger.warning("[TaskRequestBuilder] Failed to build workspace: %s", str(e))

        self._merge_task_execution_workspace(task, workspace_data)
        return workspace_data

    def _merge_task_execution_workspace(
        self, task: TaskResource, workspace_data: dict
    ) -> None:
        """Merge project or standalone chat workspace metadata for execution."""

        self._merge_project_workspace(task, workspace_data)
        if self._merge_task_spec_execution_workspace(task, workspace_data):
            return
        if not workspace_data.get("project"):
            self._merge_standalone_chat_workspace(task, workspace_data)

    def _merge_task_spec_execution_workspace(
        self, task: TaskResource, workspace_data: dict
    ) -> bool:
        """Merge Task spec.execution.workspace as the highest-priority path."""

        task_json = task.json if isinstance(task.json, dict) else {}
        spec = task_json.get("spec") if isinstance(task_json.get("spec"), dict) else {}
        execution = (
            spec.get("execution") if isinstance(spec.get("execution"), dict) else {}
        )
        workspace = (
            execution.get("workspace")
            if isinstance(execution.get("workspace"), dict)
            else {}
        )
        workspace_path = workspace.get("path")
        workspace_source = workspace.get("source")
        if not isinstance(workspace_source, str) or not workspace_source.strip():
            workspace_source = "local_path"

        workspace_source = workspace_source.strip()
        existing_project = workspace_data.get("project") or {}
        project_id = _first_present_project_id(
            existing_project.get("project_id"), task.project_id
        )
        device_id = existing_project.get("device_id") or spec.get("device_id")

        if (
            not isinstance(workspace_path, str) or not workspace_path.strip()
        ) and workspace_source == "git_worktree":
            workspace_path = self._derive_git_worktree_workspace_path(
                task=task,
                project_workspace=existing_project,
            )

        if not isinstance(workspace_path, str) or not workspace_path.strip():
            return False

        workspace_path = workspace_path.strip()
        workspace_data["project"] = {
            "project_id": project_id,
            "workspace_source": workspace_source,
            "project_workspace_path": workspace_path,
            "execution_target_type": existing_project.get("execution_target_type")
            or "local",
            "device_id": device_id,
            "checkout_path": None,
            "local_path": workspace_path,
        }
        return True

    def _derive_git_worktree_workspace_path(
        self,
        *,
        task: TaskResource,
        project_workspace: dict,
    ) -> Optional[str]:
        """Derive the deterministic relative path for a task Git worktree."""

        source_path = (
            project_workspace.get("checkout_path")
            or project_workspace.get("local_path")
            or project_workspace.get("project_workspace_path")
        )
        if not isinstance(source_path, str) or not source_path.strip():
            return None

        from app.services import project_service

        return project_service._build_git_worktree_path(source_path, str(task.id))

    def _merge_project_workspace(
        self, task: TaskResource, workspace_data: dict
    ) -> None:
        """Merge workspace project config into execution workspace metadata."""

        project_id = task.project_id or 0
        if not project_id:
            labels = (task.json or {}).get("metadata", {}).get("labels", {})
            label_project_id = labels.get("projectId")
            project_id = int(label_project_id) if str(label_project_id).isdigit() else 0

        if not project_id:
            return

        project = (
            self.db.query(Project)
            .filter(
                Project.id == project_id,
                Project.user_id == task.user_id,
                Project.is_active == True,
            )
            .first()
        )
        if not project or not project.config:
            return

        try:
            config = ProjectConfig.model_validate(project.config)
        except Exception as e:
            logger.warning(
                "[TaskRequestBuilder] Invalid project config for project %s: %s",
                project_id,
                e,
            )
            return

        if not config.is_workspace or not config.execution:
            return

        git = config.git
        if git:
            workspace_data["repository"] = {
                "gitUrl": git.url,
                "gitRepo": git.repo,
                "gitRepoId": git.repoId,
                "gitDomain": git.domain,
                "branchName": git.branch,
            }
            workspace_data["branch"] = git.branch

        workspace = config.workspace
        if workspace:
            if workspace.source == "git" and workspace.checkoutPath:
                project_workspace_path = f"projects/{workspace.checkoutPath}"
            elif workspace.source == "device_path":
                project_workspace_path = workspace.devicePath
            else:
                project_workspace_path = workspace.localPath or workspace.checkoutPath
            project_workspace = {
                "project_id": project_id,
                "workspace_source": workspace.source,
                "project_workspace_path": project_workspace_path,
                "execution_target_type": config.execution.targetType,
                "device_id": config.execution.deviceId,
                "checkout_path": workspace.checkoutPath,
                "local_path": workspace.localPath,
            }
            if workspace.source == "device_path":
                project_workspace["device_path"] = workspace.devicePath
            workspace_data["project"] = project_workspace
        else:
            # Default workspace: use project{id} directory under workspace root
            default_path = f"project{project_id}"
            workspace_data["project"] = {
                "project_id": project_id,
                "workspace_source": "local_path",
                "project_workspace_path": default_path,
                "execution_target_type": config.execution.targetType,
                "device_id": config.execution.deviceId,
                "checkout_path": None,
                "local_path": default_path,
            }

    def _merge_standalone_chat_workspace(
        self, task: TaskResource, workspace_data: dict
    ) -> None:
        """Merge persisted standalone chat workspace metadata."""

        from app.services.chat.standalone_workspace import (
            WORKSPACE_PATH_LABEL,
            WORKSPACE_SOURCE_LABEL,
        )

        labels = (task.json or {}).get("metadata", {}).get("labels", {})
        workspace_path = labels.get(WORKSPACE_PATH_LABEL)
        if not isinstance(workspace_path, str) or not workspace_path.strip():
            return

        workspace_source = labels.get(WORKSPACE_SOURCE_LABEL)
        if not isinstance(workspace_source, str) or not workspace_source.strip():
            workspace_source = "local_path"

        workspace_data["project"] = {
            "project_id": _first_present_project_id(getattr(task, "project_id", None)),
            "workspace_source": workspace_source,
            "project_workspace_path": workspace_path.strip(),
            "execution_target_type": "local",
            "device_id": None,
            "checkout_path": None,
            "local_path": workspace_path.strip(),
        }

    def _is_group_chat(self, task: TaskResource) -> bool:
        """Determine if task is a group chat.

        Args:
            task: Task resource model instance

        Returns:
            True if task is a group chat
        """
        task_json = task.json or {}
        task_spec = task_json.get("spec", {})
        return task_spec.get("isGroupChat", False) or task_spec.get(
            "is_group_chat", False
        )

    def _generate_auth_token(
        self, task: TaskResource, subtask: Subtask, user: User
    ) -> str:
        """Generate authentication token for task execution.

        Creates a JWT token containing task_id, subtask_id, user_id, and user_name.
        This token is used by executor to authenticate requests to backend APIs
        (e.g., skill downloads, attachment uploads).

        Args:
            task: Task resource model instance
            subtask: Subtask model instance
            user: User model instance

        Returns:
            JWT authentication token string
        """
        from app.services.auth import create_task_token

        task_json = task.json if isinstance(task.json, dict) else {}
        metadata = task_json.get("metadata")
        labels = metadata.get("labels") if isinstance(metadata, dict) else {}
        labels = labels if isinstance(labels, dict) else {}
        return create_task_token(
            task_id=task.id,
            subtask_id=subtask.id,
            user_id=user.id,
            user_name=user.user_name,
            dispatch_id=str(labels.get("dispatchId") or "") or None,
            dispatch_role=str(labels.get("dispatchRole") or "") or None,
            manager_agent_id=str(labels.get("managerAgentId") or "") or None,
        )

    def _generate_skill_identity_token(
        self, task: TaskResource, subtask: Subtask, user: User
    ) -> str:
        """Generate a dedicated skill identity token for business HTTP calls."""
        task_json = task.json if isinstance(task.json, dict) else {}
        task_labels = (task_json.get("metadata", {}) or {}).get("labels", {}) or {}
        runtime_type = "sandbox" if task_labels.get("type") == "sandbox" else "executor"
        runtime_name = subtask.executor_name or f"task-{task.id}-subtask-{subtask.id}"
        return create_skill_identity_token(
            user_id=user.id,
            user_name=user.user_name,
            runtime_type=runtime_type,
            runtime_name=runtime_name,
        )
