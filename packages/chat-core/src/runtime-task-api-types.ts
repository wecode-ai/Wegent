import type { LocalRuntimeExecutionInput } from './local-runtime-execution'
import type { QuickPhraseMode } from './composer-quick-phrases'
import type { ModelOptions, ModelType } from './models'
import type {
  ModelSelectionConfig,
  RuntimeGoalStatus,
  RuntimeSupervisorState,
} from './runtime-stream-types'
import type {
  RuntimeTaskAddress,
  RuntimeName,
  RuntimeMessageSource,
  RequestUserInputResponse,
  Attachment,
} from './runtime'

export type RuntimeAdditionalContextKind = 'application' | 'untrusted'

export interface RuntimeAdditionalContextEntry {
  value: string
  kind: RuntimeAdditionalContextKind
}

export type RuntimeAdditionalContext = Record<string, RuntimeAdditionalContextEntry>

export interface RuntimeExecutionState {
  epoch?: string
  revision: string
  phase: 'queued' | 'starting' | 'running' | 'continuing' | 'idle' | 'recovering' | 'stopping'
  turnId: string | null
  continuation?: boolean
  latestTurnId: string | null
  startedAt?: number | null
  completedAt?: number | null
  durationMs?: number | null
  error?: string | null
  outcome: 'succeeded' | 'failed' | 'cancelled' | null
  executionOutcome?: 'succeeded' | 'failed' | 'cancelled' | null
}

export type HandoffExecutionState =
  | 'pending_launch'
  | 'running'
  | 'recovery_required'
  | 'completed'
  | 'failed'

export interface HandoffContextMetadata {
  reason: string
  fromRuntime: string
  fromModelLabel: string
  estimatedTokens: number
  tokenCap: number
  omittedTurns: number
  includedTurns: number
  includedWorkspaceDiff: boolean
}

export interface HandoffSegmentRecord {
  taskId: string
  segmentSeq: number
  segmentId: string
  runtime: RuntimeName
  providerInstanceId?: string | null
  providerRevision?: string | null
  modelLabel: string
  nativeSessionId?: string | null
  baselineCommitOid?: string | null
  startOrdinal?: number | null
  endOrdinal?: number | null
  sourceClientMessageId?: string | null
  firstTurnId?: string | null
  executionState: HandoffExecutionState
  handoffReason: string
  handoffMeta?: HandoffContextMetadata | Record<string, unknown> | null
  startedAt: number
  endedAt?: number | null
}

export interface HandoffTargetPayload
  extends Pick<LocalRuntimeExecutionInput, 'runtimeExecutablePath' | 'runtimePermissionMode'> {
  expectedSegmentId?: string | null
  runtime: RuntimeName
  providerInstanceId?: string | null
  modelSelection?: ModelSelectionConfig | null
  modelOptions?: Record<string, string>
  modelLabel?: string
  permissionProfile?: unknown
  reason?: 'provider_switch' | 'context_overflow' | 'device_handoff'
}

export interface RuntimeHandoffSegmentsResponse {
  success: boolean
  taskId: string
  activeSegmentId?: string | null
  segments: HandoffSegmentRecord[]
  error?: string | null
}

export interface RuntimeHandoffRetryRequest {
  address: RuntimeTaskAddress
  segmentId: string
  expectedFirstTurnId: string
  message: string
}

export interface RuntimeTaskSummary {
  snapshotRevision?: string
  executionState?: RuntimeExecutionState

  taskId: string
  threadId?: string | null
  workspacePath: string
  workspaceKind?: 'workspace' | 'worktree' | 'chat' | string | null
  worktreeId?: string | null
  gitInfo?: Record<string, unknown> | null
  title: string
  runtime: RuntimeName
  createdAt?: string | number | null
  updatedAt?: string | number | null
  recencyAt?: string | number | null
  completedAt?: string | number | null
  running?: boolean
  continuable?: boolean
  threadStatus?: 'notLoaded' | 'idle' | 'systemError' | 'active' | string
  turnStatus?: 'inProgress' | 'completed' | 'interrupted' | 'failed' | null
  pinned?: boolean
  pinnedOrder?: number | null
  sidebarOrder?: number | null
  status?: string | null
  queuePosition?: number | null
  goalStatus?: RuntimeGoalStatus | null
  goalExecutionStatus?: RuntimeGoalExecutionStatus | null
  interactionStatus?: RuntimeTaskInteractionStatus | null
  optimistic?: boolean
  cachedProjection?: boolean
  error?: string | null
  runtimeHandle?: Record<string, unknown> | null
  modelSelection?: ModelSelectionConfig | null
  projectPluginIds?: string[]
  parent?: Record<string, unknown> | null
  children?: Record<string, unknown>[]
  supervisor?: RuntimeSupervisorState | null
  supervisorCompletionPending?: boolean
  supervisorConfigRevision?: number
  activeSegmentId?: string | null
  activeSegmentSeq?: number | null
  handoffCount?: number
}

