# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from __future__ import annotations

"""Load skill tool for on-demand skill prompt expansion.

This tool implements session-level skill expansion caching with persistence:
- Within a single user-AI conversation turn, a skill only needs to be expanded once
- Subsequent calls to the same skill in the same turn return a confirmation message
- Skills remain loaded for up to 5 conversation turns (configurable via SKILL_RETENTION_TURNS)
- After 5 turns without being used, skills are automatically unloaded
- Skill state is restored from chat history when a new conversation turn starts

In HTTP mode, skill prompts are obtained from the skill_configs passed via ChatRequest.
"""

import asyncio
import logging
from collections.abc import Iterator
from typing import Any, Awaitable, Callable, Optional, Set

from langchain_core.callbacks import CallbackManagerForToolRun
from langchain_core.runnables.config import RunnableConfig
from langchain_core.tools import BaseTool, ToolException
from pydantic import BaseModel, ConfigDict, Field, PrivateAttr

logger = logging.getLogger(__name__)

# Default number of turns to retain a loaded skill
DEFAULT_SKILL_RETENTION_TURNS = 5


class LoadSkillInput(BaseModel):
    """Input schema for load_skill tool."""

    skill_name: str = Field(description="The name of the skill to load")


class LazySkillProviderInput(BaseModel):
    """Flexible input schema for lazy provider tool proxies."""

    model_config = ConfigDict(extra="allow")


class LazySkillProviderTool(BaseTool):
    """Execution proxy for provider tools loaded after load_skill."""

    name: str
    description: str
    args_schema: type[BaseModel] = LazySkillProviderInput
    skill_name: str

    _load_skill_tool: Any = PrivateAttr()

    def __init__(
        self,
        *,
        skill_name: str,
        tool_name: str,
        description: str,
        load_skill_tool: "LoadSkillTool",
    ):
        super().__init__(
            name=tool_name,
            description=description
            or f"Tool '{tool_name}' from skill '{skill_name}'. Load the skill before use.",
            skill_name=skill_name,
            handle_tool_error=True,
        )
        self._load_skill_tool = load_skill_tool

    def _to_args_and_kwargs(
        self, tool_input: Any, tool_call_id: str | None
    ) -> tuple[tuple, dict]:
        """Forward all model-provided arguments to the proxy implementation.

        ``LazySkillProviderInput`` declares no fields and accepts arbitrary input
        via ``extra="allow"``. LangChain's default ``_to_args_and_kwargs`` discards
        every argument when the schema has no declared fields, which would strip the
        real tool's arguments before delegation.
        Returning the raw input preserves them so the concrete tool can validate.

        The outer tool-call ID is returned positionally so the concrete tool
        can emit timing events under the model-visible call identity.
        """
        if isinstance(tool_input, dict):
            return (tool_call_id,), dict(tool_input)
        return super()._to_args_and_kwargs(tool_input, tool_call_id)

    def _run(
        self,
        tool_call_id: str | None = None,
        /,
        run_manager: CallbackManagerForToolRun | None = None,
        **kwargs: Any,
    ) -> str:
        """Synchronous execution is not used in chat streaming."""
        return (
            f"Tool '{self.name}' belongs to skill '{self.skill_name}' and must be "
            "loaded asynchronously before execution."
        )

    async def _arun(
        self,
        tool_call_id: str | None = None,
        /,
        run_manager: CallbackManagerForToolRun | None = None,
        **kwargs: Any,
    ) -> Any:
        """Load the real provider tool on demand and delegate execution."""
        actual_tool = await self._load_skill_tool.get_loaded_tool(
            self.skill_name, self.name
        )
        if actual_tool is None or actual_tool is self:
            raise ToolException(
                f"Tool '{self.name}' for skill '{self.skill_name}' is not available "
                "after loading the skill."
            )
        if (
            tool_call_id
            and getattr(actual_tool, "_wegent_tool_protocol", None) == "mcp_call"
        ):
            # Emit one lifecycle from the proxy while retaining the provider result.
            return await actual_tool.ainvoke(
                {
                    "type": "tool_call",
                    "id": tool_call_id,
                    "name": self.name,
                    "args": kwargs,
                },
                config={"callbacks": []},
            )
        # Forward the outer tool-call ID so the concrete tool can emit timing
        # events under the model-visible call identity.
        forwarded_config: RunnableConfig = {}
        if tool_call_id:
            forwarded_config["metadata"] = {"wegent_tool_call_id": tool_call_id}
        return await actual_tool.ainvoke(kwargs, config=forwarded_config)


