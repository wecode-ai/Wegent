export type RuntimeName = "codex" | "claude_code" | "claude" | string;

export interface RuntimeTaskAddress {
  deviceId: string;
  taskId: string;
  runtime?: RuntimeName;
  threadId?: string | null;
  workspacePath?: string | null;
  workspaceKind?: "workspace" | "worktree" | "chat" | string | null;
  worktreeId?: string | null;
  runtimeHandle?: Record<string, unknown> | null;
  /** Presentation context for an execution opened from an Issue. */
  issueExecution?: { projectId: string; issueId: string };
  /** Read authority is resolved server-side from this Issue's durable binding. */
  projectSession?: { projectId: string; issueId: string };
}

export interface RuntimeMessageSource {
  source: "im" | "manual" | string;
  external_id?: string | null;
  channel_type?: string | null;
  channel_label?: string | null;
  channel_id?: number | null;
  conversation_id?: string | null;
  sender_id?: string | null;
  message_id?: string | null;
}

export interface RuntimeMessagePresentationReference {
  start: number;
  end: number;
  href: string;
}

export interface RuntimeQuestionReply {
  questionItemId: string
  questionId: string
  interactionScope?: string
  answer: string
}

export interface NormalizedRuntimeMessage {
  questionReplies?: RuntimeQuestionReply[]
  id: string;
  clientUserMessageId?: string | null;
  client_user_message_id?: string | null;
  role: "user" | "assistant" | "system" | string;
  content: string;
  presentationReferences?: RuntimeMessagePresentationReference[] | null;
  presentation_references?: RuntimeMessagePresentationReference[] | null;
  contentTruncated?: boolean | null;
  content_truncated?: boolean | null;
  contentOriginalChars?: number | null;
  content_original_chars?: number | null;
  messageIndex?: number | null;
  message_index?: number | null;
  subtaskId?: string | number | null;
  turnId?: string | null;
  turn_id?: string | null;
  status?: string | null;
  error?: string | null;
  errorType?: string | null;
  errorCode?: string | null;
  errorInfo?: import("./api-types").ChatErrorInfo | null;
  error_info?: import("./api-types").ChatErrorInfo | null;
  error_type?: string | null;
  createdAt?: string | number | null;
  completedAt?: string | number | null;
  completed_at?: string | number | null;
  stoppedNotice?: boolean | null;
  stopped_notice?: boolean | null;
  runtimeGuidance?: boolean | null;
  runtime_guidance?: boolean | null;
  suppressedUserMessage?: boolean | null;
  suppressed_user_message?: boolean | null;
  runtimeGoalRequest?: boolean | null;
  runtime_goal_request?: boolean | null;
  source?: RuntimeMessageSource | null;
  attachments?: RuntimeTranscriptAttachment[];
  blocks?: ChatBlock[];
  fileChanges?: TurnFileChangesSummary | null;
  file_changes?: TurnFileChangesSummary | null;
  references?: CodexReference[] | null;
  memoryCitations?: CodexMemoryCitation[] | null;
  memory_citations?: CodexMemoryCitation[] | null;
  memoryCitation?: CodexMemoryCitation | null;
  memory_citation?: CodexMemoryCitation | null;
}

export interface RuntimeTurnNavigationItem {
  id: string;
  userMessageId?: string | null;
  turnId?: string | null;
  turnIndex: number;
  messageIndex: number;
  cursor?: string | null;
  promptPreview: string;
  responsePreview?: string | null;
}

export interface CodexReference {
  path: string;
  title?: string | null;
  lineStart?: number | null;
  lineEnd?: number | null;
}

export interface CodexMemoryCitationEntry {
  path: string;
  lineStart?: number | null;
  line_start?: number | null;
  lineEnd?: number | null;
  line_end?: number | null;
  note?: string | null;
}

export interface CodexMemoryCitation {
  entries?: CodexMemoryCitationEntry[];
  rolloutIds?: string[];
  rollout_ids?: string[];
  threadIds?: string[];
  thread_ids?: string[];
}

export interface RuntimeTranscriptResponse {
  /** Explicit executor receipts for the client IDs queried by a recovery read. */
  acceptedClientUserMessageIds?: string[];
  handoffSegments?: import("./runtime-task-api-types").HandoffSegmentRecord[];
  runtimeTurns?: RuntimeTranscriptTurn[] | null;
  supersededTurnIds?: string[];
  origin?: import("./runtime-task-api-types").RuntimeTaskOrigin;
  historyUnavailable?: boolean;
  /** Close time of the last reclaimed assistant session, in milliseconds. */
  historyPrunedThrough?: number | null;
  taskId?: string;
  threadId?: string | null;
  workspacePath: string;
  runtime: RuntimeName;
  running?: boolean;
  title?: string | null;
  messages: NormalizedRuntimeMessage[];
  turns: RuntimeTranscriptTurn[];
  contextUsage?: RuntimeContextUsage | null;
  fullContent?: boolean;
  turnNavigation?: RuntimeTurnNavigationItem[];
  rangeStart?: number | null;
  rangeEnd?: number | null;
  hasMoreBefore?: boolean;
  beforeCursor?: string | null;
  hasMoreAfter?: boolean;
  afterCursor?: string | null;
  parseError?: string | null;
}

