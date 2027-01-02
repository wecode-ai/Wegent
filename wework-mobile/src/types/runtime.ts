export type DeviceStatus = 'online' | 'offline' | 'busy'
import type { ModelType, ModelOptions, UnifiedModel } from '../../../packages/chat-core/src/models'
import type {
  RuntimeAssistantDisplayItem,
  WorkbenchMessage,
} from '../../../packages/chat-core/src/runtime-conversation'
import type { Attachment, TurnFileChangesSummary } from '../../../packages/chat-core/src/runtime'
export type { Attachment }
export type { ModelType, ModelOptions, UnifiedModel }
export type { RunnerModel } from '../../../packages/collaboration/src/agent-form/runnerRouting'
export type {
  RequestUserInputPayload,
  RequestUserInputResponse,
} from '../../../packages/chat-core/src/runtime'

export interface UnifiedModelListResponse {
  data: UnifiedModel[]
}

export interface ModelSelectionConfig {
  modelName: string
  modelType?: ModelType | null
  options: ModelOptions
}

export interface ModelExecutionFields {
  modelId: string
  modelType: ModelType
  modelOptions: ModelOptions
}

export interface DeviceInfo {
  id: number
  device_id: string
  execution_target_id?: string | null
  runtime_instance_id?: string | null
  app_device_id?: string | null
  socket_device_id?: string | null
  runtime_routes?: import('../../../packages/chat-core/src/execution-project').DeviceRuntimeRoute[]
  name: string
  status: DeviceStatus
  device_type: 'local' | 'app' | 'cloud' | 'remote'
  bind_shell: 'claudecode' | 'openclaw'
  capabilities?: string[] | null
  runtime_features?:
    import('../../../packages/chat-core/src/execution-project').RuntimeFeatureSet | null
}

export interface DeviceListResponse {
  items: DeviceInfo[]
  error?: string
}

export type RuntimeTaskAddress =
  import('../../../packages/chat-core/src/runtime').RuntimeTaskAddress

export type TranscriptPageOptions = Pick<
  import('../../../packages/chat-core/src/runtime').RuntimeTranscriptRequest,
  'beforeCursor' | 'refresh' | 'limit'
>

export interface RuntimeTaskPinRequest {
  deviceId: string
  threadId: string
  pinned: boolean
  beforeThreadId?: string | null
}

export interface RuntimeSidebarMutationResponse {
  accepted: boolean
  deviceId: string
  error?: string | null
}

export interface RuntimeTaskRenameRequest {
  address: RuntimeTaskAddress
  title: string
}

export interface RuntimeTaskArchiveResponse {
  accepted: boolean
  taskId: string
  workspacePath?: string | null
  cleanupError?: string | null
  error?: string | null
}

export interface RuntimeTaskSummary extends Pick<
  import('../../../packages/chat-core/src/runtime-task-api-types').RuntimeTaskSummary,
  | 'executionState'
  | 'snapshotRevision'
  | 'interactionStatus'
  | 'supervisorCompletionPending'
  | 'goalStatus'
  | 'completedAt'
  | 'goalExecutionStatus'
  | 'error'
  | 'continuable'
  | 'threadStatus'
  | 'turnStatus'
> {
  taskId: string
  runtimeHandle?: Record<string, unknown> | null
  modelSelection?: ModelSelectionConfig | null
  optimistic?: boolean
  threadId?: string | null
  title: string
  runtime: string
  workspacePath: string
  workspaceKind?: string | null
  worktreeId?: string | null
  gitInfo?: Record<string, unknown> | null
  updatedAt?: string | number | null
  createdAt?: string | number | null
  running?: boolean
  status?: string | null
  pinned?: boolean
  pinnedOrder?: number | null
  sidebarOrder?: number | null
}

export interface RuntimeDeviceWorkspace {
  id?: number | null
  projectId?: number | null
  deviceId: string
  deviceName: string
  deviceStatus: DeviceStatus | string
  available: boolean
  workspacePath: string
  workspaceKind?: string | null
  worktreeId?: string | null
  label?: string | null
  workspaceSource?: string | null
  remoteHostId?: string | null
  repoRootFingerprint?: string | null
  mapped?: boolean
  tasks: RuntimeTaskSummary[]
}

export type RuntimeProjectRef =
  import('../../../packages/chat-core/src/runtime-task-api-types').RuntimeProjectRef

export interface RuntimeProjectWork {
  project: RuntimeProjectRef
  deviceWorkspaces: RuntimeDeviceWorkspace[]
  totalTasks?: number
}

export interface RuntimeWorkListResponse {
  localIssueQuestionsPending?: boolean
  projects: RuntimeProjectWork[]
  chats: RuntimeDeviceWorkspace[]
  totalTasks: number
}

