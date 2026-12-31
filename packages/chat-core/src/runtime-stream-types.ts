import type {
  RuntimeContextUsage,
  TurnFileChangesSummary,
  ChatBlock,
} from "./runtime";
import type { ModelType } from "./models";
export interface RuntimeGoal {
  threadId: string;
  objective: string;
  status: RuntimeGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface RuntimeTurnUpdatedPayload {
  task?: import("./runtime-task-api-types").RuntimeTaskSummary;
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  threadId?: string;
  turnId?: string;
  status: RuntimeTurnUpdateStatus;
}

export type RuntimeSupervisorReviewMode = "fast" | "deep";
export type RuntimeSupervisorTriggerMode =
  | "interval"
  | "on_turn_complete"
  | "manual";

export interface RuntimeSupervisorReviewTargets {
  filePaths?: string[];
  commitRange?: string;
  includeUntracked?: boolean;
}

export interface RuntimeSupervisorState {
  mode: RuntimeSupervisorMode;
  status: RuntimeSupervisorStatus;
  instructions: string;
  modelSelection?: ModelSelectionConfig | null;
  intervalSeconds?: number;
  reviewMode?: RuntimeSupervisorReviewMode;
  triggerMode?: RuntimeSupervisorTriggerMode;
  reviewTargets?: RuntimeSupervisorReviewTargets | null;
  baselineCommitOid?: string | null;
  maxAutoCorrectionsPerUserTurn?: number;
  consecutiveAutoCorrections?: number;
  dataEgressAcknowledged?: boolean;
  lastEvaluatedAt?: number | null;
  lastError?: string | null;
  suggestions: RuntimeSupervisorSuggestion[];
}

export interface RuntimeTaskTitleUpdatedPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  title: string;
}

export interface ChatChunkPayload {
  taskId?: string;
  subtaskId?: string;
  itemId?: string;
  content: string;
  contentMode?: "delta" | "snapshot";
  discardedItemIds?: string[];
  offset?: number;
  result?: ChatResultPayload;
  deviceId?: string;
  /** Native turn identity when a usage-only chunk has no subtask identity. */
  turnId?: string;
}

export interface ChatDonePayload {
  task?: import("./runtime-task-api-types").RuntimeTaskSummary;
  taskId?: string;
  subtaskId?: string;
  offset?: number;
  result: ChatResultPayload;
  deviceId?: string;
}

export interface ChatErrorPayload {
  connectorAuth?: unknown;
  task?: import("./runtime-task-api-types").RuntimeTaskSummary;
  taskId?: string;
  subtaskId?: string;
  error: string;
  type?: string;
  errorInfo?: import("./api-types").ChatErrorInfo;
  deviceId?: string;
  shellType?: string;
  startedAt?: number;
  durationMs?: number;
}

export interface ChatRecoveredPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  turnId: string;
}

export interface ChatStartPayload {
  task?: import("./runtime-task-api-types").RuntimeTaskSummary;
  taskId?: string;
  subtaskId?: string;
  clientUserMessageId?: string;
  runtimeGeneratedUserMessage?: {
    id: string;
    message: string;
    attachments?: import("./runtime").Attachment[];
    createdAt: number;
    source: Record<string, unknown>;
  };
  bot_name?: string;
  shellType?: string;
  deviceId?: string;
}

export interface ChatBlockCreatedPayload {
  taskId?: string;
  subtaskId?: string;
  block: ChatBlock;
  deviceId?: string;
  replacesItemId?: string;
}

export interface ChatBlockUpdatedPayload {
  taskId?: string;
  subtaskId?: string;
  blockId: string;
  content?: string;
  contentDelta?: string;
  contentOffset?: number;
  toolOutput?: unknown;
  toolOutputDelta?: string;
  toolOutputTruncated?: boolean;
  toolOutputOriginalBytes?: number;
  tool_output_truncated?: boolean;
  tool_output_original_bytes?: number;
  toolInput?: Record<string, unknown>;
  toolInputDelta?: string;
  renderPayload?: unknown;
  fileChanges?: TurnFileChangesSummary;
  output?: string;
  summary?: string;
  parentToolUseId?: string;
  agentStatus?: "running" | "done" | "interrupted";
  status?: ChatBlock["status"] | "running";
  completedAt?: number;
  durationMs?: number;
  deviceId?: string;
}

export interface RuntimeGoalEventPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  threadId?: string;
  turnId?: string;
  goal?: RuntimeGoal | null;
}

export interface RuntimePlanEventPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  threadId?: string;
  turnId?: string;
  explanation?: string;
  plan: RuntimePlanStep[];
}

export interface RuntimeGuidanceAppliedPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  guidanceId: string;
  clientGuidanceId?: string;
  message: string;
  source?: import("./workbench-message-reducer").MessageSource;
  appliedAtMs: number;
}

export interface RuntimeSubagentActivityPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  agentPath: string;
  agentId?: string;
  agentName?: string;
  agentThreadId?: string;
  kind?: string;
  status?: string;
  occurredAtMs?: number;
}

export interface RuntimeSupervisorEventPayload {
  deviceId?: string;
  taskId?: string;
  task?: import("./runtime-task-api-types").RuntimeTaskSummary;
  supervisor: RuntimeSupervisorState | null;
}