export interface RuntimeTranscriptTurn {
  /** Zero for the active session, negative for preceding sessions. */
  sessionOffset?: number;
  /** Ordering witness only; never replaces the lifecycle of a loaded turn. */
  orderOnly?: boolean;
  id: string;
  source?: import("./workbench-message-reducer").MessageSource;
  position?: number;
  items: RuntimeTranscriptTurnItem[];
  itemMerge?: "prepend";
  messageIndex?: number | null;
  status?: string;
  runtimeStatus?: string | null;
  startedAt?: string | number | null;
  durationMs?: number | null;
  completedAt?: string | number | null;
  error?: string | null;
  errorType?: string | null;
  errorInfo?: import("./api-types").ChatErrorInfo | null;
  stoppedNotice?: boolean | null;
  fileChanges?: TurnFileChangesSummary | null;
  references?: CodexReference[] | null;
  memoryCitations?: CodexMemoryCitation[] | null;
}

export type RuntimeTranscriptTurnItem = { position?: number | null } & (
  | {
      id: string;
      type: "user_message";
      message: NormalizedRuntimeMessage;
    }
  | {
      id: string;
      type: "assistant_text";
      content: string;
      createdAt?: string | number | null;
    }
  | {
      id: string;
      type: "block";
      block: ChatBlock;
    }
);

export interface RuntimeTranscriptRequest extends RuntimeTaskAddress {
  /** Complete cached history ending in this completed segment. */
  knownCompletedHandoffSegmentId?: string;
  /** Claude edits keep the segment ID but fork the native session. */
  knownCompletedHandoffSessionId?: string;
  /** Query acceptance independently of which history bodies are loaded. */
  reconcileClientUserMessageIds?: string[];
  /** Scope superseded turn IDs to the cached turns of a paginating viewer. */
  reconcileSupersededTurnIds?: string[];
  limit?: number;
  beforeCursor?: string | null;
  afterCursor?: string | null;
  refresh?: boolean;
  includeFullContent?: boolean;
  conversationContextOnly?: boolean;
  navigationOnly?: boolean;
  interactionHistoryOnly?: boolean;
}

export interface RuntimeTranscriptSearchRequest extends RuntimeTaskAddress {
  query: string;
  limit?: number;
  outcomeOnly?: boolean
}

export interface RuntimeTranscriptSearchMatch {
  messageId?: string;
  itemId?: string;
  /** Stable identity of the Markdown render region, independent of message projection. */
  regionId?: string;
  /** Half-open UTF-16 range in the original visible region text. */
  range?: { start: number; end: number };
  turnId?: string;
  /** Question labels required to resolve this reply's visible occurrences. */
  replyQuestions?: string[];
  occurrence: number;
  cursor: string;
}

export interface RuntimeTranscriptSearchResponse {
  matches: RuntimeTranscriptSearchMatch[];
  totalMatches: number;
  isCapped: boolean;
}

export interface RuntimeTokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface RuntimeContextUsage {
  total: RuntimeTokenUsageBreakdown;
  last: RuntimeTokenUsageBreakdown;
  /** Context window the reported usage is measured against, excluding the model's output budget. */
  modelContextWindow: number;
}

export type TurnFileChangesStatus =
  | "active"
  | "reverted"
  | "conflicted"
  | "artifact_missing";

export interface TurnFileChangeItem {
  old_path?: string | null;
  path: string;
  change_type: "created" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
}

export interface TurnFileChangesSummary {
  version: 1;
  status: TurnFileChangesStatus;
  artifact_id: string;
  device_id: string;
  workspace_path: string;
  file_count: number;
  additions: number;
  deletions: number;
  files: TurnFileChangeItem[];
  reverted_at?: string | null;
  diff?: string;
  revertible?: boolean;
}

export type ChatBlockType =
  | "text"
  | "tool"
  | "thinking"
  | "plan"
  | "error"
  | "guidance"
  | "subagent"
  | "file_changes";