export type RuntimeInputDelivery = Pick<
  import('../../../packages/chat-core/src/runtime-task-api-types').RuntimeSendRequest,
  'clientUserMessageId' | 'queueIfBusy' | 'conversationContext'
>

type RuntimeAssistantMetadata = Pick<
  WorkbenchMessage,
  | 'questionReplies'
  | 'runtimeClientUserMessageId'
  | 'runtimeStatus'
  | 'stoppedNotice'
  | 'runtimeGuidanceSplitBefore'
  | 'runtimeGuidanceContinuation'
>

export interface RuntimeTranscriptMessage extends RuntimeAssistantMetadata {
  contentTruncated?: boolean
  content_truncated?: boolean
  runtimeGuidance?: boolean | null
  id: string
  runtimeItemId?: string
  taskId?: string
  threadId?: string
  sessionOffset?: number
  role: 'user' | 'assistant' | 'system' | 'tool' | string
  content: string
  attachments?: Attachment[]
  clientUserMessageId?: string | null
  client_user_message_id?: string | null
  subtaskId?: string | number | null
  turnId?: string | null
  turn_id?: string | null
  status?: string | null
  error?: string | null
  errorType?: string | null
  error_type?: string | null
  blocks?: RuntimeChatBlock[] | null
  runtimeItems?: RuntimeAssistantDisplayItem[]
  durationMs?: number
  fileChanges?: RuntimeFileChangesSummary | null
  file_changes?: RuntimeFileChangesSummary | null
  createdAt?: string | number | null
  created_at?: string | number | null
  completedAt?: string | number | null
  completed_at?: string | number | null
}

export interface RuntimeTranscriptResponse {
  taskId: string
  threadId?: string | null
  workspacePath: string
  runtime: string
  title?: string | null
  running?: boolean
  messages: RuntimeTranscriptMessage[]
  supersededTurnIds?: string[]
  historyPrunedThrough?: number | null
  hasMoreBefore?: boolean
  beforeCursor?: string | null
}

export interface RuntimeAttachmentInput {
  attachmentIds?: number[]
  localAttachments?: Attachment[]
}

export interface RuntimeCreateRequest extends RuntimeAttachmentInput {
  schemaVersion: 2
  deviceId: string
  workspacePath?: string
  runtimeProjectKey?: string
  runtimeWorkspaceRoots?: string[]
  standaloneChatWorkspace?: boolean
  taskId: string
  runtime: 'codex'
  message: string
  clientUserMessageId: string
  title: string
  modelId: string
  modelType: ModelType
  modelOptions: ModelOptions
  initialGoal?: RuntimeGoalCreateInput
  execution?: {
    workspace: { source: 'git_worktree'; branch?: string }
  }
}

export interface RuntimeSendOptions extends RuntimeAttachmentInput {
  interrupt?: boolean
  guidanceCorrection?: import('../../../packages/chat-core/src/runtime-task-api-types').RuntimeGuidanceCorrection
  queueIfBusy?: boolean
  initialGoal?: RuntimeGoalCreateInput
}

export interface RuntimeGoalCreateInput {
  objective: string
  status?: 'active' | 'paused' | 'complete' | 'budgetLimited'
  tokenBudget?: number | null
}

export interface RuntimeAttachment {
  id: number
  filename: string
  fileSize: number
  mimeType: string
  localPath?: string
  workspaceFile?: Attachment['workspace_file']
}

export interface RuntimeUploadAsset {
  stageLocalImport?: (
    runtime: import('@/services/localRuntime').LocalRuntime,
    generation: number,
    importId: string,
    register: () => void
  ) => void
  signal?: AbortSignal
  uri: string
  name: string
  mimeType: string
  size?: number
}

export interface RuntimeComposerApp {
  id: string
  name: string
  description?: string | null
  logoUrl?: string | null
  reference: string
}

export interface RuntimeInstalledPlugin {
  metadata: {
    name?: string
    namespace?: string
  }
  spec: {
    source: {
      pluginKey: string
      catalogItemId?: string | null
      marketplace?: string | null
    }
    displayName: string
    description?: string
    installState: string
    enabled: boolean
    sourcePayload?: Record<string, unknown> | null
    components?: {
      apps?: RuntimePluginComponent[]
      templates?: RuntimePluginComponent[]
      commands?: RuntimePluginComponent[]
      skills?: RuntimePluginComponent[]
    }
    interface?: {
      logo?: string | null
      logoDark?: string | null
    } | null
  }
}

export interface RuntimePluginComponent {
  name: string
  path?: string | null
  description?: string | null
  materializedAppIds?: string[]
}

export interface RuntimeCreateResponse {
  accepted: boolean
  deviceId: string
  taskId: string
  workspacePath: string
  runtime: string
  status?: 'queued' | 'running'
  error?: string | null
}