export type RuntimeGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

export type RuntimeTurnUpdateStatus = "started" | "settled";

export type RuntimeSupervisorMode = "suggest" | "auto";

export type RuntimeSupervisorStatus =
  | "active"
  | "checking"
  | "error"
  | "disabled";

export interface ModelSelectionConfig {
  modelName: string;
  modelType?: ModelType | null;
  options?: Record<string, string>;
}

export interface RuntimeSupervisorSuggestion {
  id: string;
  message: string;
  rationale: string;
  status: RuntimeSupervisorSuggestionStatus;
  createdAt: number;
  resolvedAt?: number | null;
  sourceTurnId?: string | null;
}

export type ChatResultPayload = Record<string, unknown> & {
  startedAt?: number;
  started_at?: number;
  value?: string;
  itemId?: string;
  item_id?: string;
  error?: string;
  reasoningChunk?: string;
  blocks?: ChatBlock[];
  fileChanges?: TurnFileChangesSummary;
  contextUsage?: RuntimeContextUsage;
};

export interface RuntimePlanStep {
  step: string;
  status: RuntimePlanStepStatus;
}

export type RuntimeSupervisorSuggestionStatus =
  | "pending"
  | "accepted"
  | "dismissed"
  | "superseded";

export type RuntimePlanStepStatus = "pending" | "inProgress" | "completed";
export interface ChatStreamScope {
  deviceId?: string;
  taskId?: string;
}

export interface RuntimeTransportReplacedPayload {
  previousRuntimeInstanceId: string;
  runtimeInstanceId: string;
}

export interface RuntimeEventLaggedPayload {
  skipped: number;
}

export interface RuntimeWorkChangedBinding {
  type: "bound" | "unbound";
  projectStore: "local" | "backend";
  projectId: string;
  itemId?: string | null;
}

export interface RuntimeWorkChangedPayload {
  transcriptChanged?: boolean;
  deviceId?: string;
  taskId: string;
  archived?: boolean;
  archiveCleanup?: { workspacePath: string; errors: string[] };
  bindingChanged?: RuntimeWorkChangedBinding;
}

export interface ProjectTaskAssignedPayload {
  projectId: string;
  projectName: string;
  itemId: string;
  itemTitle: string;
  assignerName: string;
  projectStore?: "local" | "backend";
  assignmentId?: string;
  recipientUserId?: string;
}
export interface RuntimeTaskHandoffEventPayload {
  taskId?: string;
  subtaskId?: string;
  deviceId?: string;
  runtime?: import("./runtime").RuntimeName;
  segment?: import("./runtime-task-api-types").HandoffSegmentRecord | null;
  segments?: import("./runtime-task-api-types").HandoffSegmentRecord[];
  task?: import("./runtime-task-api-types").RuntimeTaskSummary | null;
}

export interface ChatStreamHandlers {
  scope?: ChatStreamScope;
  onChatStart?: (payload: ChatStartPayload) => void;
  onChatChunk?: (payload: ChatChunkPayload) => void;
  onChatDone?: (payload: ChatDonePayload) => void;
  onChatError?: (payload: ChatErrorPayload) => void;
  onChatRecovered?: (payload: ChatRecoveredPayload) => void;
  onBlockCreated?: (payload: ChatBlockCreatedPayload) => void;
  onBlockUpdated?: (
    payload: ChatBlockUpdatedPayload,
    snapshot?: ChatBlock,
  ) => void;
  acceptsToolSnapshotUpdates?: boolean;
  onSubagentActivity?: (payload: RuntimeSubagentActivityPayload) => void;
  onRuntimeTaskTitleUpdated?: (payload: RuntimeTaskTitleUpdatedPayload) => void;
  onRuntimeWorkChanged?: (payload: RuntimeWorkChangedPayload) => void;
  onRuntimeMessageSequenceChanged?: (payload: {
    taskId?: string;
    deviceId?: string;
    deliveredAttempt?: string;
  }) => void;
  onRuntimeGoalUpdated?: (payload: RuntimeGoalEventPayload) => void;
  onRuntimeGoalCleared?: (payload: RuntimeGoalEventPayload) => void;
  onRuntimeSupervisorUpdated?: (payload: RuntimeSupervisorEventPayload) => void;
  onRuntimeTaskHandoff?: (payload: RuntimeTaskHandoffEventPayload) => void;
  onRuntimeTurnUpdated?: (payload: RuntimeTurnUpdatedPayload) => void;
  onRuntimePlanUpdated?: (payload: RuntimePlanEventPayload) => void;
  onGuidanceApplied?: (payload: RuntimeGuidanceAppliedPayload) => void;
  onRuntimeEventLagged?: (payload: RuntimeEventLaggedPayload) => void;
  onRuntimeTransportReplaced?: (
    payload: RuntimeTransportReplacedPayload,
  ) => void;
  onWeworkNotification?: (payload?: {
    id: string;
    stored: boolean;
    standInStartFailure?: {
      userId: number;
      itemTitle: string;
      code: string;
      url: string;
    };
  }) => void;
  onProjectTaskAssigned?: (payload: ProjectTaskAssignedPayload) => void;
}