export interface ChatBlock {
  id: string;
  type: ChatBlockType;
  content?: string;
  contentTruncated?: boolean;
  contentOriginalChars?: number;
  tool_use_id?: string;
  tool_name?: string;
  plugin_id?: string;
  mcp_server?: string;
  tool_input?: Record<string, unknown>;
  tool_output?: unknown;
  tool_output_truncated?: boolean;
  tool_output_original_bytes?: number;
  parent_tool_use_id?: string;
  parentToolUseId?: string;
  agent_type?: string;
  agentType?: string;
  agent_id?: string;
  agentId?: string;
  agent_thread_id?: string;
  agentThreadId?: string;
  agent_path?: string;
  agentPath?: string;
  agent_status?: "running" | "done" | "interrupted";
  agentStatus?: "running" | "done" | "interrupted";
  title?: string;
  description?: string;
  output?: string;
  summary?: string;
  children?: ChatBlock[];
  render_payload?: unknown;
  renderPayload?: unknown;
  file_changes?: TurnFileChangesSummary;
  fileChanges?: TurnFileChangesSummary;
  status?: "generating_arguments" | "pending" | "streaming" | "done" | "error";
  timestamp?: number | string | null;
  created_at?: number | string | null;
  createdAt?: number | string | null;
  completed_at?: number | string | null;
  completedAt?: number | string | null;
}

export type AttachmentStatus = "uploading" | "parsing" | "ready" | "failed";

export interface RuntimeWorkspaceFileReference {
  device_id: string;
  workspace_path: string;
  path: string;
}

export interface Attachment {
  id: number;
  filename: string;
  file_size: number;
  mime_type: string;
  status: AttachmentStatus;
  text_length?: number | null;
  text_preview?: string | null;
  text_content?: string | null;
  error_message?: string | null;
  error_code?: string | null;
  subtask_id?: string | null;
  file_extension: string;
  created_at: string;
  local_preview_url?: string;
  local_path?: string;
  workspace_file?: RuntimeWorkspaceFileReference;
  image_width?: number;
  image_height?: number;
  image_markup_comments?: ImageMarkupComment[];
  ui_group_id?: string;
  ui_group_role?: "primary" | "companion";
  ui_kind?: "appshot" | "pasted-text";
}

type RuntimeTranscriptAttachment = Omit<
  Attachment,
  "mime_type" | "file_extension"
> & {
  mime_type?: string | null;
  file_extension?: string | null;
};

export interface ImageMarkupComment {
  x: number;
  y: number;
  text: string;
}

export interface RequestUserInputResponseAnswer {
  answers: string[];
  attachments?: Attachment[];
}

export interface RequestUserInputResponse {
  questionTargets?: Record<string, Omit<RuntimeQuestionReply, 'answer'>>
  delivery?: "async";
  requestId?: number | string;
  request_id?: number | string;
  itemId?: string;
  item_id?: string;
  /** Identifies the turn that owns a reusable runtime request ID. */
  interactionScope?: string;
  answers: Record<string, RequestUserInputResponseAnswer>;
}

export interface RequestUserInputOption {
  label?: string;
  description?: string;
  value?: string;
}

export interface RequestUserInputQuestion {
  id?: string;
  header?: string;
  question?: string;
  question_context?: string;
  multi_select?: boolean;
  is_other?: boolean;
  isOther?: boolean;
  options?: RequestUserInputOption[];
}

export interface RequestUserInputPayload {
  kind?: string;
  request_id?: number | string;
  requestId?: number | string;
  item_id?: string;
  itemId?: string;
  interactionKind?: string;
  interaction_kind?: string;
  interactionScope?: string;
  interactionStatus?: "pending" | "answered" | "cancelled" | "expired";
  expiresAtUnixMs?: number;
  settledAtUnixMs?: number;
  mode?: "url" | "form";
  url?: string;
  elicitationId?: string;
  serverName?: string;
  message?: string;
  approvalKind?: string;
  approval_kind?: string;
  /** Arguments supplied by the native tool approval, bound to this request. */
  toolArguments?: Record<string, unknown>;
  toolTitle?: string;
  /** ACP tool-call kind supplied by the provider. */
  toolKind?: string;
  /** Tool identity correlated by the host with the current native MCP call. */
  toolName?: string;
  /** Exact current native call correlated with this approval. */
  toolCallId?: string;
  /** `async` marks a Codex question answered by the next user message. */
  delivery?: string;
  command?: string;
  cwd?: string;
  reason?: string;
  grantRoot?: string;
  grant_root?: string;
  questions?: RequestUserInputQuestion[];
  response?: RequestUserInputResponse;
  requestUserInputResponse?: RequestUserInputResponse;
  request_user_input_response?: RequestUserInputResponse;
}