export type RuntimeSendResponse =
  import('../../../packages/chat-core/src/runtime-task-api-types').RuntimeSendResponse

export interface RuntimeTaskCancelResponse {
  accepted: boolean
  taskId?: string
  workspacePath?: string | null
  error?: string | null
}

export interface RuntimeWorkspaceOpenResponse {
  accepted: boolean
  deviceId: string
  workspacePath: string
  runtime: string
  error?: string | null
}

export type { RuntimeWorktreePreflightResponse } from '../../../packages/chat-core/src/worktree-types'

export interface ConversationItem {
  pinThreadId?: string | null
  address: RuntimeTaskAddress
  /** Rows observed together can share a later device read without retaining the list. */
  inventorySnapshot?: number
  /** Live task identity supplies the path. Notifications use the next regular list for project metadata. */
  workspaceFromTask?: 'lookup' | 'notification'
  /** The inbox supplied a task address without a matching workspace list entry. */
  unlistedInboxTask?: { ownerId: number; roleId: string }
  sourceWorkspacePath: string
  title: string
  deviceName: string
  projectName: string | null
  projectKey?: string
  projectStateDeviceId?: string
  updatedAt: number
  running: boolean
  queued?: boolean
  pinned?: boolean
  pinnedOrder?: number | null
}

export interface ChatMessage extends RuntimeAssistantMetadata {
  runtimeGuidance?: boolean | null
  pendingDelivery?: boolean
  id: string
  runtimeItemId?: string
  taskId?: string
  threadId?: string
  sessionOffset?: number
  subtaskId?: string
  turnId?: string
  role: 'user' | 'assistant' | 'system'
  content: string
  attachments?: Attachment[]
  runtimeDisplayItems?: RuntimeAssistantDisplayItem[]
  durationMs?: number
  blocks?: ChatProcessingBlock[]
  fileChanges?: ChatFileChangesSummary
  streamingThinkingContent?: string
  status: 'pending' | 'streaming' | 'completed' | 'failed'
  createdAt: number
  completedAt?: number
  error?: string
  errorType?: string
}

export type ChatBlockStatus = 'generating_arguments' | 'pending' | 'streaming' | 'done' | 'error'

interface ChatProcessingBlockBase {
  id: string
  subtaskId: string
  parentToolUseId?: string
  status: ChatBlockStatus
  createdAt: number
  completedAt?: number
  durationMs?: number
}

export interface ChatToolBlock extends ChatProcessingBlockBase {
  type: 'tool'
  toolName: string
  toolInput?: Record<string, unknown>
  toolOutput?: unknown
  renderPayload?: unknown
}

export interface ChatNarrativeBlock extends ChatProcessingBlockBase {
  type: 'thinking' | 'text' | 'plan' | 'error' | 'guidance'
  content: string
  contentOriginalChars?: number
}

export interface ChatFileChangesBlock extends ChatProcessingBlockBase {
  type: 'file_changes'
  fileChanges: ChatFileChangesSummary
}

export type ChatSubagentBlock =
  import('../../../packages/chat-core/src/runtime-conversation').SubagentBlock

export type ChatProcessingBlock =
  ChatToolBlock | ChatNarrativeBlock | ChatFileChangesBlock | ChatSubagentBlock

export interface ChatFileChangeItem {
  path: string
  oldPath?: string
  changeType: 'created' | 'modified' | 'deleted' | 'renamed'
  additions: number
  deletions: number
  binary: boolean
}

export interface ChatFileChangesSummary {
  source?: TurnFileChangesSummary
  fileCount: number
  additions: number
  deletions: number
  files: ChatFileChangeItem[]
}

export interface RuntimeFileChangesSummary extends Partial<Omit<TurnFileChangesSummary, 'files'>> {
  file_count?: number
  fileCount?: number
  additions?: number
  deletions?: number
  files?: Array<{
    path?: string
    old_path?: string | null
    oldPath?: string | null
    change_type?: string
    changeType?: string
    additions?: number
    deletions?: number
    binary?: boolean
  }>
}

export interface RuntimeChatBlock {
  id?: string
  type?: string
  content?: string
  text?: string
  tool_use_id?: string
  toolUseId?: string
  tool_name?: string
  toolName?: string
  tool_input?: Record<string, unknown>
  toolInput?: Record<string, unknown>
  tool_output?: unknown
  toolOutput?: unknown
  render_payload?: unknown
  renderPayload?: unknown
  file_changes?: RuntimeFileChangesSummary
  fileChanges?: RuntimeFileChangesSummary
  status?: string
  timestamp?: string | number | null
  created_at?: string | number | null
  createdAt?: string | number | null
  completed_at?: string | number | null
  completedAt?: string | number | null
  duration_ms?: number | null
  durationMs?: number | null
  [key: string]: unknown
}