class LoadSkillTool(BaseTool):
    """Tool to load a skill and get its full prompt content.

    This tool enables on-demand skill expansion - instead of including
    all skill prompts in the base system prompt, skills are loaded only
    when needed, keeping the context window efficient.

    Session-level caching with persistence:
    - Skills are cached within a single conversation turn (one user message -> AI response)
    - First call returns the full prompt, subsequent calls return a short confirmation
    - This prevents redundant prompt expansion during multi-tool-call cycles
    - Skills remain loaded for up to 5 conversation turns (configurable)
    - Skill state is restored from chat history at the start of each turn

    Dynamic tool loading:
    - Skill tools are registered with this tool via register_skill_tools()
    - When a skill is loaded, its tools become available for the model to use
    - The get_available_tools() method returns all tools for loaded skills
    """

    name: str = "load_skill"
    display_name: str = "加载技能"
    description: str = (
        "Load a skill's full instructions when you need specialized guidance. "
        "Call this tool when your task matches one of the available skills' descriptions. "
        "The skill will provide detailed instructions, examples, and best practices. "
        "Note: Within the same response, if you've already loaded a skill, calling it again "
        "will confirm it's still active without repeating the full instructions."
    )
    args_schema: type[BaseModel] = LoadSkillInput

    # Configuration - these are set when creating the tool instance
    user_id: int
    skill_names: list[str]  # Available skill names for this session
    # Skill metadata from ChatRequest (skill_configs)
    skill_metadata: dict[str, dict] = {}  # skill_name -> {description, prompt, ...}
    chat_only_skills: set[str] = Field(default_factory=set)
    # Number of turns to retain a loaded skill (default: 5)
    skill_retention_turns: int = DEFAULT_SKILL_RETENTION_TURNS

    # Private instance attribute for session-level cache (not shared between instances)
    # This tracks which skills have been expanded in the current conversation turn
    _expanded_skills: Set[str] = PrivateAttr(default_factory=set)
    _loaded_sandbox_skills: set[str] = PrivateAttr(default_factory=set)

    # Store the actual skill prompts that have been loaded for dynamic injection
    _loaded_skill_prompts: dict[str, str] = PrivateAttr(default_factory=dict)

    # Cache for skill display names (skill_name -> displayName)
    _skill_display_names: dict[str, str] = PrivateAttr(default_factory=dict)

    # Store skill tools for dynamic tool selection
    # skill_name -> list of tools
    _skill_tools: dict[str, list] = PrivateAttr(default_factory=dict)

    # Deferred provider-backed tool loaders
    # skill_name -> async loader returning concrete tool instances
    _skill_tool_loaders: dict[str, list[Callable[[], Awaitable[list]]]] = PrivateAttr(
        default_factory=dict
    )
    _loaded_skill_tool_loaders: Set[str] = PrivateAttr(default_factory=set)
    _deferred_mcp_clients: list[Any] = PrivateAttr(default_factory=list)

    # Track remaining turns for each loaded skill
    # skill_name -> remaining_turns (decremented each turn, skill unloaded when 0)
    _skill_remaining_turns: dict[str, int] = PrivateAttr(default_factory=dict)

    # Flag to indicate if state was restored from history
    _state_restored: bool = PrivateAttr(default=False)

    # Track user-selected skills (skills explicitly chosen by user for this message)
    # These skills should be prioritized by the model
    _user_selected_skills: Set[str] = PrivateAttr(default_factory=set)

    def __init__(self, **data):
        """Initialize with a fresh expanded_skills cache."""
        super().__init__(**data)
        self._expanded_skills = set()
        self._loaded_skill_prompts = {}
        self._skill_display_names = {}
        self._skill_tools = {}
        self._skill_tool_loaders = {}
        self._loaded_skill_tool_loaders = set()
        self._deferred_mcp_clients = []
        self._skill_remaining_turns = {}
        self._state_restored = False
        self._user_selected_skills = set()

    def _load_skill_internal(
        self,
        skill_name: str,
        remaining_turns: Optional[int] = None,
        source: str = "load_skill",
    ) -> bool:
        """Internal method to load a skill's prompt and update state.

        This is the core logic shared by:
        - _run() - load_skill tool invocation
        - preload_skill_prompt() - preloading skills at startup
        - restore_from_history() - restoring skills from chat history

        Args:
            skill_name: The name of the skill to load
            remaining_turns: Number of turns to retain (defaults to skill_retention_turns)
            source: Source of the load for logging (load_skill, preload, restore)

        Returns:
            True if skill was loaded successfully, False otherwise
        """
        # Get skill metadata
        skill_info = self.skill_metadata.get(skill_name, {})
        prompt = skill_info.get("prompt", "")

        if not prompt:
            logger.warning(
                "[LoadSkillTool] Skill '%s' has no prompt content (source=%s)",
                skill_name,
                source,
            )
            return False

        # Mark skill as expanded and store the prompt
        self._expanded_skills.add(skill_name)
        if skill_name != "sandbox" and skill_name not in self.chat_only_skills:
            self._loaded_sandbox_skills.add(skill_name)
        self._loaded_skill_prompts[skill_name] = prompt

        # Set the remaining turns counter
        turns = (
            remaining_turns
            if remaining_turns is not None
            else self.skill_retention_turns
        )
        self._skill_remaining_turns[skill_name] = turns

        # Cache the display name for friendly UI display
        display_name = skill_info.get("displayName")
        if display_name:
            self._skill_display_names[skill_name] = display_name

        logger.info(
            "[LoadSkillTool] Loaded skill '%s' (source=%s, remaining_turns=%d)",
            skill_name,
            source,
            turns,
        )
        return True

    def _run(
        self,
        skill_name: str,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> str:
        """Load skill and return prompt content."""
        if skill_name not in self.skill_names:
            return (
                f"Error: Skill '{skill_name}' is not available. "
                f"Available skills: {', '.join(self.skill_names)}"
            )

        # Check if skill was already expanded in this turn
        if skill_name in self._expanded_skills:
            # Reset the remaining turns counter since skill is being used again
            self._skill_remaining_turns[skill_name] = self.skill_retention_turns
            return (
                f"Skill '{skill_name}' is already active in this conversation turn. "
                "The skill instructions have been added to the conversation context."
            )

        # Use shared internal method to load the skill
        if not self._load_skill_internal(skill_name, source="load_skill"):
            return f"Error: Skill '{skill_name}' has no prompt content."

        skill_info = self.skill_metadata.get(skill_name, {})
        mcp_servers = skill_info.get("mcpServers")
        mcp_server_count = len(mcp_servers) if isinstance(mcp_servers, dict) else 0
        registered_tool_count = len(self._skill_tools.get(skill_name, []))
        if mcp_server_count and registered_tool_count == 0:
            logger.warning(
                "[LoadSkillTool_MCP_DEFERRED] skill=%s mcp_server_count=%d "
                "registered_tool_count=0",
                skill_name,
                mcp_server_count,
            )
        if (
            skill_name in self._skill_tool_loaders
            and skill_name not in self._loaded_skill_tool_loaders
        ):
            logger.info(
                "[LoadSkillTool_PROVIDER_DEFERRED] skill=%s registered_proxy_count=%d",
                skill_name,
                registered_tool_count,
            )

        # Return a confirmation message. The actual prompt is injected dynamically.
        return f"Skill '{skill_name}' has been loaded. The instructions have been added to the conversation context. Please follow them strictly."

    async def _arun(
        self,
        skill_name: str,
        run_manager: CallbackManagerForToolRun | None = None,
    ) -> str:
        """Load skill asynchronously and materialize deferred provider tools."""
        result = self._run(skill_name, run_manager)
        if not result.startswith("Error:"):
            await self.ensure_skill_tools_loaded(skill_name)
        return result

    def clear_expanded_skills(self) -> None:
        """Clear the expanded skills cache and loaded prompts.

        Call this method when starting a new conversation turn
        (after the AI has finished responding to the user).
        """
        self._expanded_skills.clear()
        self._loaded_sandbox_skills.clear()
        self._loaded_skill_prompts.clear()

    def get_expanded_skills(self) -> set[str]:
        """Get the set of skills that have been expanded in this turn.

        Returns:
            Set of skill names that have been expanded
        """
        return self._expanded_skills.copy()

    def get_loaded_skill_prompts(self) -> dict[str, str]:
        """Get all loaded skill prompts for dynamic injection.

        Returns:
            Dictionary mapping skill names to their prompts
        """
        return self._loaded_skill_prompts.copy()

    def get_skill_display_name(self, skill_name: str) -> str:
        """Get the friendly display name for a skill.

        This method returns the skill's displayName if available,
        otherwise falls back to the skill_name itself.

        Priority:
        1. Check cache (_skill_display_names) for previously loaded skills
        2. Check skill_metadata for skills not yet loaded
        3. Fall back to skill_name

        Args:
            skill_name: The technical name of the skill

        Returns:
            The friendly display name or the skill_name if not found
        """
        # First check cache (for already loaded skills)
        if skill_name in self._skill_display_names:
            return self._skill_display_names[skill_name]

        # Then check skill_metadata (for skills not yet loaded)
        skill_info = self.skill_metadata.get(skill_name, {})
        display_name = skill_info.get("displayName")
        if display_name:
            # Cache it for future use
            self._skill_display_names[skill_name] = display_name
            return display_name

        # Fallback to skill_name
        return skill_name

    def preload_skill_prompt(
        self,
        skill_name: str,
        skill_config: dict,
        is_user_selected: bool = False,
    ) -> None:
        """Preload a skill's prompt for dynamic injection.

        This method is called by prepare_skill_tools to preload skill prompts
        when skill tools are directly available. This ensures the skill instructions
        are injected into model input via prompt_modifier.

        Args:
            skill_name: The name of the skill
            skill_config: The skill configuration containing prompt and displayName
            is_user_selected: Whether this skill was explicitly selected by the user
                for this message. User-selected skills will be highlighted in the
                dynamic skill context to encourage the model to prioritize them.
        """
        # Temporarily add to skill_metadata if not present (for _load_skill_internal)
        if skill_name not in self.skill_metadata:
            self.skill_metadata[skill_name] = skill_config

        # Use shared internal method to load the skill
        self._load_skill_internal(skill_name, source="preload")

        # Track user-selected skills
        if is_user_selected:
            self._user_selected_skills.add(skill_name)
            logger.info(
                "[LoadSkillTool] Marked skill '%s' as user-selected",
                skill_name,
            )

    def get_prompt_modification(self) -> str:
        """Get prompt modification content for dynamic injection.

        This method implements the PromptModifierTool protocol, allowing
        LangGraphAgentBuilder to automatically detect and use this tool
        for dynamic prompt modification.

        This method generates the complete <skill> block containing:
        1. Available Skills section (skills that can be loaded via load_skill tool)
        2. Loaded Skill Instructions section (skills that have been loaded)

        All skill-related prompt logic is centralized here for maintainability.

        Returns:
            Complete <skill> block with Available Skills and Loaded Skill Instructions,
            or empty string if no skills are configured
        """
        # Build the Available Skills section
        available_skills_content = self._build_available_skills_section()

        # Build the Loaded Skill Instructions section
        loaded_skills_content = self._build_loaded_skills_section()

        # If no skills configured at all, return empty string
        if not available_skills_content and not loaded_skills_content:
            logger.debug("[LoadSkillTool.get_prompt_modification] No skills configured")
            return ""

        # Combine into a single <skill> block
        parts = ["\n\n<skill>"]

        if available_skills_content:
            parts.append(available_skills_content)

        if loaded_skills_content:
            parts.append(loaded_skills_content)

        parts.append("\n</skill>")

        return "".join(parts)

    def _build_available_skills_section(self) -> str:
        """Build the Available Skills section for the skill prompt.

        This section lists all skills that can be loaded via the load_skill tool,
        along with instructions on how and when to use skills.

        Returns:
            Available Skills section content, or empty string if no skills available
        """
        # Get skills that have both name and description
        valid_skills = []
        for skill_name in self.skill_names:
            skill_info = self.skill_metadata.get(skill_name, {})
            description = skill_info.get("description", "")
            if skill_name and description:
                valid_skills.append({"name": skill_name, "description": description})

        if not valid_skills:
            return ""

        skill_list = "\n".join(
            [f"- **{s['name']}**: {s['description']}" for s in valid_skills]
        )

        return f"""
## Available Skills

The following skills provide specialized guidance for specific tasks. When your task matches a skill's description, use the `load_skill` tool to load the full instructions.

{skill_list}

### How to Use Skills

**Load the skill**: Call `load_skill(skill_name="<skill-name>")` to load detailed instructions

### When to Use Skills

**⚠️ CRITICAL: Skills First Principle**

**When a matching skill is available, you MUST load and use it BEFORE attempting to solve the problem with your general capabilities.** Skills contain curated, domain-specific knowledge and best practices that will produce higher quality results than ad-hoc solutions.

**Workflow:**
1. **Check Available Skills:** Before starting any task, review the skill list above
2. **Match Task to Skill:** If ANY skill description matches your current task, load it immediately
3. **Follow Skill Instructions:** Execute the task following the loaded skill's guidance
4. **Only Fall Back if No Match:** Use general capabilities ONLY when no skill matches the task

**Use skills when:**

1. **Task Matches Skill Description:** The user's request aligns with one of the available skill descriptions - **load the skill immediately**
2. **Specialized Knowledge Required:** The task requires domain-specific expertise, best practices, or structured approaches
3. **Complex Multi-Step Tasks:** The task involves multiple steps or decisions that benefit from guided instructions
4. **Quality Assurance:** You want to ensure consistent, high-quality output following established patterns

**Do NOT use skills when:**

1. **No Matching Skill:** None of the available skills match the user's request - proceed with your general capabilities
2. **Simple Factual Questions:** The user asks a straightforward factual question that doesn't require task execution
3. **General Conversation:** The interaction is casual chat without a specific task
4. **User Explicitly Declines:** The user indicates they don't want skill-based assistance

**Best Practice:** Always scan the skill list first. When in doubt, load the skill - it's better to have specialized guidance than to miss important best practices.
"""

    def _build_loaded_skills_section(self) -> str:
        """Build the Loaded Skill Instructions section for the skill prompt.

        This section contains the full instructions for skills that have been
        loaded via load_skill tool or preloaded at startup.

        Each skill's instructions are wrapped in XML tags (e.g., <skill_name>...</skill_name>)
        to help the model clearly distinguish between different skills and avoid confusion.

        User-selected skills are highlighted with a special notice to encourage the model
        to prioritize them.

        Returns:
            Loaded Skill Instructions section content, or empty string if no skills loaded
        """
        if not self._loaded_skill_prompts:
            logger.debug(
                "[LoadSkillTool._build_loaded_skills_section] No loaded skills"
            )
            return ""

        # Build user-selected skills notice if any
        user_selected_notice = self._build_user_selected_notice()

        parts = []
        for skill_name, prompt in self._loaded_skill_prompts.items():
            # Backend already included active configuration guidance in the
            # system prompt. Keep the Skill loaded without repeating its text.
            if self.skill_metadata.get(skill_name, {}).get("prompt_in_system_prompt"):
                continue
            # Include skill path for model reference (e.g., for read_file tool)
            skill_path = f"~/.claude/skills/{skill_name}"
            # Wrap each skill's instructions in XML tags to avoid model confusion
            # Use skill_name as the tag name (replace invalid characters with underscore)
            safe_tag_name = skill_name.replace("-", "_").replace(" ", "_")

            # Add user-selected indicator if applicable
            user_selected_indicator = ""
            if skill_name in self._user_selected_skills:
                user_selected_indicator = (
                    "🎯 **[USER SELECTED - PRIORITIZE THIS SKILL]**\n\n"
                )

            parts.append(
                f"\n\n<{safe_tag_name}>\n"
                f"{user_selected_indicator}"
                f"### Skill: {skill_name}\n\n"
                f"**Skill Path**: `{skill_path}`\n\n"
                f"**Note**: All file paths mentioned in this skill's instructions are relative to the Skill Path above. "
                f"When accessing files, prepend the Skill Path to get the absolute path.\n\n"
                f"{prompt}\n"
                f"</{safe_tag_name}>"
            )

        if not parts:
            return ""
        return (
            "\n\n## Loaded Skill Instructions\n\nThe following skills have been loaded. "
            "Each skill's instructions are wrapped in XML tags for clarity."
            + user_selected_notice
            + "".join(parts)
        )

    def _build_user_selected_notice(self) -> str:
        """Build a notice about user-selected skills.

        This notice is added to the dynamic skill context to inform the model that
        certain skills were explicitly selected by the user and should be
        prioritized.

        Returns:
            User-selected skills notice, or empty string if no user-selected skills
        """
        # Get user-selected skills that are currently loaded
        loaded_user_selected = [
            skill_name
            for skill_name in self._user_selected_skills
            if skill_name in self._loaded_skill_prompts
        ]

        if not loaded_user_selected:
            return ""

        # Get display names for user-selected skills
        skill_display_list = []
        for skill_name in loaded_user_selected:
            skill_display_list.append(f"`{skill_name}`")

        skills_str = ", ".join(skill_display_list)

        return f"""

### User-Selected Skills

**The user has explicitly selected the following skill(s) for this task: {skills_str}**

**You should prioritize using these skills to complete the user's request.** The user selected these skills because they believe these skills are most relevant to their task. Follow the instructions in these skills strictly and apply them to the user's request.

**Priority Order:**
1. **User-selected skills** - Apply these first and foremost
2. **Other loaded skills** - Use as supplementary guidance if needed
3. **General capabilities** - Only fall back to these if the skills don't cover the specific need
"""

    # Alias for backward compatibility
    def get_combined_skill_prompt(self) -> str:
        """Alias for get_prompt_modification for backward compatibility."""
        return self.get_prompt_modification()

    def register_skill_tools(self, skill_name: str, tools: list) -> None:
        """Register tools for a skill.

        This method is called by prepare_skill_tools to register all tools
        for a skill. These tools will become available when the skill is loaded.

        Args:
            skill_name: The name of the skill
            tools: List of tool instances for this skill
        """
        self._skill_tools[skill_name] = tools
        logger.debug(
            "[LoadSkillTool] Registered %d tools for skill '%s': %s",
            len(tools),
            skill_name,
            [t.name for t in tools],
        )

    def register_skill_tool_loader(
        self,
        skill_name: str,
        loader: Callable[[], Awaitable[list]],
    ) -> None:
        """Register an async loader for deferred skill-backed tools."""
        self._skill_tool_loaders.setdefault(skill_name, []).append(loader)
        self._loaded_skill_tool_loaders.discard(skill_name)
        logger.debug("[LoadSkillTool] Registered lazy tool loader for '%s'", skill_name)

    async def ensure_skill_tools_loaded(self, skill_name: str) -> list:
        """Materialize deferred tools for a skill."""
        loaders = self._skill_tool_loaders.get(skill_name, [])
        if not loaders:
            return self._skill_tools.get(skill_name, [])

        if skill_name in self._loaded_skill_tool_loaders:
            return self._skill_tools.get(skill_name, [])

        loaded_tools: list[Any] = []
        try:
            for loader in loaders:
                tools = await loader()
                if tools:
                    loaded_tools.extend(tools)
        except Exception:
            logger.exception(
                "[LoadSkillTool] Failed to load deferred tools for skill '%s'",
                skill_name,
            )
            return self._skill_tools.get(skill_name, [])

        if loaded_tools:
            self.register_skill_tools(skill_name, loaded_tools)
        logger.info(
            "[LoadSkillTool] Materialized deferred tools for skill '%s': "
            "loader_count=%d loaded_count=%d tool_names=%s tool_types=%s",
            skill_name,
            len(loaders),
            len(loaded_tools),
            [getattr(tool, "name", "unknown") for tool in loaded_tools],
            [type(tool).__name__ for tool in loaded_tools],
        )
        self._loaded_skill_tool_loaders.add(skill_name)
        return self._skill_tools.get(skill_name, [])

    async def ensure_loaded_skill_tools_loaded(self) -> dict[str, list]:
        """Materialize deferred tools for all currently loaded skills."""
        skill_names = sorted(self._expanded_skills)
        if not skill_names:
            return {}

        results = await asyncio.gather(
            *[self.ensure_skill_tools_loaded(skill_name) for skill_name in skill_names]
        )
        return {
            skill_name: tools
            for skill_name, tools in zip(skill_names, results, strict=False)
            if tools
        }

    def has_deferred_tool_loaders(self) -> bool:
        """Return whether any skill can materialize tools after load_skill."""
        return any(self._skill_tool_loaders.values())

    def add_deferred_mcp_clients(self, clients: list[Any]) -> None:
        """Track MCP clients opened by deferred skill loading for cleanup."""
        self._deferred_mcp_clients.extend(client for client in clients if client)

    def drain_deferred_mcp_clients(self) -> list[Any]:
        """Return and clear deferred MCP clients for request cleanup."""
        clients = list(self._deferred_mcp_clients)
        self._deferred_mcp_clients.clear()
        return clients

    def find_registered_tool(self, tool_name: str) -> Any:
        """Find a concrete registered skill tool by name."""
        for tools in self._skill_tools.values():
            for tool in tools:
                if getattr(tool, "name", None) != tool_name:
                    continue
                if isinstance(tool, LazySkillProviderTool):
                    continue
                return tool
        return None

    async def get_loaded_tool(self, skill_name: str, tool_name: str) -> Any:
        """Return a concrete tool after loading a skill's deferred tools."""
        tools = await self.ensure_skill_tools_loaded(skill_name)
        for tool in tools:
            if getattr(tool, "name", None) == tool_name and tool is not self:
                if isinstance(tool, LazySkillProviderTool):
                    continue
                return tool
        return None

    def get_skill_tools(self, skill_name: str) -> list:
        """Get tools for a specific skill.

        Args:
            skill_name: The name of the skill

        Returns:
            List of tool instances for the skill, or empty list if not found
        """
        return self._skill_tools.get(skill_name, [])

    def get_available_tools(self) -> list:
        """Get all tools for loaded/expanded skills.

        This method returns tools only for skills that have been loaded
        (either preloaded or loaded via load_skill tool).

        Returns:
            List of tool instances for all loaded skills
        """
        available_tools = []
        for skill_name in self._expanded_skills:
            skill_tools = self._skill_tools.get(skill_name, [])
            available_tools.extend(skill_tools)
        return available_tools

    def get_all_registered_tools(self) -> list:
        """Get all registered tools regardless of skill load status.

        This method returns all tools that have been registered,
        regardless of whether their skills have been loaded.
        Used by LangGraphAgentBuilder to know all possible tools.

        Returns:
            List of all registered tool instances
        """
        all_tools = []
        for tools in self._skill_tools.values():
            all_tools.extend(tools)
        return all_tools

    def is_skill_loaded(self, skill_name: str) -> bool:
        """Check if a skill has been loaded.

        Args:
            skill_name: The name of the skill

        Returns:
            True if the skill has been loaded, False otherwise
        """
        return skill_name in self._expanded_skills

    def get_loaded_skills(self) -> set[str]:
        """Get the set of loaded skill names.

        Returns:
            Set of skill names that have been loaded
        """
        return self._expanded_skills.copy()

    def iter_loaded_sandbox_skills(self) -> Iterator[str]:
        """Iterate over the active Skills that need deployment to the sandbox."""
        return iter(self._loaded_sandbox_skills)

    def get_skill_remaining_turns(self, skill_name: str) -> int:
        """Get the remaining turns for a loaded skill.

        Args:
            skill_name: The name of the skill

        Returns:
            Remaining turns, or 0 if skill is not loaded
        """
        return self._skill_remaining_turns.get(skill_name, 0)

    def restore_from_history(self, history: list[dict[str, Any]]) -> None:
        """Restore skill loading state from chat history.

        This method analyzes the chat history to find loaded skills and restores
        the skill loading state. It supports two methods of detection:

        1. Primary method: Check for 'loaded_skills' field in assistant messages
           (added by StreamingState.get_current_result() when skills are loaded)

        2. Fallback method: Parse message content for load_skill tool result patterns
           (for backward compatibility with older history format)

        The method counts the number of conversation turns since each skill was loaded
        and only restores skills that are still within the retention window.

        A conversation turn is defined as a user message followed by an assistant response.
        The method counts turns backwards from the most recent message.

        Args:
            history: List of message dictionaries with 'role' and 'content' keys.
                    May also contain 'loaded_skills' for assistant messages.
        """
        if self._state_restored:
            logger.debug(
                "[LoadSkillTool] State already restored, skipping restore_from_history"
            )
            return

        if not history:
            logger.debug("[LoadSkillTool] No history to restore from")
            self._state_restored = True
            return

        # Find all loaded skills and their positions (turn index)
        # We need to count turns from the end of history
        skill_load_turns: dict[str, int] = {}  # skill_name -> turns_ago

        # Count conversation turns (user-assistant pairs) from the end
        current_turn = 0
        i = len(history) - 1

        while i >= 0:
            msg = history[i]
            role = msg.get("role", "")

            if role == "assistant":
                # Primary method: Check for loaded_skills field (new format)
                loaded_skills_field = msg.get("loaded_skills", [])
                if loaded_skills_field:
                    for skill_name in loaded_skills_field:
                        # Only record the most recent load (closest to current turn)
                        if skill_name not in skill_load_turns:
                            skill_load_turns[skill_name] = current_turn
                            logger.debug(
                                "[LoadSkillTool] Found skill '%s' from loaded_skills field, "
                                "%d turns ago",
                                skill_name,
                                current_turn,
                            )

                # Fallback method: Parse content for tool result patterns (old format)
                content = msg.get("content", "")
                loaded_skills_from_content = self._extract_loaded_skills_from_content(
                    content
                )
                for skill_name in loaded_skills_from_content:
                    # Only record the most recent load (closest to current turn)
                    if skill_name not in skill_load_turns:
                        skill_load_turns[skill_name] = current_turn
                        logger.debug(
                            "[LoadSkillTool] Found skill '%s' from content pattern, "
                            "%d turns ago",
                            skill_name,
                            current_turn,
                        )

                # Move to the previous message
                i -= 1

                # If the previous message is a user message, we've completed a turn
                if i >= 0 and history[i].get("role") == "user":
                    current_turn += 1
                    i -= 1
            else:
                # Skip non-assistant messages when not paired
                i -= 1

        # Restore skills that are still within the retention window
        restored_count = 0
        for skill_name, turns_ago in skill_load_turns.items():
            remaining_turns = self.skill_retention_turns - turns_ago

            if remaining_turns > 0 and skill_name in self.skill_names:
                # Use shared internal method to restore the skill
                if self._load_skill_internal(
                    skill_name,
                    remaining_turns=remaining_turns,
                    source=f"restore (loaded {turns_ago} turns ago)",
                ):
                    restored_count += 1
            elif remaining_turns <= 0:
                logger.debug(
                    "[LoadSkillTool] Skill '%s' expired (loaded %d turns ago, "
                    "retention=%d turns)",
                    skill_name,
                    turns_ago,
                    self.skill_retention_turns,
                )

        self._state_restored = True
        logger.info(
            "[LoadSkillTool] Restored %d skills from history (retention=%d turns)",
            restored_count,
            self.skill_retention_turns,
        )

    def _extract_loaded_skills_from_content(self, content: str) -> list[str]:
        """Extract skill names from assistant message content.

        This method looks for patterns indicating that a skill was loaded,
        such as the load_skill tool result message.

        Args:
            content: The assistant message content

        Returns:
            List of skill names that were loaded in this message
        """
        import re

        loaded_skills = []

        if not content or not isinstance(content, str):
            return loaded_skills

        # Pattern 1: Match the load_skill tool result message
        # "Skill 'skill_name' has been loaded..."
        pattern1 = r"Skill '([^']+)' has been loaded"
        matches = re.findall(pattern1, content)
        loaded_skills.extend(matches)

        # Pattern 2: Match the "already active" message (skill was loaded earlier in same turn)
        # "Skill 'skill_name' is already active..."
        pattern2 = r"Skill '([^']+)' is already active"
        matches = re.findall(pattern2, content)
        loaded_skills.extend(matches)

        # Filter to only include skills that are available in this session
        valid_skills = [s for s in loaded_skills if s in self.skill_names]

        return valid_skills

    def is_state_restored(self) -> bool:
        """Check if state has been restored from history.

        Returns:
            True if restore_from_history has been called, False otherwise
        """
        return self._state_restored

    def get_user_selected_skills(self) -> set[str]:
        """Get the set of user-selected skill names.

        Returns:
            Set of skill names that were explicitly selected by the user
        """
        return self._user_selected_skills.copy()

    def is_user_selected_skill(self, skill_name: str) -> bool:
        """Check if a skill was explicitly selected by the user.

        Args:
            skill_name: The name of the skill

        Returns:
            True if the skill was user-selected, False otherwise
        """
        return skill_name in self._user_selected_skills
