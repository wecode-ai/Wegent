# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Converter between ExecutionRequest and OpenAI Responses API format.

This module provides bidirectional conversion between:
- ExecutionRequest (internal format used by backend, executor, etc.)
- OpenAI Responses API format (standard format for OpenAI client consumption)

Usage:
    # Backend: Convert ExecutionRequest to OpenAI format for sending to chat_shell
    openai_request = OpenAIRequestConverter.from_execution_request(execution_request)

    # Chat Shell: Convert OpenAI format back to ExecutionRequest for processing
    execution_request = OpenAIRequestConverter.to_execution_request(openai_request)
"""

import logging
from typing import Any, Optional

from .execution import ExecutionRequest
from .knowledge import KnowledgeBaseScope, KnowledgeBaseToolAccessMode

logger = logging.getLogger(__name__)


def normalize_kb_tool_access_mode(value: Optional[str]) -> str:
    """Normalize KB tool access mode to a non-null value."""
    return value or KnowledgeBaseToolAccessMode.FULL


def get_metadata_field(task: dict, field: str, default=None):
    """Get a field from OpenAI metadata or legacy top-level dict.

    Detects OpenAI format by checking if metadata contains task_id.
    Falls back to reading from top-level dict for legacy ExecutionRequest format.

    When a field exists but has a None value, the default is returned instead.
    This handles cases where metadata contains explicit None values (e.g.,
    executor_image=None when backend doesn't populate it on ExecutionRequest).

    Args:
        task: Task dict in either OpenAI or legacy format
        field: Field name to retrieve
        default: Default value if not found or if value is None

    Returns:
        Field value or default
    """
    metadata = task.get("metadata") or {}
    if metadata and "task_id" in metadata:
        value = metadata.get(field, default)
        return value if value is not None else default
    value = task.get(field, default)
    return value if value is not None else default


def _coerce_connector_authorization(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        return []
    return [
        action
        for action in value
        if isinstance(action, dict)
        and all(
            isinstance(skills, list) and all(isinstance(skill, str) for skill in skills)
            for skills in (
                action.get("provider_skills", []),
                action.get("personal_skills", []),
            )
        )
    ]


def _coerce_knowledge_base_scopes(value: Any) -> list[KnowledgeBaseScope]:
    """Coerce metadata scope payloads into KnowledgeBaseScope instances."""
    scopes: list[KnowledgeBaseScope] = []
    if not isinstance(value, list):
        return scopes
    for item in value:
        if isinstance(item, KnowledgeBaseScope):
            scopes.append(item)
        elif isinstance(item, dict):
            try:
                knowledge_base_id = int(item.get("knowledge_base_id"))
            except (TypeError, ValueError):
                continue
            if knowledge_base_id <= 0:
                continue
            raw_document_ids = item.get("document_ids") or []
            if not isinstance(raw_document_ids, list):
                raw_document_ids = []
            scopes.append(
                KnowledgeBaseScope(
                    knowledge_base_id=knowledge_base_id,
                    scope_restricted=bool(item.get("scope_restricted", False)),
                    document_ids=raw_document_ids,
                )
            )
    return scopes


class OpenAIRequestConverter:
    """Converter between ExecutionRequest and OpenAI Responses API format.

    OpenAI Responses API format:
    {
        "model": "gpt-4",
        "input": "user message" or [{"role": "user", "content": "..."}],
        "instructions": "system prompt",
        "tools": [...],
        "stream": true,
        "metadata": {...}  # Custom extension for our internal data
    }
    """

    @staticmethod
    def from_execution_request(request: ExecutionRequest) -> dict[str, Any]:
        """Convert ExecutionRequest to OpenAI Responses API format.

        Args:
            request: ExecutionRequest object

        Returns:
            Dict in OpenAI Responses API format
        """
        # Build input - can be string, list (vision content), or messages array
        # When prompt is a list, it's already in OpenAI Responses API format:
        # [{"type": "input_text", "text": "..."}, {"type": "input_image", "image_url": "data:..."}]
        input_data: Any = request.prompt
        if request.history:
            # If we have history, use messages format
            messages = []
            for msg in request.history:
                messages.append(msg)
            # Add current user message
            if request.prompt:
                # prompt can be string or list (vision content)
                # Both are valid content types for OpenAI Responses API
                messages.append({"role": "user", "content": request.prompt})
            input_data = messages

        # Build tools array
        tools = []
        if request.mcp_servers:
            for server in request.mcp_servers:
                tool = {
                    "type": "mcp",
                    "server_label": server.get("name", ""),
                    "server_url": server.get("url", ""),
                    "server_type": server.get("type", "streamable-http"),
                    "require_approval": "never",
                }
                # Include auth/headers if present
                auth = server.get("auth") or server.get("headers")
                if auth:
                    tool["server_auth"] = auth
                # Include stdio-specific fields (command, args, env)
                if "command" in server:
                    tool["command"] = server["command"]
                if "args" in server:
                    tool["args"] = server["args"]
                if "env" in server:
                    tool["env"] = server["env"]
                tools.append(tool)

        # Build the OpenAI format request
        openai_request: dict[str, Any] = {
            "model": request.model_config.get("model_id", ""),
            "input": input_data,
            "stream": True,
        }

        # Add instructions (system prompt)
        if request.system_prompt:
            openai_request["instructions"] = request.system_prompt

        # Add tools if any
        if tools:
            openai_request["tools"] = tools

        # Add metadata - this is our custom extension to pass internal data
        # Chat shell will extract this to reconstruct ExecutionRequest
        metadata = {
            "task_id": request.task_id,
            "subtask_id": request.subtask_id,
            "user": request.user,  # Include full user dict for executor_manager
            "user_id": request.user_id,
            "user_name": request.user_name,
            "team_id": request.team_id,
            "team_name": request.team_name,
            "team_namespace": request.team_namespace,
            "team_owner": request.team_owner,
            "bot": request.bot,  # Include bot config with shell_type for executor
            "bot_name": request.bot_name,
            "bot_namespace": request.bot_namespace,
            "message_id": request.message_id,
            "user_message_id": request.user_message_id,
            "user_subtask_id": request.user_subtask_id,
            "is_group_chat": request.is_group_chat,
            "history_limit": request.history_limit,
            "stateless": request.stateless,
            "enable_tools": request.enable_tools,
            "enable_web_search": request.enable_web_search,
            "enable_clarification": request.enable_clarification,
            "enable_deep_thinking": request.enable_deep_thinking,
            "enable_tool_output_guard": request.enable_tool_output_guard,
            "search_engine": request.search_engine,
            "skill_names": request.skill_names,
            "skill_configs": request.skill_configs,
            "preload_skills": request.preload_skills,
            "user_selected_skills": request.user_selected_skills,
            "skill_refs": request.skill_refs,
            "preload_skill_refs": request.preload_skill_refs,
            "knowledge_base_ids": request.knowledge_base_ids,
            "document_ids": request.document_ids,
            "external_knowledge_refs": request.external_knowledge_refs,
            "selected_knowledge_prompt": request.selected_knowledge_prompt,
            "provider_native_knowledge": request.provider_native_knowledge,
            "knowledge_base_scopes": [
                {
                    "knowledge_base_id": scope.knowledge_base_id,
                    "scope_restricted": scope.scope_restricted,
                    "document_ids": scope.document_ids,
                }
                for scope in (request.knowledge_base_scopes or [])
            ],
            "is_user_selected_kb": request.is_user_selected_kb,
            "kb_tool_access_mode": normalize_kb_tool_access_mode(
                request.kb_tool_access_mode
            ),
            "kb_meta_prompt": request.kb_meta_prompt,
            "task_data": request.task_data,
            "interactive_form_answer": request.interactive_form_answer,
            "attachments": request.attachments,
            "auth_token": request.auth_token,
            "skill_identity_token": request.skill_identity_token,
            "backend_url": request.backend_url,
            "workspace": request.workspace,
            "is_subscription": request.is_subscription,
            "request_id": request.request_id,
            "executor_name": request.executor_name,
            "executor_namespace": request.executor_namespace,
            "skip_git_clone": request.skip_git_clone,
            "fork_runtime": request.fork_runtime,
            "inherited_sessions": request.inherited_sessions,
            "legacy_session_bindings": request.legacy_session_bindings,
            # Fields needed by executor-manager for container management
            "executor_image": request.executor_image,
            "executor_type": request.executor_type,
            "type": request.type,
            "mode": request.mode,
            "subtask_next_id": request.subtask_next_id,
            "subtask_title": request.subtask_title,
            "task_title": request.task_title,
            "git_repo": request.git_repo,
            "git_url": request.git_url,
            "git_domain": request.git_domain,
            "git_repo_id": request.git_repo_id,
            "branch_name": request.branch_name,
            "git_auth_transport": request.git_auth_transport,
            "validation_params": request.validation_params,
            "sandbox_metadata": request.sandbox_metadata,
            "callback_url": request.callback_url,
            # Pipeline mode session control
            "new_session": request.new_session,
            "legacy_session_fallback": request.legacy_session_fallback,
            "collaboration_model": request.collaboration_model,
        }
        if request.connector_authorization:
            metadata["connector_authorization"] = request.connector_authorization
        openai_request["metadata"] = metadata

        # Add model_config as a separate field for chat_shell to use
        openai_request["model_config"] = request.model_config

        return openai_request

    @staticmethod
    def to_execution_request(openai_request: dict[str, Any]) -> ExecutionRequest:
        """Convert OpenAI Responses API format back to ExecutionRequest.

        Args:
            openai_request: Dict in OpenAI Responses API format

        Returns:
            ExecutionRequest object
        """
        metadata = openai_request.get("metadata", {})
        model_config = openai_request.get("model_config", {})

        # Extract prompt from input
        # Input can be:
        # 1. String: simple text prompt
        # 2. List of content blocks (vision): [{"type": "input_text", ...}, {"type": "input_image", ...}]
        # 3. List of messages: [{"role": "user", "content": ...}, ...]
        input_data = openai_request.get("input", "")
        prompt: str | list[dict[str, Any]] = ""
        history: list[dict[str, Any]] = []

        if isinstance(input_data, str):
            prompt = input_data
        elif isinstance(input_data, list):
            # Check if it's vision content format (list of content blocks)
            # Vision format: [{"type": "input_text", ...}, {"type": "input_image", ...}]
            if input_data and isinstance(input_data[0], dict):
                first_item = input_data[0]
                if first_item.get("type") in ("input_text", "input_image"):
                    # This is vision content format - use as-is
                    prompt = input_data
                elif "role" in first_item:
                    # Messages format - extract last user message as prompt
                    for msg in input_data:
                        if isinstance(msg, dict):
                            if msg.get("role") == "user":
                                # Content can be string or list (vision content)
                                prompt = msg.get("content", "")
                            history.append(msg)
                    # Remove the last user message from history since it's the prompt
                    if history and history[-1].get("role") == "user":
                        history = history[:-1]

        # Extract MCP servers from tools
        mcp_servers = []
        tools = openai_request.get("tools") or []
        for tool in tools:
            if isinstance(tool, dict) and tool.get("type") == "mcp":
                server = {
                    "name": tool.get("server_label", ""),
                    "url": tool.get("server_url", ""),
                    "type": tool.get("server_type", "streamable-http"),
                }
                # Include auth/headers if present
                auth = tool.get("server_auth")
                if auth:
                    server["auth"] = auth
                # Include stdio-specific fields (command, args, env)
                if "command" in tool:
                    server["command"] = tool["command"]
                if "args" in tool:
                    server["args"] = tool["args"]
                if "env" in tool:
                    server["env"] = tool["env"]
                mcp_servers.append(server)

        # Get user dict directly from metadata (passed from from_execution_request)
        user_dict = metadata.get("user", {})
        user_id = metadata.get("user_id", 0)
        user_name = metadata.get("user_name", "")

        # Ensure user_dict is a proper dict (handle None case)
        if user_dict is None:
            user_dict = {}
            logger.warning(
                "[to_execution_request] user_dict was None, using empty dict"
            )

        return ExecutionRequest(
            task_id=metadata.get("task_id", 0),
            subtask_id=metadata.get("subtask_id", 0),
            user=user_dict,
            user_id=user_id,
            user_name=user_name,
            team_id=metadata.get("team_id", 0),
            team_name=metadata.get("team_name", ""),
            team_namespace=metadata.get("team_namespace"),
            team_owner=metadata.get("team_owner") or {},
            bot=metadata.get("bot", []),  # Bot config with shell_type for executor
            bot_name=metadata.get("bot_name", ""),
            bot_namespace=metadata.get("bot_namespace", ""),
            message_id=metadata.get("message_id"),
            user_message_id=metadata.get("user_message_id"),
            user_subtask_id=metadata.get("user_subtask_id"),
            is_group_chat=metadata.get("is_group_chat", False),
            history_limit=metadata.get("history_limit"),
            stateless=metadata.get("stateless", False),
            model_config=model_config,
            system_prompt=openai_request.get("instructions") or "",
            prompt=prompt,
            history=history,
            enable_tools=metadata.get("enable_tools", True),
            enable_web_search=metadata.get("enable_web_search", False),
            enable_clarification=metadata.get("enable_clarification", False),
            enable_deep_thinking=metadata.get("enable_deep_thinking", True),
            enable_tool_output_guard=metadata.get("enable_tool_output_guard", True),
            search_engine=metadata.get("search_engine"),
            skill_names=metadata.get("skill_names", []),
            skill_configs=metadata.get("skill_configs", []),
            preload_skills=metadata.get("preload_skills", []),
            user_selected_skills=metadata.get("user_selected_skills", []),
            skill_refs=metadata.get("skill_refs", {}),
            preload_skill_refs=metadata.get("preload_skill_refs", {}),
            mcp_servers=mcp_servers,
            knowledge_base_ids=metadata.get("knowledge_base_ids"),
            document_ids=metadata.get("document_ids"),
            external_knowledge_refs=metadata.get("external_knowledge_refs"),
            selected_knowledge_prompt=metadata.get("selected_knowledge_prompt", "")
            or "",
            provider_native_knowledge=(
                metadata.get("provider_native_knowledge") is True
            ),
            knowledge_base_scopes=_coerce_knowledge_base_scopes(
                metadata.get("knowledge_base_scopes")
            ),
            is_user_selected_kb=metadata.get("is_user_selected_kb", True),
            kb_tool_access_mode=normalize_kb_tool_access_mode(
                metadata.get("kb_tool_access_mode")
            ),
            kb_meta_prompt=metadata.get("kb_meta_prompt", "") or "",
            task_data=metadata.get("task_data"),
            connector_authorization=_coerce_connector_authorization(
                metadata.get("connector_authorization")
            ),
            interactive_form_answer=metadata.get("interactive_form_answer"),
            attachments=metadata.get("attachments", []),
            auth_token=metadata.get("auth_token", ""),
            skill_identity_token=metadata.get("skill_identity_token", ""),
            backend_url=metadata.get("backend_url", ""),
            workspace=metadata.get("workspace", {}),
            is_subscription=metadata.get("is_subscription", False),
            request_id=metadata.get("request_id", ""),
            executor_name=metadata.get("executor_name"),
            executor_namespace=metadata.get("executor_namespace"),
            skip_git_clone=metadata.get("skip_git_clone", False),
            fork_runtime=metadata.get("fork_runtime"),
            inherited_sessions=metadata.get("inherited_sessions", []),
            legacy_session_bindings=metadata.get("legacy_session_bindings", []),
            # Fields for executor-manager container management
            executor_image=metadata.get("executor_image"),
            executor_type=metadata.get("executor_type"),
            type=metadata.get("type"),
            mode=metadata.get("mode"),
            subtask_next_id=metadata.get("subtask_next_id"),
            subtask_title=metadata.get("subtask_title"),
            task_title=metadata.get("task_title"),
            git_repo=metadata.get("git_repo"),
            git_url=metadata.get("git_url"),
            git_domain=metadata.get("git_domain"),
            git_repo_id=metadata.get("git_repo_id"),
            branch_name=metadata.get("branch_name"),
            git_auth_transport=metadata.get("git_auth_transport", "none"),
            validation_params=metadata.get("validation_params"),
            sandbox_metadata=metadata.get("sandbox_metadata"),
            callback_url=metadata.get("callback_url"),
            # Pipeline mode session control
            new_session=metadata.get("new_session", False),
            legacy_session_fallback=metadata.get("legacy_session_fallback", False),
            collaboration_model=metadata.get("collaboration_model", "single"),
        )


class OpenAIEventConverter:
    """Converter for OpenAI Responses API streaming events.

    Maps between OpenAI event types and internal EventType.
    """

    # OpenAI event type to internal EventType mapping
    EVENT_TYPE_MAP = {
        "response.output_text.delta": "chunk",
        "response.completed": "done",
        "response.incomplete": "cancelled",
        "error": "error",
        "response.function_call_arguments.delta": "tool_start",
        "response.function_call_arguments.done": "tool_result",
        "response.reasoning_summary_part.added": "thinking",
        "response.reasoning_summary_text.delta": "thinking",
    }

    # Lifecycle events that should be skipped
    LIFECYCLE_EVENTS = {
        "response.created",
        "response.in_progress",
        "response.output_item.added",
        "response.output_item.done",
        "response.content_part.added",
        "response.content_part.done",
        "response.output_text.done",
    }

    @classmethod
    def get_internal_event_type(cls, openai_event_type: str) -> Optional[str]:
        """Get internal event type from OpenAI event type.

        Args:
            openai_event_type: OpenAI event type string

        Returns:
            Internal event type string or None if should be skipped
        """
        if openai_event_type in cls.LIFECYCLE_EVENTS:
            return None
        return cls.EVENT_TYPE_MAP.get(openai_event_type)

    @classmethod
    def is_lifecycle_event(cls, openai_event_type: str) -> bool:
        """Check if event is a lifecycle event that should be skipped.

        Args:
            openai_event_type: OpenAI event type string

        Returns:
            True if event should be skipped
        """
        return openai_event_type in cls.LIFECYCLE_EVENTS