export interface RuntimeProjectRef {
  key: string
  sidebarStateKey?: string | null
  id?: number
  name: string
  description?: string | null
  color?: string | null
  kind?: 'local' | 'remote' | string
  source?: 'legacy_root' | 'local_project' | 'remote_project' | string
  stateDeviceId?: string | null
  ownerDeviceId?: string | null
  ownerProjectKey?: string | null
  roots?: RuntimeProjectRoot[]
  sidebarOrder?: number | null
  pinned?: boolean
  pinnedOrder?: number | null
  active?: boolean
  appearance?: RuntimeProjectAppearance | null
  defaultProjectSpace?: RuntimeProjectSpaceRef | null
  aiSettings?: RuntimeProjectAiSettings | null
}

export interface RuntimeProjectSpaceRef {
  projectStore: 'local' | 'backend'
  projectId: string
}

export interface RuntimeProjectAiSettings {
  instructions?: string
  modelSelection?: ModelSelectionConfig | null
  plugins?: RuntimeProjectPluginRef[]
  quickPhrases?: RuntimeProjectQuickPhrase[]
}

export interface RuntimeProjectQuickPhrase {
  id: string
  title: string
  content: string
  mode: 'normal' | 'plan' | 'goal'
}

export interface RuntimeProjectPluginRef {
  id: string
  pluginName: string
  marketplaceId: string
  displayName: string
  description?: string
  catalogSource?: 'cloud' | 'local' | 'local_cloud'
}

export interface RuntimeProjectRoot {
  kind: 'local' | string
  path: string
  label?: string | null
}

export interface RuntimeProjectAppearance {
  color?: 'black' | 'blue' | 'green' | 'orange' | 'pink' | 'purple' | 'red' | 'yellow' | string
  marker?:
    | { kind: 'icon'; icon: string }
    | { kind: 'emoji'; emoji: string }
    | Record<string, unknown>
}

export interface RuntimeDeviceWorkspace {
  id?: number | null
  projectId?: number | null
  deviceId: string
  deviceName?: string | null
  deviceStatus?: string | null
  available: boolean
  workspacePath: string
  workspaceKind?: 'workspace' | 'worktree' | 'chat' | string | null
  worktreeId?: string | null
  label?: string | null
  workspaceSource?: 'local' | 'remote' | string | null
  remoteHostId?: string | null
  remoteAccountScope?: string | null
  repoUrl?: string | null
  repoRootFingerprint?: string | null
  mapped?: boolean
  tasks: RuntimeTaskSummary[]
  error?: string | null
}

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

export interface RuntimeSendRequest {
  action?: 'pipeline:confirm'
  expectedStage?: [string, number]
  /** Continue only the still-unresolved stand-in execution shown to the owner. */
  expectedStandInRun?: number
  address: RuntimeTaskAddress
  message: string
  clientUserMessageId?: string
  queueIfBusy?: boolean
  resourceEventKeys?: string[]
  /** Private discussion retains the task identity without automatic Issue writeback. */
  conversationContext?: 'private_discussion'
  assistantPrompt?: string
  startNewSession?: boolean
  expectedThreadId?: string
  retrySourceTurnId?: string
  initialGoal?: RuntimeGoalCreateInput | null
  ephemeral?: boolean
  modelId?: string
  modelType?: ModelType | null
  modelOptions?: ModelOptions
  modelSelection?: ModelSelectionConfig | null
  collaborationMode?: string
  attachmentIds?: number[]
  attachments?: Attachment[]
  source?: RuntimeMessageSource | null
  cloudProjectId?: string
  origin?: RuntimeTaskOrigin
  requestUserInputResponse?: RequestUserInputResponse
  request_user_input_response?: RequestUserInputResponse
  additionalContext?: RuntimeAdditionalContext
  additional_context?: RuntimeAdditionalContext
  /** A guidance correction replaces an existing guidance row instead of adding a user message. */
  guidanceCorrection?: RuntimeGuidanceCorrection
  /** Explicit portable handoff target for mid-thread execution tool switching. */
  handoffTarget?: HandoffTargetPayload
}

