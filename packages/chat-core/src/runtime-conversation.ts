import type {
  Attachment,
  CodexMemoryCitation,
  CodexReference,
  TurnFileChangesSummary,
} from "./runtime";
import type { CodeCommentContext } from "./code-comment";
import type {
  BaseWorkbenchProcessingBlock,
  WorkbenchMessage as CoreWorkbenchMessage,
  WorkbenchMessageRole,
  WorkbenchMessageStatus,
  WorkbenchFileChangesBlock,
  WorkbenchPlanBlock,
  WorkbenchProcessingBlock,
  WorkbenchSubagentBlock,
  WorkbenchThinkingBlock,
  WorkbenchTextBlock,
  WorkbenchToolBlock,
  WorkbenchToolBlockStatus,
} from "./workbench-message-reducer";

export type MessageRole = WorkbenchMessageRole;
export type MessageStatus = WorkbenchMessageStatus;

export type ToolBlockStatus = WorkbenchToolBlockStatus;

export type BaseProcessingBlock = BaseWorkbenchProcessingBlock;

export type ToolBlock = WorkbenchToolBlock;

export type ThinkingBlock = WorkbenchThinkingBlock;

export type TextBlock = WorkbenchTextBlock;

export type PlanBlock = WorkbenchPlanBlock;

export type SubagentBlock = WorkbenchSubagentBlock<TurnFileChangesSummary>;

export type FileChangesBlock =
  WorkbenchFileChangesBlock<TurnFileChangesSummary>;

export type ProcessingBlock = WorkbenchProcessingBlock<TurnFileChangesSummary>;

export type MessageSource = NonNullable<CoreWorkbenchMessage["source"]>;

export type RuntimeWorkbenchMessageStatus =
  | WorkbenchMessageStatus
  | "cancelled";

export type RuntimeSubagentStatusState = "running" | "done" | "interrupted";

export interface RuntimeSubagentStatus {
  id: string;
  agentId: string;
  agentPath: string;
  agentName: string;
  status: RuntimeSubagentStatusState;
  kind?: string;
  updatedAtMs?: number | null;
}

export type WorkbenchMessage = Omit<
  CoreWorkbenchMessage<Attachment, TurnFileChangesSummary>,
  "blocks"
> & {
  blocks?: ProcessingBlock[];
  runtimeDisplayItems?: RuntimeAssistantDisplayItem[];
  runtimeItemId?: string;
  runtimeMessageIndex?: number | null;
  turnId?: string | null;
  runtimeStatus?: RuntimeWorkbenchMessageStatus | null;
  completedAt?: string | number | null;
  stoppedNotice?: boolean | null;
  runtimeGoalRequest?: boolean | null;
  runtimeClientUserMessageId?: string | null;
  runtimeGuidance?: boolean | null;
  suppressedUserMessage?: boolean | null;
  runtimeGuidanceSplitBefore?: boolean | null;
  runtimeGuidanceContinuation?: boolean | null;
  codeComments?: CodeCommentContext[] | null;
  references?: CodexReference[] | null;
  memoryCitations?: CodexMemoryCitation[] | null;
};

export function isFailedClaudeEdit(message: WorkbenchMessage): boolean {
  return (
    message.role === "assistant" &&
    message.status === "failed" &&
    ((message.turnId ?? message.subtaskId)?.startsWith("edit:") ?? false)
  );
}

export type RuntimeAssistantDisplayItem =
  | {
      id: string;
      type: "assistant_text";
      content: string;
    }
  | {
      id: string;
      type: "block";
    };

type NativePosition = Pick<
  RuntimeConversationTurn,
  'sessionOffset' | 'position' | 'runtimeMessageIndex'
>

// Cached and frozen pages share task-wide indexes. A partial frozen page
// cannot relabel the earlier cached rows when native positions restart.
export function nativePositionSession(entry: NativePosition, unindexedSession = 0): number {
  return entry.sessionOffset ?? (entry.runtimeMessageIndex === undefined ? unindexedSession : -1)
}

export function nativePositionValue(entry: NativePosition): number | undefined {
  return entry.runtimeMessageIndex ?? entry.position
}

export function compareNativePositions(
  left: NativePosition,
  right: NativePosition,
): number {
  return (
    nativePositionSession(left) - nativePositionSession(right) ||
    (nativePositionValue(left) ?? Infinity) - (nativePositionValue(right) ?? Infinity) ||
    0
  );
}

export interface RuntimeConversationTurn {
  /** Zero for the active session, negative for preceding sessions. */
  sessionOffset?: number;
  /** Ordering witness only; never replaces the lifecycle of a loaded turn. */
  orderOnly?: boolean;
  id: string | null;
  source?: import("./workbench-message-reducer").MessageSource;
  position?: number;
  clientUserMessageId?: string;
  runtimeMessageIndex?: number;
  itemMerge?: "prepend";
  items: RuntimeConversationItem[];
  status: RuntimeWorkbenchMessageStatus;
  connectorAuth?: import("./api-types").ConnectorAuthRequest;
  startedAt?: number;
  durationMs?: number;
  completedAt?: string | number | null;
  error?: string;
  errorType?: string;
  errorInfo?: import("./api-types").ChatErrorInfo;
  stoppedNotice?: boolean | null;
  contentTruncated?: boolean;
  streamingThinkingContent?: string;
  fileChanges?: TurnFileChangesSummary;
  references?: CodexReference[];
  memoryCitations?: CodexMemoryCitation[];
}

export type RuntimeConversationItem = { position?: number } & (
  | {
      id: string;
      type: "user_message";
      message: WorkbenchMessage & { role: "user" };
    }
  | {
      id: string;
      type: "assistant_text";
      content: string;
      streamTextOffset?: number;
      createdAt: string;
    }
  | {
      id: string;
      type: "block";
      block: ProcessingBlock;
    }
);

export type RuntimePaneMessageAction =
  import("./workbench-message-reducer").WorkbenchMessageAction<
    import("./runtime").Attachment,
    import("./runtime").TurnFileChangesSummary
  >;
