# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
OpenAPI Response schemas for v1/responses endpoint.
Compatible with OpenAI Responses API format.
"""

from typing import Annotated, Any, Dict, List, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, conint, conlist

# Maximum number of attachment IDs allowed per request
MAX_ATTACHMENT_IDS = 100


class WorkspaceConfig(BaseModel):
    """Workspace configuration for code tasks."""

    git_url: str = Field(..., min_length=1, description="Git repository URL")
    branch: str = Field(..., min_length=1, description="Git branch name")
    git_repo: Optional[str] = Field(
        default=None,
        description="Repository name (e.g., 'user/repo'). Will be extracted from git_url if not provided",
    )


class KnowledgeBaseRefConfig(BaseModel):
    """Knowledge base reference with optional folder/document scope."""

    name: str = Field(
        ...,
        min_length=1,
        description="Knowledge base name in 'namespace#name' or 'name' format.",
    )
    folder_ids: Optional[List[int]] = Field(
        default=None,
        description=(
            "Folder IDs to restrict this knowledge base. Use [0] for root-level "
            "documents. Omit for full knowledge-base access."
        ),
    )
    document_ids: Optional[List[int]] = Field(
        default=None,
        description="Document IDs to restrict this knowledge base.",
    )
    include_subfolders: bool = Field(
        default=True,
        description="Whether folder_ids include descendant folders.",
    )


class WegentTool(BaseModel):
    """Custom Wegent tool configuration.

    Supported tool types:
    - wegent_chat_bot: Enable all server-side capabilities (recommended)
      Includes: deep thinking with web search, server MCP tools, and message enhancement
    - wegent_code_bot: Enable code task with git repository
      Allows the agent to work on code in a specified git repository
    - mcp: Custom MCP server configuration
      Allows connecting to user-provided MCP servers for additional tools
    - skill: Preload specific skills for the bot
    - knowledge_base: Enable knowledge base RAG for this request
      Allows querying specific knowledge bases by name

    Note:
    - Bot/Ghost MCP tools are always available by default (no user tool needed)
    - Use wegent_chat_bot to enable full server-side capabilities
    - Use wegent_code_bot to enable code tasks with a git repository
    - Use mcp type with mcp_servers to add custom MCP servers
    - Use skill type with skills to preload specific skills
    - Use knowledge_base type with knowledge_base_names to enable RAG on specific KBs

    Examples:
        # Enable all server-side capabilities
        {"type": "wegent_chat_bot"}

        # Enable code task with git repository
        {
            "type": "wegent_code_bot",
            "workspace": {
                "git_url": "https://github.com/user/repo.git",
                "branch": "main"
            }
        }

        # Add custom MCP servers (standard format)
        {
            "type": "mcp",
            "mcp_servers": [
                {
                    "my-server": {"url": "http://...", "type": "http"},
                    "another": {"url": "http://...", "type": "sse"}
                }
            ]
        }

        # Preload specific skills
        {"type": "skill", "preload_skills": ["skill_a", "skill_b"]}

        # Enable knowledge base RAG with specific KBs
        {
            "type": "knowledge_base",
            "knowledge_base_names": ["default#my_kb", "org#team_kb"]
        }
    """

    type: str = Field(
        ...,
        description="Tool type: 'wegent_chat_bot' (server capabilities), 'wegent_code_bot' (code task with git repo), 'mcp' (custom MCP servers), 'skill' (preload skills), or 'knowledge_base' (KB RAG)",
    )
    mcp_servers: Optional[List[Dict[str, Any]]] = Field(
        default=None,
        description="List containing a dict of MCP server configs: [{name: {url, type, headers}, ...}]. Required when type='mcp'",
    )
    preload_skills: Optional[List[str]] = Field(
        default=None,
        description="List of skill names to preload. Required when type='skill'",
    )
    workspace: Optional[WorkspaceConfig] = Field(
        default=None,
        description="Workspace configuration for code tasks. Required when type='wegent_code_bot'",
    )
    knowledge_base_names: Optional[List[str]] = Field(
        default=None,
        description="List of knowledge base names in 'namespace#name' format. Required when type='knowledge_base'",
    )
    knowledge_base_refs: Optional[List[KnowledgeBaseRefConfig]] = Field(
        default=None,
        description="Knowledge base refs with optional folder/document scope.",
    )
    folder_ids: Optional[List[int]] = Field(
        default=None,
        description="Single-KB compatibility scope. Only valid with one knowledge_base_names entry.",
    )
    document_ids: Optional[List[int]] = Field(
        default=None,
        description="Single-KB compatibility scope. Only valid with one knowledge_base_names entry.",
    )
    include_subfolders: bool = Field(
        default=True,
        description="Whether top-level folder_ids include descendant folders.",
    )


class InputTextContent(BaseModel):
    """Text content in input message."""

    type: Literal["input_text", "output_text"] = "input_text"
    text: str


class InputItem(BaseModel):
    """Input item for conversation history."""

    type: Literal["message"] = "message"
    role: Literal["user", "assistant"]
    content: Union[str, List[InputTextContent]]


class ReasoningConfig(BaseModel):
    """Configuration for model reasoning/thinking.

    Compatible with OpenAI's reasoning configuration for o-series and gpt-5 models.

    Examples:
        # High reasoning effort (more thorough thinking)
        {"effort": "high"}

        # Medium reasoning effort (default for most reasoning models)
        {"effort": "medium"}

        # Low reasoning effort (faster responses)
        {"effort": "low"}

        # Disable reasoning for gpt-5.1 models
        {"effort": "none"}

        # With summary output
        {"effort": "medium", "summary": "concise"}
    """

    effort: Literal[
        "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"
    ] = Field(
        default="medium",
        description="Constrains effort on reasoning. Supported values: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'. "
        "Reducing reasoning effort can result in faster responses and fewer tokens used on reasoning. "
        "gpt-5.1 defaults to 'none'. Models before gpt-5.1 default to 'medium'.",
    )
    summary: Literal["auto", "concise", "detailed"] = Field(
        default="auto",
        description="A summary of the reasoning performed by the model. "
        "One of 'auto', 'concise', or 'detailed'.",
    )


class GenerationOptions(BaseModel):
    """Request-scoped image or video generation options."""

    model_config = ConfigDict(extra="forbid")

    size: Optional[str] = Field(
        default=None,
        min_length=1,
        description="Image output size, for example '1024x1024'.",
    )
    resolution: Optional[str] = Field(
        default=None,
        min_length=1,
        description="Video output resolution, for example '1080p'.",
    )
    ratio: Optional[str] = Field(
        default=None,
        min_length=1,
        description="Video aspect ratio, for example '16:9'.",
    )
    duration: Optional[int] = Field(
        default=None,
        gt=0,
        description="Video duration in seconds.",
    )
    generation_mode_id: Optional[str] = Field(
        default=None,
        min_length=1,
        description="Video generation mode identifier.",
    )


class WegentOptions(BaseModel):
    """Wegent-specific request options for Responses API."""

    include_task_context: bool = Field(
        default=False,
        description="Whether to emit the Wegent extension event response.task_context in streaming mode.",
    )
    generation: Optional[GenerationOptions] = Field(
        default=None,
        description="Request-scoped image or video generation options.",
    )


class WegentExecution(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["wegent"]
    device_id: Optional[
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]
    ] = Field(
        default=None,
        description=(
            "Traditional executor device ID for Wegent Team execution. "
            "Continuations inherit the previous response device binding."
        ),
    )


class ResponseCreateInput(BaseModel):
    """Request schema for creating a response."""

    execution: Optional[WegentExecution] = None

    model: str = Field(
        ..., description="Format: namespace#team_name or namespace#team_name#model_id"
    )
    input: Union[str, List[InputItem]] = Field(
        ..., description="User input prompt or conversation history"
    )
    previous_response_id: Optional[str] = Field(
        default=None, description="Previous response ID for follow-up"
    )
    stream: bool = Field(
        default=False, description="Whether to enable streaming output"
    )
    tools: Optional[List[WegentTool]] = Field(
        default=None,
        description="Wegent custom tools: [{'type': 'wegent_chat_bot'}] to enable all server-side capabilities",
    )
    background: bool = Field(
        default=False,
        description="If True, return immediately with 'in_progress' status and run task in background",
    )
    omit_mcp_binary_output: bool = Field(
        default=False,
        description="If True, replace base64 media payloads (images, audio, video) "
        "in MCP tool output with a compact placeholder such as "
        "'<image/jpeg payload omitted: 2048 bytes>' instead of returning the raw "
        "bytes. Disabled by default, so existing callers keep receiving the raw "
        "MCP tool output.",
    )
    reasoning: Optional[ReasoningConfig] = Field(
        default=None,
        description="Configuration for model reasoning/thinking. Supported for gpt-5 and o-series models. "
        "Controls reasoning effort and summary output.",
    )
    attachment_ids: Optional[conlist(conint(ge=1), max_length=MAX_ATTACHMENT_IDS)] = (
        Field(
            default=None,
            description="List of attachment context IDs from POST /v1/attachments/upload. "
            "Attachments will be linked to this request and included in the context. "
            f"Maximum {MAX_ATTACHMENT_IDS} attachments, each ID must be a positive integer.",
        )
    )
    project_id: Optional[int] = Field(
        default=None,
        description="Project group ID the created task is filed under. "
        "When omitted, the task falls back to the default API source group.",
    )
    wegent_options: Optional[WegentOptions] = Field(
        default=None,
        description="Optional Wegent-specific extensions for the Responses API.",
    )


class OutputTextContent(BaseModel):
    """Text content in output message."""

    type: Literal["output_text", "reasoning"] = "output_text"
    text: str
    annotations: List[Any] = Field(default_factory=list)


class OutputMessage(BaseModel):
    """Output message from the model."""

    type: Literal["message"] = "message"
    id: str  # Format: msg_{subtask_id}
    status: Literal["in_progress", "completed", "incomplete"]
    role: Literal["assistant", "user"]
    content: List[OutputTextContent]


class FunctionCallOutputItem(BaseModel):
    """Function call output item."""

    type: Literal["function_call"] = "function_call"
    id: str
    call_id: str
    name: str
    arguments: str


class MCPCallOutputItem(BaseModel):
    """MCP call output item."""

    type: Literal["mcp_call"] = "mcp_call"
    id: str
    name: str
    server_label: str
    arguments: str
    status: str
    output: Optional[Any] = None


class ShellCallAction(BaseModel):
    """Shell call action payload."""

    commands: List[str] = Field(default_factory=list)
    timeout_ms: Optional[int] = None
    max_output_length: Optional[int] = None


class ShellCallOutputItem(BaseModel):
    """Shell call output item."""

    type: Literal["shell_call"] = "shell_call"
    id: str
    call_id: str
    status: str
    action: ShellCallAction
    name: str
    input: Dict[str, Any] = Field(default_factory=dict)


class ImageGenerationCallOutputItem(BaseModel):
    """Generated image output item."""

    type: Literal["image_generation_call"] = "image_generation_call"
    id: str
    status: Literal["in_progress", "completed", "failed"]
    image_urls: List[str] = Field(default_factory=list)
    image_download_urls: List[str] = Field(default_factory=list)
    image_attachment_ids: List[int] = Field(default_factory=list)
    metadata: Dict[str, Any] = Field(default_factory=dict)


class VideoGenerationCallOutputItem(BaseModel):
    """Wegent extension output item for generated video."""

    type: Literal["wegent_video_generation_call"] = "wegent_video_generation_call"
    id: str
    status: Literal["in_progress", "completed", "failed"]
    video_url: Optional[str] = None
    video_attachment_id: Optional[int] = None
    metadata: Dict[str, Any] = Field(default_factory=dict)


ResponseOutputItem = Union[
    OutputMessage,
    FunctionCallOutputItem,
    MCPCallOutputItem,
    ShellCallOutputItem,
    ImageGenerationCallOutputItem,
    VideoGenerationCallOutputItem,
]


class ResponseError(BaseModel):
    """Error information when response fails."""

    code: str
    message: str


class ResponseObject(BaseModel):
    """Response object compatible with OpenAI Responses API."""

    id: str  # Format: resp_{task_id}
    object: Literal["response"] = "response"
    created_at: int  # Unix timestamp
    status: Literal[
        "completed", "failed", "in_progress", "cancelled", "queued", "incomplete"
    ]
    error: Optional[ResponseError] = None
    model: str  # The model string from request
    output: List[ResponseOutputItem] = Field(default_factory=list)
    pending_user_input: Optional[bool] = None
    pending_user_input_payload: Optional[Dict[str, Any]] = None
    previous_response_id: Optional[str] = None
    # The task's project group id, echoed after `previous_response_id`.
    project_id: Optional[int] = None


class ResponseDeletedObject(BaseModel):
    """Response object for delete operation."""

    id: str
    object: Literal["response"] = "response"
    deleted: bool = True


# ============================================================
# Streaming Event Schemas (OpenAI v1/responses SSE format)
# ============================================================


class StreamingResponseCreated(BaseModel):
    """Event when response is created."""

    type: Literal["response.created"] = "response.created"
    response: ResponseObject


class StreamingOutputItemAdded(BaseModel):
    """Event when output item is added."""

    type: Literal["response.output_item.added"] = "response.output_item.added"
    output_index: int
    item: dict  # Contains type, role, content (empty)


class StreamingContentPartAdded(BaseModel):
    """Event when content part is added."""

    type: Literal["response.content_part.added"] = "response.content_part.added"
    output_index: int
    content_index: int
    part: dict  # Contains type and text (empty)


class StreamingOutputTextDelta(BaseModel):
    """Event for text delta."""

    type: Literal["response.output_text.delta"] = "response.output_text.delta"
    output_index: int
    content_index: int
    delta: str


class StreamingOutputTextDone(BaseModel):
    """Event when text output is done."""

    type: Literal["response.output_text.done"] = "response.output_text.done"
    output_index: int
    content_index: int
    text: str


class StreamingContentPartDone(BaseModel):
    """Event when content part is done."""

    type: Literal["response.content_part.done"] = "response.content_part.done"
    output_index: int
    content_index: int
    part: dict


class StreamingOutputItemDone(BaseModel):
    """Event when output item is done."""

    type: Literal["response.output_item.done"] = "response.output_item.done"
    output_index: int
    item: dict


class StreamingResponseCompleted(BaseModel):
    """Event when response is completed."""

    type: Literal["response.completed"] = "response.completed"
    response: ResponseObject


class StreamingResponseFailed(BaseModel):
    """Event when response fails."""

    type: Literal["response.failed"] = "response.failed"
    response: ResponseObject