export interface RuntimeGuidanceCorrection {
  /** Client message ID of the guidance row that the correction replaces. */
  clientGuidanceId: string
  /** User-facing text after the correction. It may be empty for attachment-only guidance. */
  content: string
}

export interface RuntimeSendResponse {
  accepted: boolean
  guidanceId?: string
  taskId: string
  status?: 'queued' | 'running'
  sequenceQueued?: boolean
  sequenceRevision?: number
  guided?: boolean
  queuePosition?: number | null
  turnId?: string
  turn_id?: string
  compactionItemId?: string
  compaction_item_id?: string
  error?: string | null
  code?: string | null
  replayed?: boolean
  recoveryRequired?: boolean
  segment?: HandoffSegmentRecord
}

export interface RuntimeTaskCancelRequest extends RuntimeTaskAddress {
  /** Cancels a send that was submitted optimistically but has not reached the executor yet. */
  clientUserMessageId?: string
}

export interface RuntimeGuidanceRequest {
  address: RuntimeTaskAddress
  message: string
  conversationContext?: RuntimeSendRequest['conversationContext']
  attachmentIds?: number[]
  attachments?: Attachment[]
  clientGuidanceId?: string
  client_guidance_id?: string
  additionalContext?: RuntimeAdditionalContext
  additional_context?: RuntimeAdditionalContext
}

export interface RuntimeGuidanceResponse {
  accepted?: boolean
  success?: boolean
  taskId?: string
  task_id?: string
  guidanceId?: string
  guidance_id?: string
  turnId?: string
  turn_id?: string
  error?: string | null
  code?: string | null
  replayed?: boolean
  recoveryRequired?: boolean
  segment?: HandoffSegmentRecord
}

export type RuntimeGoalExecutionStatus = 'running' | 'recovering' | 'needsAttention'

export type RuntimeTaskInteractionStatus = 'waitingForUserInput' | 'awaitingUserReply'

export interface RuntimeGoalCreateInput {
  objective: string
  status?: RuntimeGoalStatus | null
  tokenBudget?: number | null
}

export type RuntimeTaskOrigin =
  | {
      type: 'project_chat'
      cloudProjectId: string
      projectStore: 'local' | 'backend'
      loopItemId?: never
      [key: string]: unknown
    }
  | {
      type: 'board_comment' | 'board_task' | 'issue_dispatch' | 'project_automation'
      cloudProjectId: string
      loopItemId: string
      rootCommentId?: string
      [key: string]: unknown
    }

export interface RuntimeTaskCancelResponse {
  cleanupPending?: boolean
  accepted: boolean
  taskId?: string
  workspacePath?: string | null
  error?: string | null
}

export interface RuntimeMessageSequenceStep {
  id: string
  content: string
  mode: QuickPhraseMode
  additionalContext?: RuntimeAdditionalContext
  attachments?: Attachment[]
  attachmentIds?: number[]
}

export interface RuntimeMessageSequenceBatch {
  id: string
  steps: RuntimeMessageSequenceStep[]
}

/** Canonical creation fields shared by browser comments and the desktop workbench. */
export interface RuntimeTaskCreateIntent {
  initialMessageSequence?: RuntimeMessageSequenceBatch;
  schemaVersion?: 1 | 2 | 3
  wegentTeamId?: number
  providerInstanceId?: string
  runtime: RuntimeName
  message: string
  taskId?: string
  deviceId?: string
  projectId?: number
  deviceWorkspaceId?: number
  workspacePath?: string
  standaloneChatWorkspace?: boolean
  runtimeProjectKey?: string
  runtimeProjectName?: string
  runtimeWorkspaceRoots?: string[]
  clientUserMessageId?: string
  modelId?: string
  modelType?: ModelType | null
  modelOptions?: ModelOptions
  modelSelection?: ModelSelectionConfig | null
  attachments?: Attachment[]
  attachmentIds?: number[]
  cloudProjectId?: string
  origin?: RuntimeTaskOrigin
  additionalContext?: RuntimeAdditionalContext
}

export interface RuntimeTaskCreateResponse {
  task?: RuntimeTaskSummary | null
  accepted: boolean
  deviceId: string
  taskId: string
  workspacePath: string
  runtime: RuntimeName
  runtimeHandle?: Record<string, unknown> | null
  status?: 'queued' | 'running'
  queuePosition?: number | null
  error?: string | null
}

export interface RuntimeGoalGetRequest {
  address: RuntimeTaskAddress
}

export interface RuntimeGoalGetResponse {
  accepted: boolean
  taskId: string
  goal: import('./runtime-stream-types').RuntimeGoal | null
  error?: string | null
}
