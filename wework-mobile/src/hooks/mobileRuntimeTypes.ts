import type { ReplyPredictionTarget } from '@/services/replyPredictions'
import type { RuntimeFailureAction } from './useRuntimeFailures'
import type {
  RuntimeCommandApprovalMode,
  RuntimePermissionMode,
} from '@/services/runtimePermissionPreference'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { MobileWorkspaceFileTarget } from '@/domain/mobileFileTarget'
import type { conversationPinTarget } from '@/domain/conversationActions'
import type {
  Attachment,
  ChatMessage,
  ConversationItem,
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
  RuntimeProjectWork,
  RuntimeProjectRef,
  UnifiedModel,
  ModelOptions,
  RuntimeAttachment,
  RuntimeComposerApp,
  RuntimeUploadAsset,
  RequestUserInputPayload,
  RequestUserInputResponse,
} from '@/types/runtime'

export interface MobileRuntimeState {
  pendingSignals: import('@/domain/pendingSignals').PendingSignals
  captureReceipt: import('@/domain/followUpQueue').CaptureReceipt
  issueTasks: ReadonlyMap<string, import('@/types/runtime').RuntimeTaskSummary>
  subscribeRevocations: import('@/services/runtimeSessionCache').RuntimeSessionCache['subscribeRevocations']
  api: RuntimeApi
  replyPrediction?: ReplyPredictionTarget | null
  fileTarget: MobileWorkspaceFileTarget | null
  work: RuntimeWorkListResponse
  taskRunningByKey: ReadonlyMap<string, boolean>
  devices: DeviceInfo[]
  cloudModels: UnifiedModel[]
  cloudConnected: boolean
  failures: RuntimeFailureAction[]
  retryFailure: (failure: RuntimeFailureAction) => Promise<void>
  refreshDevices: () => Promise<string | null>
  conversations: ConversationItem[]
  messages: ChatMessage[]
  currentAddress: RuntimeTaskAddress | null
  currentPinTarget: ReturnType<typeof conversationPinTarget>
  currentTitle: string
  setConversationPinned: (address: RuntimeTaskAddress, pinned: boolean) => Promise<void>
  renameConversation: (address: RuntimeTaskAddress, title: string) => Promise<void>
  archiveConversation: (address: RuntimeTaskAddress) => Promise<void>
  selectedWorkspace: RuntimeDeviceWorkspace | null
  selectedProject: RuntimeProjectRef | null
  workspacePending: boolean
  captureAssistantWork: import('@/services/mobileAssistant').CaptureAssistantWork
  refreshActiveWorkspace: (item: ConversationItem) => void
  selectedDeviceId: string | null
  allDevicesSelected: boolean
  models: UnifiedModel[]
  modelsLoading: boolean
  modelsError: string | null
  modelConnectionIssue?: { error: string; retry?: () => Promise<void> }
  loadModels: (force?: boolean) => Promise<void>
  loadLocalModels: () => Promise<void>
  selectedModel: UnifiedModel | null
  selectedModelOptions: ModelOptions
  permissionMode: RuntimePermissionMode
  commandApproval?: RuntimeCommandApprovalMode
  loading: boolean
  listSnapshotReady: boolean
  conversationLoading: boolean
  historyLoaded: boolean
  historyFailure?: Pick<RuntimeFailureAction, 'error' | 'retrying' | 'retry'>
  beforeCursor: string | null
  historyPrunedThrough?: number | null
  loadingMoreMessagesBefore: boolean
  refreshing: boolean
  refreshingConversation: boolean
  sending: boolean
  running: boolean
  stopping: boolean
  error: string | null
  connectionError: string | null
  refresh: () => Promise<void>
  refreshConversation: () => Promise<void>
  loadMoreMessagesBefore: () => Promise<void>
  openConversation: (item: ConversationItem) => Promise<void>
  startNewConversation: (workspace?: RuntimeDeviceWorkspace, project?: RuntimeProjectRef) => void
  selectDevice: (deviceId: string) => void
  selectAllDevices: () => void
  selectWorkspace: (workspace: RuntimeDeviceWorkspace | null, project?: RuntimeProjectRef) => void
  selectModel: (model: UnifiedModel, options?: ModelOptions) => void
  selectPermissionMode: (
    mode: RuntimePermissionMode,
    commandApproval?: RuntimeCommandApprovalMode
  ) => void
  selectCommandApproval?: (mode: RuntimeCommandApprovalMode) => void
  followUp?: import('./mobileFollowUp').MobileFollowUp
  send: (message: string, options?: NewConversationOptions) => Promise<boolean>
  stop: () => Promise<boolean>
  respondToUserInput: (response: RequestUserInputResponse) => Promise<boolean>
  skipUserInput: (payload: RequestUserInputPayload) => Promise<boolean>
  uploadAttachment: (asset: RuntimeUploadAsset) => Promise<RuntimeAttachment>
  loadComposerApps: () => Promise<RuntimeComposerApp[]>
  createProject: (
    input: { deviceId: string; workspacePath: string; name: string },
    isFocused: () => boolean
  ) => Promise<{ name: string; ready: boolean }>
  setProjectPinned: (project: RuntimeProjectWork, pinned: boolean) => Promise<void>
  renameProject: (project: RuntimeProjectWork, name: string) => Promise<void>
  removeProject: (project: RuntimeProjectWork) => Promise<void>
  refreshWork: (deviceId: string) => Promise<unknown>
  clearError: () => void
}

export interface NewConversationOptions {
  executionMode?: 'current_workspace' | 'git_worktree'
  worktreeBranch?: string | null
  attachmentIds?: number[]
  attachments?: Attachment[]
  pursueGoal?: boolean
}
