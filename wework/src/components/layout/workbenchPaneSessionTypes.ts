import type { RuntimeMessageSequenceBatch } from '@/api/runtimeMessageSequence'
import type {
  RuntimeHandoffSubmission,
  SendRuntimeQueuedMessageOptions,
} from '@/features/workbench/runtimeQueuedMessageSender'
import type { WorkbenchPaneContextValue } from '@/features/workbench/workbenchContextTypes'
import type { CodeCommentContext } from '@/types/workspace-files'
import type {
  Attachment,
  ModelOptions,
  ModelSelectionConfig,
  RequestUserInputResponse,
  RuntimeGoal,
  RuntimeName,
  RuntimeAdditionalContext,
  RuntimeSupervisorCreateInput,
  RuntimeTaskAddress,
  RuntimeTaskCreateRequest,
} from '@/types/api'

export interface WorkbenchPaneSessionOptions {
  currentRuntimeTask: RuntimeTaskAddress | null
  scopeKey?: string
  projectId?: number | null
  debugSnapshotEnabled?: boolean
  presentationActive?: boolean
  separateTranscript?: boolean
  projectChatOverride?: WorkbenchPaneContextValue['projectChat']
}

export interface SendRequestUserInputResponseOptions {
  requestUserInputResponses?: readonly RequestUserInputResponse[]
  appendUserMessage?: boolean
  forceDefaultCollaborationMode?: boolean
}

export interface RuntimePaneSendOptions {
  initialMessageSequence?: RuntimeMessageSequenceBatch
  initialSequenceCodeComments?: CodeCommentContext[]
  prepareInitialMessageSequence?: (deviceId: string) => Promise<RuntimeMessageSequenceBatch>
  sequenceDraftScope?: string
  onSequenceModelSelection?: (selection: ModelSelectionConfig | null | undefined) => void
  standaloneAttachments?: Attachment[]
  // Identifies the draft attachment whose full UI group belongs to a standalone submission.
  draftAttachmentSourceId?: number
  // Capture before asynchronous submission preparation to protect unpublished edits.
  draftEditVersion?: number
  guideWhenBusy?: boolean
  interruptWhenBusy?: boolean
  runtime?: RuntimeName
  runtimeExecutablePath?: string
  runtimePermissionMode?: 'default' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions'
  modelSelection?: ModelSelectionConfig | null
  nativeModelOptions?: ModelOptions
  parallelModels?: readonly {
    label: string
    runtime: RuntimeName
    selection: ModelSelectionConfig
  }[]
  onParallelTaskReady?: (address: RuntimeTaskAddress, onError: (error: unknown) => void) => void
  onParallelTasksReady?: (addresses: readonly RuntimeTaskAddress[]) => void
  additionalContext?: RuntimeAdditionalContext
  cloudProjectId?: string
  origin?: RuntimeTaskCreateRequest['origin']
  initialSupervisor?: RuntimeSupervisorCreateInput | null
  wegentTeamId?: number
  onRuntimeTaskCreated?: (address: RuntimeTaskAddress) => void
  onRuntimeTaskCreationAbandoned?: (address: RuntimeTaskAddress) => void
  // The submission is back in the blank composer it came from, ready to be sent again.
  onRuntimeTaskSubmissionRestored?: () => void
  onRuntimeTaskReady?: (address: RuntimeTaskAddress) => void
  handoff?: RuntimeHandoffSubmission
}

export type SendRuntimeMessageOptions = Omit<SendRuntimeQueuedMessageOptions, 'isCurrent'> & {
  appendLocalMessage?: boolean
}

export interface RuntimeMessageSendResult {
  accepted: boolean
  queued: boolean
  sequenceQueued?: boolean
  queuePosition?: number | null
  guidanceTurnId?: string
}

export interface LoadedTranscriptRange {
  start: number
  end: number
}

export interface RuntimeTaskLoadTarget {
  key: string
  identityKey: string
  address: RuntimeTaskAddress
}

export interface PendingRuntimeGoalState {
  goal: RuntimeGoal
  targetKey: string | null
  targetIdentityKey: string | null
}
