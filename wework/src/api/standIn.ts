import { createProfileObserver } from './assistantChatDirectory'
import type { InitiativePolicy } from '@wegent/collaboration/automation'
import type { StandInShareApi } from './personalStandIn'
import {
  enableStandInConnectionDependencies,
  installStandInConnectionDependencies,
  type ConnectionDependencyPluginApi,
} from './standInConnectionDependencies'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { getDeviceTimezone } from '@/lib/timezone'
import type { StandInGeneratedEventMap } from '@/telemetry/generated/standInEvents'
import type {
  SharedWorkspaceApi,
  WorkspaceStandInSettings,
  WorkspaceRuntimeTaskAddress,
  RunnerModel,
  RunnerModelIdentity,
} from '@wegent/collaboration'
import type { RuntimeTaskSummary } from '@/types/api'
import type { Automation } from '@/types/automation'
import { createRuntimeTaskCommandsApi, type RuntimeTaskCommandsApi } from './runtimeTaskCommands'
import { LOCAL_USER } from './local/localSession'
import { resolveRuntimeProviderExtension } from '@/providers'

export interface StandInOnboardingResult {
  settings?: PersonalStandInSettings | null
  state: { version: number; completed: boolean; weeklyReview?: boolean }
  reviewTemplate: Omit<Automation, 'source' | 'sourceDeviceId'>
}

export interface StandInBindingTarget {
  userId: number
  deviceId: string
  backendUrl?: string
}

export interface StandInInstanceBinding {
  version: number
  // Account-backed workspaces also use unavailable when no lifecycle read has succeeded.
  status: 'unbound' | 'activating' | 'active' | 'stopping' | 'stopped' | 'unavailable'
  target: StandInBindingTarget | null
  stoppingTargets?: string[]
  stoppingTargetGenerations?: Record<string, number>
}

export function isStandInBindingOwner(targetUserId: number, userId: number): boolean {
  return targetUserId === LOCAL_USER.id || targetUserId === userId
}

export interface ConnectionProviderDescriptor {
  id: string
  packageName?: string
  displayName: string
  channel?: 'email' | 'message' | 'git'
  activationMode?: 'ordered' | 'time'
  resourceSelection?: 'search' | 'list'
  actions?: Array<{ id: string; resourceKinds: string[] }>
  resourceKinds: string[]
  allResourceLabel?: string
  allResourceKinds?: string[]
  allResourceLabels?: Record<string, string>
  resourceLabels?: Record<string, string>
  locales?: Record<
    string,
    {
      displayName?: string
      resourceLabels?: Record<string, string>
      allResourceLabels?: Record<string, string>
      allResourceLabel?: string
    }
  >
  authTarget?: { pluginKey: string; connectorSlug: string; marketplaceId?: string }
  availability: {
    status: string
    code?: string
    profile?: string
    accountId?: string
    accountName?: string
    organizationName?: string
  }
  dependencies: Array<{
    alias: string
    status: string
    source?: { marketplaceId: string; pluginId: string }
    resolved?: {
      marketplaceId?: string
      pluginId?: string
      name?: string
      version?: string | null
    } | null
    version?: string
  }>
}

export interface ConnectionReadinessIdentity {
  profile: string
  accountId: string
  accountName: string
  organizationId: string
  organizationName: string
}

export interface ConnectionReadinessSource {
  id: string
  kind: 'direct' | 'group'
}

export interface ConnectionReadiness {
  status:
    | 'ready'
    | 'auth_required'
    | 'identity_required'
    | 'permissions_required'
    | 'component_unavailable'
    | 'error'
  code?: string
  identity?: ConnectionReadinessIdentity
  candidates?: ConnectionReadinessIdentity[]
  component?: { source: 'managed' | 'bundled' | 'external'; version: string }
  permissions?: { read: 'verified' | 'unchecked'; reply: 'unverified' }
  authTarget?: ConnectionProviderDescriptor['authTarget']
}

export interface StandInInboxMessage {
  id: string
  recordId: string
  text: string
  senderId: string
  at: string
  source: StandInSourceConnection
}

export interface StandInInboxWork {
  id: string
  taskId: string
  roleId: string
  title: string
  source: StandInSourceConnection
  status: 'pending' | 'needs_grouping' | 'sending' | 'sent' | 'failed'
  updatedAt: string
  refreshVersion?: string
  messageCount: number
  latestMessage: StandInInboxMessage | null
  task?: RuntimeTaskSummary | null
  error?: string | null
}

export interface StandInSourceError {
  source: StandInSourceConnection
  error: { code: string; message: string }
}

export interface StandInProcessingStatus {
  planning?: Record<string, { lastReviewAt?: string; nextReviewAt?: string }>
  awaitingUser?: boolean
  taskId?: string
  pendingCount: number
  running: boolean
  feedbackAttention?: {
    dingTalkAmbiguousCount?: number
    dingTalkDeletedCount?: number
    issueDeletedByRole?: Record<string, number>
    issueRetentionGapsByRole?: Record<string, number>
    errors?: {
      owner?: string
      issueDeleted?: string
      issueRetentionGaps?: string
      dingTalk?: string
    }
  }
  nextCheckAt?: string
  lastCheckAt?: string
  error?: { code: string; message: string; taskId?: string; commandId?: string } | null
  actions: Array<{
    id: string
    kind: string
    status: string
    createdAt: string
    error?: { code: string; message: string } | null
  }>
}
import {
  publishPersonalStandIn,
  type PersonalStandInSettings,
  type StandInDelegationRoute,
  type StandInHandlingPolicy,
  type StandInRole,
  type StandInSourceConnection,
  type StandInTaskPermissions,
} from './personalStandIn'

export interface StandInProposalTransferLease {
  leaseId: string
  claimedAt: number
  expiresAt: number
}

export type StandInProposalInFlightStep =
  | {
      kind: 'move_role'
      roleId: string
      sourceDeviceId: string
      sourceVersion: number
      sourceSnapshot: PersonalStandInSettings
      sourceDeviceSnapshot?: PersonalStandInSettings
      targetDeviceId: string
      targetVersion: number
      migrationSource: string
      hadPreviousOnSource: boolean
      sameBackendDevice?: boolean
      role: StandInRole
      definitionChange?: Parameters<StandInExecutorApi['personalSave']>[4]
    }
  | {
      kind: 'local_primary'
      deviceId: string
      sourceVersion: number
      sourceSnapshot: PersonalStandInSettings
      sourceDeviceSnapshot?: PersonalStandInSettings
      primary: PersonalStandInSettings['primary']
    }
  | {
      kind: 'local_role'
      deviceId: string
      sourceVersion: number
      sourceSnapshot: PersonalStandInSettings
      sourceDeviceSnapshot?: PersonalStandInSettings
      roleId: string
      role: StandInRole
      hadPrevious: boolean
    }
  | {
      kind: 'remove_local_role'
      deviceId: string
      sourceVersion: number
      sourceSnapshot: PersonalStandInSettings
      sourceDeviceSnapshot?: PersonalStandInSettings
      roleId: string
    }
  | {
      kind: 'bind_primary'
      sourceDeviceId: string
      targetDeviceId: string
      cloudDefinitionRevision?: string
    }

export interface StandInProposalTransferRecovery {
  originalBefore: PersonalStandInSettings
  expectedDeviceVersions: Record<string, number>
  movedRoles: Record<string, StandInRole>
  appliedPrimary: boolean
  appliedLocalRoleIds: string[]
  removedLocalRoleIds: string[]
  primaryBound: boolean
  inFlight?: StandInProposalInFlightStep | null
}

export interface StandInProposal {
  createdAt?: string
  id: string
  summary: string
  training?: {
    before: string
    after: string
    cases: Array<{ id: string; scene: string; actual?: string; expected: string }>
    evaluation: Array<{
      caseId: string
      baseline: string
      candidate: string
      reason: string
      confirmationReason?: string
    }>
  }
  roleId?: string | null
  targetPrimaryDeviceId?: string
  transferLease?: StandInProposalTransferLease | null
  transferRecovery?: StandInProposalTransferRecovery | null
  baseSettings?: PersonalStandInSettings
  settings: PersonalStandInSettings
  status: 'pending' | 'accepted' | 'rejected'
}

export interface StandInProposalResolveOptions {
  skipSettingsSave?: boolean
  leaseId?: string
  discardPartialTransfer?: boolean
}

export type StandInProposalTransferAction = 'claim' | 'checkpoint' | 'release'

export interface StandInGhostRevision {
  id: string
  before: string
  after: string
  version: number
}

export interface StandInLearningDimension {
  id: 'intent' | 'verification' | 'judgment' | 'actionability' | 'clarity'
  baselineScore: number | null
  candidateScore: number | null
  sampleCount: number
  insufficientCount: number
  notApplicableCount: number
}

type LearningBlocker =
  | 'baseline_better'
  | 'insufficient'
  | 'duplicate'
  | 'too_few_cases'
  | 'missing_historical'
  | 'missing_new'

export interface StandInLearningResult {
  blockedBy?: LearningBlocker | null
  status: 'pending' | 'accepted' | 'rejected' | 'reverted' | 'obsolete' | 'unchanged'
  evaluatedAt: string
  baselineScore: number | null
  candidateScore: number | null
}

export interface StandInLearningReport {
  lastAcceptedScore?: number | null
  history?: Array<StandInLearningResult & { id: string; iteration: number }>
  independentCases?: number
  iterations: number
  latest:
    | (StandInLearningResult & {
        blockReason?: string | null
        checked?: number
        excludedCount?: number
        currentScore: number | null
        sampleCount: number | null
        dimensions?: StandInLearningDimension[] | null
        pendingProposalId?: string | null
      })
    | null
  revision: StandInGhostRevision | null
}

export type StandInLearningRunStatus =
  | 'started'
  | 'busy'
  | 'disabled'
  | 'insufficient'
  | 'already_evaluated'

export type StandInMemoryScope =
  | { kind: 'personal' }
  | { kind: 'role'; roleId: string }
  | { kind: 'project'; id: string; store: 'local' | 'cloud' }
  | { kind: 'project_coordinator'; id: string; store: 'local' | 'cloud' }
  | { kind: 'dingtalk'; id: string; profile: string; conversationKind: 'group' | 'direct' }
  | { kind: 'connection'; providerId: string; id: string; profile: string; resourceKind: string }

export interface StandInMemory {
  id: string
  content: string
  scope: StandInMemoryScope
  version: number
  createdAt: string
  updatedAt: string
  sourceTaskId?: string | null
  evidenceUnavailable?: boolean
  evidence?: {
    taskId?: string
    messageId?: string
    role?: string | null
    excerpt?: string
    observedAt?: string | number | null
    readAt?: string
    trainingCase?:
      | { kind: 'observation'; roleId: string; source?: { id?: string; name?: string } }
      | {
          kind: 'demonstration' | 'correction' | 'positive'
          roleId: string
          scene: string
          actual?: string
          expected: string
        }
  } | null
}

export type StandInMemoryRule =
  | (Pick<StandInMemory, 'id' | 'content' | 'scope' | 'version' | 'createdAt' | 'updatedAt'> & {
      kind: 'forgetting_rule'
      evidenceUnavailable?: boolean
    })
  | {
      kind: 'legacy_fingerprint'
      id: string
      version: number
      updatedAt: string
    }

export type StandInReworkComparison =
  | { status: 'insufficient' }
  | {
      status: 'inconclusive' | 'lower' | 'higher'
      dimension: 'ghost' | 'memory'
      baselineVersion: string
      currentVersion: string
      baselineRequests: number
      currentRequests: number
      matchedSources: number
      difference: number
      lowerBound: number
      upperBound: number
    }

export interface StandInReworkReport {
  roleId: string
  windowHours: number
  lastBackgroundVerifiedAt?: string | null
  completeRequests: number
  ownerReworkRequests: number
  confirmedReworkRequests?: number
  outsideRateReworkRequests?: number
  pendingRequests: number
  incompleteRequests: number
  unattributedRequests: number
  comparison: StandInReworkComparison
  memoryComparison?: StandInReworkComparison | null
}

type Request = <T>(method: string, payload: Record<string, unknown>, deviceId: string) => Promise<T>
type ProjectStore = 'local' | 'cloud'

export interface ProjectCoordinatorTarget {
  projectId: string
  projectStore: ProjectStore
  groupId: string
}

export interface ProjectCoordinationBinding {
  initiative?: InitiativePolicy
  enabled: boolean
  userId: number
  deviceId: string
  generation: string
  sourceCutoff: string
  updatedBy: number
  updatedAt: string
}

export interface ProjectCoordinationUpdate {
  initiative?: InitiativePolicy
  enabled: boolean
  expectedGeneration: string | null
  takeover?: boolean
}

export interface ProjectCoordinationState {
  binding: ProjectCoordinationBinding | null
  canEnable: boolean
  canStop: boolean
}
export interface ProjectCoordinationProcessing {
  lastReviewAt?: string | null
  nextReviewAt?: string | null
  lastReview?: {
    kind: 'idle' | 'schedule_review' | 'propose_issue' | 'request_acceptance' | 'create_issue'
    reason: string
    title?: string
    description?: string
    acceptance?: string
    issueId?: string
  } | null
  contextId: string
  lastCheckAt: string | null
  nextCheckAt: string | null
  running: boolean
  questions: Record<string, { issueId: string; question: string; batchId: string }>
  error: string | null
  dispatchFailed?: boolean
}
export type StandInProjectSettings = WorkspaceStandInSettings & {
  projectId: string
  projectStore: ProjectStore
  userId: number
  handlingPolicy?: StandInHandlingPolicy
}
export type StandInTelemetryFact = {
  [Name in keyof StandInGeneratedEventMap]: {
    name: Name
    properties: StandInGeneratedEventMap[Name]
    id: string
    occurredAt: number
  }
}[keyof StandInGeneratedEventMap]

export interface RemoteStandInRoleBranch {
  taskId: string
  createdAt: string
  root: string
  title: string
  roleName?: string
  deviceId: string
  parentTaskId: string
  ancestors: string[]
  prerequisiteTaskIds?: string[] | null
  taskAddress?: { deviceId: string; taskId: string } | null
  attempt: number
  retryAllowed: boolean
  statusSource?: 'local_execution'
  waitingForChildren?: boolean
  status:
    | 'waiting_for_device'
    | 'waiting_for_dependencies'
    | 'blocked_by_dependency'
    | 'waiting_for_user'
    | 'waiting_for_parent'
    | 'dispatched'
    | 'retrying'
    | 'running'
    | 'done'
    | 'failed'
    | 'cancelling'
    | 'cancelling_waiting_for_device'
    | 'cancelled'
  errorCode?: string | null
  cancelGroup?: boolean
}

export interface StandInTaskPermissionSnapshot {
  taskPermissions: StandInTaskPermissions
  snapshotRevision?: string | null
}

export interface StandInEmailServerConfig {
  host: string
  port: number
  secure: boolean
}

export interface StandInEmailAccount {
  id: string
  email: string
  username: string
  imap: StandInEmailServerConfig
  smtp: StandInEmailServerConfig
}

export interface StandInEmailAccountInput {
  id?: string
  email: string
  username: string
  password: string
  imap: StandInEmailServerConfig
  smtp: StandInEmailServerConfig
}

export interface StandInEmailAccountPage {
  items: StandInEmailAccount[]
  hasMore?: boolean
  nextCursor?: string
}

export interface StandInExecutorApi {
  subscribeProfileReads?: ReturnType<typeof createProfileObserver>['subscribe']
  sharing: StandInShareApi
  deviceIdentity(deviceId: string): Promise<{ deviceId: string; backendDeviceId: string }>
  gitConnection(deviceId: string, input: Record<string, unknown>): Promise<Record<string, unknown>>
  onboarding(userId: number, deviceId: string, language: string): Promise<StandInOnboardingResult>
  completeOnboarding(
    userId: number,
    deviceId: string,
    weeklyReview: boolean,
    time: string,
    language: string
  ): Promise<StandInOnboardingResult>
  projectProcessing(
    userId: number,
    deviceId: string,
    target: ProjectCoordinatorTarget,
    check?: boolean
  ): Promise<ProjectCoordinationProcessing>
  projectCoordination(
    userId: number,
    deviceId: string,
    target: ProjectCoordinatorTarget,
    update?: ProjectCoordinationUpdate
  ): Promise<ProjectCoordinationState>
  processingStatus(userId: number, deviceId: string): Promise<StandInProcessingStatus>
  binding(
    deviceId: string,
    operation?:
      | 'get'
      | 'bind'
      | 'beginStop'
      | 'completeStop'
      | 'prepareBind'
      | 'prepareReplacement'
      | 'completeActivation'
      | 'cancelActivation'
      | 'markStopping'
      | 'clearStopping'
      | 'markStoppingWithGeneration'
      | 'clearStoppingIfGeneration',
    version?: number,
    target?: StandInBindingTarget
  ): Promise<StandInInstanceBinding>
  lifecycle(
    userId: number,
    deviceId: string,
    operation: 'start' | 'stop',
    expectedVersion?: number
  ): Promise<PersonalStandInSettings>
  assistantLifecycle(
    userId: number,
    deviceId: string,
    roleId: string,
    operation: 'startAssistant' | 'stopAssistant',
    accountRevision: string
  ): Promise<{ roleId: string; stopped: boolean }>
  taskCommands: RuntimeTaskCommandsApi
  setTaskPermissions(
    userId: number,
    deviceId: string,
    taskId: string,
    taskPermissions: StandInTaskPermissions
  ): Promise<StandInTaskPermissionSnapshot>
  checkProcessing(userId: number, deviceId: string): Promise<StandInProcessingStatus>
  configureTelemetry(
    userId: number,
    deviceId: string,
    enabled: boolean,
    enabledSince?: number
  ): Promise<void>
  telemetryFacts(userId: number, deviceId: string): Promise<{ items: StandInTelemetryFact[] }>
  acknowledgeTelemetry(userId: number, deviceId: string, ids: string[]): Promise<void>
  connectionProviders(
    deviceId: string,
    options?: {
      checkAccounts?: boolean
      providerId?: string
      catalogSource?: 'device' | 'account' | 'temporary'
    }
  ): Promise<{ items: ConnectionProviderDescriptor[] }>
  connectionReadiness(
    deviceId: string,
    providerId: string,
    profile?: string,
    sources?: ConnectionReadinessSource[]
  ): Promise<ConnectionReadiness>
  installConnectionDependencies(
    deviceId: string,
    providerId: string,
    aliases: string[]
  ): Promise<unknown>
  enableConnectionDependencies?(
    deviceId: string,
    providerId: string,
    aliases: string[]
  ): Promise<unknown>
  enableConnectionPlugin?(
    deviceId: string,
    providerId: string,
    packageName: string
  ): Promise<unknown>
  emailAccounts?(
    deviceId: string,
    options?: { cursor?: string; limit?: number; ids?: string[] }
  ): Promise<StandInEmailAccountPage>
  saveEmailAccount?(deviceId: string, account: StandInEmailAccountInput): Promise<{ id: string }>
  removeEmailAccount?(deviceId: string, id: string): Promise<{ removed: boolean }>
  organizeWork(
    userId: number,
    deviceId: string,
    workId: string,
    messageIds: string[],
    targetWorkId?: string,
    telemetryAction?: 'split' | 'merge' | 'move' | 'undo'
  ): Promise<StandInInboxWork>
  memories(userId: number, deviceId: string): Promise<StandInMemory[]>
  reworkReport(userId: number, deviceId: string, roleId: string): Promise<StandInReworkReport>
  memoryRules(userId: number, deviceId: string): Promise<StandInMemoryRule[]>
  deleteMemoryRule(
    userId: number,
    deviceId: string,
    id: string,
    version: number,
    expectedUpdatedAt?: string
  ): Promise<void>
  saveMemory(
    userId: number,
    deviceId: string,
    memory: Pick<StandInMemory, 'content' | 'scope'> & Partial<StandInMemory>
  ): Promise<StandInMemory>
  deleteMemory(userId: number, deviceId: string, id: string, version: number): Promise<void>
  inbox(
    userId: number,
    deviceId: string
  ): Promise<{ items: StandInInboxWork[]; sourceErrors: StandInSourceError[] }>
  reportRuns(
    userId: number,
    deviceId: string,
    roleId: string,
    reportTaskIds: string[]
  ): Promise<{ report: Record<string, unknown> }>
  remoteRoleBranches(
    userId: number,
    deviceId: string,
    taskId: string
  ): Promise<{ items: RemoteStandInRoleBranch[] }>
  cancelRoleWork(
    userId: number,
    deviceId: string,
    taskId: string,
    root: string,
    branchTaskId?: string
  ): Promise<void>
  retryRoleWork(
    userId: number,
    deviceId: string,
    taskId: string,
    root: string,
    branchTaskId: string,
    attempt: number
  ): Promise<void>
  workMessages(
    userId: number,
    deviceId: string,
    workId: string
  ): Promise<{ messages: StandInInboxMessage[] }>
  runWork(
    userId: number,
    deviceId: string,
    workId: string,
    options?: { confirmThisRun?: boolean }
  ): Promise<WorkspaceRuntimeTaskAddress>
  adjustMessage(
    userId: number,
    deviceId: string,
    workId: string,
    messageId: string,
    targetWorkId?: string
  ): Promise<StandInInboxWork>
  retrySource(userId: number, deviceId: string, source: StandInSourceConnection): Promise<void>
  searchConnectionResources(
    deviceId: string,
    providerId: string,
    kind: string,
    query: string,
    cursor?: string,
    scope?: 'all',
    profile?: string
  ): Promise<{
    items: Pick<
      StandInSourceConnection,
      | 'id'
      | 'name'
      | 'kind'
      | 'profile'
      | 'accountId'
      | 'providerId'
      | 'scope'
      | 'collectionKey'
      | 'configurationSummary'
    >[]
    hasMore?: boolean
    nextCursor?: string
    availability?: {
      status: string
      code?: string
      authTarget?: import('./local/localConnectorAuth').LocalConnectorAuthTarget
    }
  }>
  conversation(
    userId: number,
    deviceId: string,
    message: string,
    roleId?: string,
    options?: Record<string, unknown>
  ): Promise<WorkspaceRuntimeTaskAddress>
  projectConversation(
    userId: number,
    deviceId: string,
    projectId: string,
    projectStore: ProjectStore,
    groupId: string,
    message?: string,
    options?: Record<string, unknown>
  ): Promise<{ taskId: string; address: WorkspaceRuntimeTaskAddress | null }>
  proposal(userId: number, deviceId: string, roleId?: string): Promise<StandInProposal | null>
  learningReport(userId: number, deviceId: string, roleId?: string): Promise<StandInLearningReport>
  runLearning(
    userId: number,
    deviceId: string,
    roleId?: string
  ): Promise<{ status: StandInLearningRunStatus }>
  resolveProposal(
    userId: number,
    deviceId: string,
    proposalId: string,
    accept: boolean,
    undoVersion?: number,
    options?: StandInProposalResolveOptions
  ): Promise<PersonalStandInSettings>
  proposalTransfer(
    userId: number,
    deviceId: string,
    proposalId: string,
    action: StandInProposalTransferAction,
    leaseId: string,
    recovery?: StandInProposalTransferRecovery | null
  ): Promise<StandInProposal>
  notifyAssignment(
    projectId: string,
    issueId: string,
    assignmentId: string,
    userId: number,
    deviceId: string
  ): Promise<void>
  personalGet(
    userId: number,
    deviceId: string,
    options?: {
      deviceSettingsOnly?: boolean
      roleDirectory?: boolean
      includeTeams?: boolean
      promptTeamRoleId?: string
      exportTeamRoleId?: string
    }
  ): Promise<PersonalStandInSettings>
  personalSave(
    userId: number,
    settings: PersonalStandInSettings,
    deviceId: string,
    transferRoleId?: string,
    definitionChange?: {
      kind: 'create' | 'update' | 'delete'
      roleId: string
      copyTeam?: boolean
      copyTeamPrompt?: boolean
      permissionEdit?: {
        revision: string | undefined
        before?: StandInTaskPermissions
        only?: boolean
      }
      settingsChanged?: boolean
      executionDeviceOnly?: boolean
      cloudOnly?: boolean
      recoveredModel?: { before?: RunnerModelIdentity; after?: RunnerModelIdentity }
    },
    portableTeam?: PersonalStandInSettings['portableTeam']
  ): Promise<PersonalStandInSettings>
  saveDelegationRoute(
    userId: number,
    deviceId: string,
    version: number,
    roleId: string,
    route: StandInDelegationRoute | null
  ): Promise<PersonalStandInSettings>
  readTask(
    deviceId: string,
    taskId: string,
    options?: {
      resolveActiveProvider?: boolean
      resolveIdentityConversation?: boolean
      includeTaskPermissions?: boolean
    }
  ): Promise<{
    success: boolean
    deviceId?: string
    conversationTaskId?: string
    task?: RuntimeTaskSummary
    code?: string
    error?: string
  }>
  assignmentTasks(
    userId: number,
    deviceId: string,
    assignments: Array<{ projectId: string; itemId: string; humanAssignmentId: string }>
  ): Promise<{ items: RuntimeTaskSummary[] }>
  catalog(
    deviceId: string,
    options?: {
      includeCodex?: boolean
      inventoryOnly?: boolean
      billingOnly?: boolean
      installationsOnly?: boolean
    }
  ): Promise<{
    models: RunnerModel[]
    installations?: Record<string, boolean>
    antigravity_app_key?: boolean
    provider_instances?: {
      id: string
      label: string
      runtime: RunnerModel['runtime']
      available: boolean
      installed?: boolean
      managed_model_available?: boolean
      use_for_new_chats?: boolean
    }[]
    runtimes?: RunnerModel['runtime'][]
    errors?: string[]
  }>
  run(
    projectId: string,
    issueId: string,
    userId: number,
    projectStore: ProjectStore,
    deviceId: string,
    standInId?: string
  ): Promise<WorkspaceRuntimeTaskAddress>
  list(
    userId: number,
    deviceId: string,
    includeDisabled?: boolean
  ): Promise<StandInProjectSettings[]>
  get(
    projectId: string,
    userId: number,
    projectStore: ProjectStore,
    deviceId: string,
    standInId?: string
  ): Promise<WorkspaceStandInSettings>
  save(
    projectId: string,
    userId: number,
    projectStore: ProjectStore,
    settings: WorkspaceStandInSettings,
    deviceId: string
  ): Promise<WorkspaceStandInSettings>
}

export function createStandInExecutorApi(
  transport: Request,
  dependencyPlugins?: ConnectionDependencyPluginApi,
  options?: {
    enableConnectionPlugin?: (
      deviceId: string,
      providerId: string,
      packageName: string
    ) => Promise<unknown>
  }
): StandInExecutorApi {
  const profiles = createProfileObserver()
  const personalReads = new Map<string, Promise<PersonalStandInSettings>>()
  const request: Request = async (method, payload, deviceId) => {
    const changesProfile = [
      'runtime.stand_in.personal.save',
      'runtime.stand_in.share.copy',
      'runtime.stand_in.personal.lifecycle',
      'runtime.stand_in.proposal.resolve',
      'runtime.stand_in.onboarding.complete',
    ].includes(method)
    const invalidate = () => {
      if (!changesProfile) return
      // A profile may be addressed through more than one verified Runtime route.
      const prefix = JSON.stringify([payload.userId]).slice(0, -1) + ','
      for (const key of personalReads.keys()) if (key.startsWith(prefix)) personalReads.delete(key)
    }
    invalidate()
    try {
      return await transport(method, payload, deviceId)
    } catch (error) {
      console.warn('[Stand-in] Executor request failed', {
        method,
        deviceId,
        projectId: payload.projectId,
        issueId: payload.issueId ?? payload.itemId,
        assignmentId: payload.assignmentId,
        userId: payload.userId ?? payload.recipientUserId,
        roleId: payload.standInId ?? payload.roleId,
        code: error && typeof error === 'object' && 'code' in error ? error.code : undefined,
      })
      const message = getStandInErrorMessage(error)
      throw Object.assign(
        new Error(message, { cause: error }),
        error && typeof error === 'object' ? error : {},
        { message, cause: error }
      )
    } finally {
      // A write may commit even when its response fails. Recovery must read afresh.
      invalidate()
    }
  }
  return {
    subscribeProfileReads: profiles.subscribe,
    taskCommands: createRuntimeTaskCommandsApi(request),
    setTaskPermissions: (userId, deviceId, taskId, taskPermissions) =>
      request('runtime.tasks.permissions.set', { userId, taskId, taskPermissions }, deviceId),
    gitConnection: (deviceId, input) => {
      const { channel, ...payload } = input
      if (channel === 'auth') {
        const { authOperation, ...target } = payload
        if (!['start', 'poll', 'cancel'].includes(String(authOperation)))
          throw new Error('Invalid authorization operation')
        return request(`runtime.local_connector_auth.${String(authOperation)}`, target, deviceId)
      }
      return request(
        channel === 'webhooks'
          ? 'runtime.connections.git.webhooks'
          : channel === 'authTarget'
            ? 'runtime.connections.git.authTarget'
            : 'runtime.connections.git.read',
        payload,
        deviceId
      )
    },
    onboarding: (userId, deviceId, language) =>
      request(
        'runtime.stand_in.onboarding.get',
        { userId, language, timezone: getDeviceTimezone() },
        deviceId
      ),
    completeOnboarding: async (userId, deviceId, weeklyReview, time, language) => {
      const result = await request<StandInOnboardingResult>(
        'runtime.stand_in.onboarding.complete',
        { userId, weeklyReview, time, language, timezone: getDeviceTimezone() },
        deviceId
      )
      if (result.settings) publishPersonalStandIn(result.settings)
      return result
    },
    processingStatus: (userId, deviceId) =>
      request('runtime.stand_in.processing.status', { userId }, deviceId),
    checkProcessing: (userId, deviceId) =>
      request('runtime.stand_in.processing.check', { userId }, deviceId),
    configureTelemetry: async (userId, deviceId, enabled, enabledSince) => {
      await request(
        'runtime.stand_in.telemetry.configure',
        { userId, enabled, ...(enabledSince == null ? {} : { enabledSince }) },
        deviceId
      )
    },
    telemetryFacts: (userId, deviceId) =>
      request('runtime.stand_in.telemetry.list', { userId }, deviceId),
    acknowledgeTelemetry: async (userId, deviceId, ids) => {
      await request('runtime.stand_in.telemetry.ack', { userId, ids }, deviceId)
    },
    connectionProviders: (deviceId, options) =>
      request('runtime.connections.catalog', options ?? {}, deviceId),
    connectionReadiness: (deviceId, providerId, profile, sources) =>
      request(
        'runtime.connections.readiness',
        { providerId, ...(profile ? { profile } : {}), ...(sources ? { sources } : {}) },
        deviceId
      ),
    installConnectionDependencies: (deviceId, providerId, aliases) =>
      installStandInConnectionDependencies({
        deviceId,
        providerId,
        aliases,
        plugins: dependencyPlugins,
        catalog: () =>
          request(
            'runtime.connections.catalog',
            { providerId, catalogSource: 'device', checkAccounts: false },
            deviceId
          ),
        installNative: selected =>
          request(
            'runtime.connections.dependencies.install',
            { providerId, aliases: selected },
            deviceId
          ),
      }),
    enableConnectionDependencies: (deviceId, providerId, aliases) =>
      enableStandInConnectionDependencies({
        deviceId,
        providerId,
        aliases,
        plugins: dependencyPlugins,
        catalog: () =>
          request(
            'runtime.connections.catalog',
            { providerId, catalogSource: 'device', checkAccounts: false },
            deviceId
          ),
        enableNative: pluginId =>
          resolveRuntimeProviderExtension('plugins').writeDevicePluginEnabled(
            pluginId,
            true,
            (rpcMethod, rpcParams) => request(rpcMethod, rpcParams ?? {}, deviceId)
          ),
      }),
    ...(options?.enableConnectionPlugin
      ? { enableConnectionPlugin: options.enableConnectionPlugin }
      : {}),
    emailAccounts: (deviceId, options) =>
      request(
        'runtime.connections.email.accounts',
        {
          action: 'list',
          ...(options?.ids ? { ids: options.ids } : {}),
          ...(options?.cursor ? { cursor: options.cursor } : {}),
          ...(options?.limit ? { limit: options.limit } : {}),
        },
        deviceId
      ),
    saveEmailAccount: (deviceId, account) =>
      request('runtime.connections.email.accounts', { action: 'save', account }, deviceId),
    removeEmailAccount: (deviceId, id) =>
      request('runtime.connections.email.accounts', { action: 'remove', id }, deviceId),
    memories: async (userId, deviceId) =>
      (
        await request<{ items: StandInMemory[] }>(
          'runtime.stand_in.memory.list',
          { userId },
          deviceId
        )
      ).items,
    saveMemory: (userId, deviceId, memory) =>
      request('runtime.stand_in.memory.save', { userId, memory }, deviceId),
    reworkReport: (userId, deviceId, roleId) =>
      request('runtime.stand_in.memory.rework_report', { userId, roleId }, deviceId),
    memoryRules: async (userId, deviceId) =>
      (
        await request<{ items: StandInMemoryRule[] }>(
          'runtime.stand_in.memory.rules.list',
          { userId },
          deviceId
        )
      ).items,
    deleteMemoryRule: async (userId, deviceId, id, version, expectedUpdatedAt) => {
      await request(
        'runtime.stand_in.memory.rules.delete',
        { userId, id, version, ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}) },
        deviceId
      )
    },
    deleteMemory: async (userId, deviceId, id, version) => {
      await request('runtime.stand_in.memory.delete', { userId, id, version }, deviceId)
    },
    inbox: (userId, deviceId) => request('runtime.stand_in.work.list', { userId }, deviceId),
    reportRuns: (userId, deviceId, roleId, reportTaskIds) =>
      request('runtime.stand_in.work.list', { userId, roleId, reportTaskIds }, deviceId),
    remoteRoleBranches: (userId, deviceId, taskId) =>
      request('runtime.stand_in.role_task.branches', { userId, taskId }, deviceId),
    cancelRoleWork: async (userId, deviceId, taskId, root, branchTaskId) => {
      await request(
        'runtime.stand_in.role_task.cancel',
        { userId, taskId, root, branchTaskId },
        deviceId
      )
    },
    retryRoleWork: async (userId, deviceId, taskId, root, branchTaskId, attempt) => {
      await request(
        'runtime.stand_in.role_task.retry',
        { userId, taskId, root, branchTaskId, attempt },
        deviceId
      )
    },
    workMessages: (userId, deviceId, workId) =>
      request('runtime.stand_in.work.messages', { userId, workId }, deviceId),
    runWork: (userId, deviceId, workId, options) =>
      request('runtime.stand_in.work.run', { userId, workId, ...options }, deviceId),
    organizeWork: (userId, deviceId, workId, messageIds, targetWorkId, telemetryAction) =>
      request(
        'runtime.stand_in.work.organize',
        {
          userId,
          workId,
          messageIds,
          targetWorkId,
          ...(telemetryAction ? { telemetryAction } : {}),
        },
        deviceId
      ),
    adjustMessage: (userId, deviceId, workId, messageId, targetWorkId) =>
      request(
        'runtime.stand_in.work.adjust',
        { userId, workId, messageId, targetWorkId },
        deviceId
      ),
    retrySource: (userId, deviceId, source) =>
      request('runtime.stand_in.source.retry', { userId, source }, deviceId),
    searchConnectionResources: (deviceId, providerId, kind, query, cursor, scope, profile) =>
      request(
        'runtime.connections.resources',
        {
          providerId,
          kind,
          query,
          cursor,
          ...(scope ? { scope } : {}),
          ...(profile ? { profile } : {}),
        },
        deviceId
      ),
    conversation: (userId, deviceId, message, roleId, options) =>
      request('runtime.stand_in.conversation', { userId, message, roleId, options }, deviceId),
    projectProcessing: (userId, deviceId, target, check = false) =>
      request(
        check
          ? 'runtime.project_coordinator.processing.check'
          : 'runtime.project_coordinator.processing.get',
        { userId, ...target },
        deviceId
      ),
    projectCoordination: (userId, deviceId, target, update) =>
      request(
        update === undefined
          ? 'runtime.project_coordinator.binding.get'
          : 'runtime.project_coordinator.binding.save',
        { userId, ...target, ...(update === undefined ? {} : { binding: update }) },
        deviceId
      ),
    projectConversation: (userId, deviceId, projectId, projectStore, groupId, message, options) =>
      request(
        'runtime.project_coordinator.conversation',
        { userId, projectId, projectStore, groupId, message, options },
        deviceId
      ),
    proposal: (userId, deviceId, roleId) =>
      request('runtime.stand_in.proposal.get', { userId, roleId }, deviceId),
    runLearning: (userId, deviceId, roleId) =>
      request('runtime.stand_in.learning.run', { userId, roleId }, deviceId),
    learningReport: async (userId, deviceId, roleId) => {
      const report = await request<StandInLearningReport | null>(
        'runtime.stand_in.proposal.get',
        { userId, roleId, learningReport: true },
        deviceId
      )
      const revision = report?.revision
      if (
        !report ||
        !Number.isInteger(report.iterations) ||
        (revision && (!revision.id?.startsWith('ghost:') || !Number.isInteger(revision.version)))
      ) {
        throw new Error(getStandInErrorMessage({ code: 'stand_in_unavailable' }))
      }
      return report
    },
    resolveProposal: async (userId, deviceId, proposalId, accept, undoVersion, options) => {
      const saved = await request<PersonalStandInSettings>(
        'runtime.stand_in.proposal.resolve',
        {
          userId,
          proposalId,
          accept,
          ...(undoVersion !== undefined ? { undoVersion } : {}),
          ...(options?.skipSettingsSave ? { skipSettingsSave: true } : {}),
          ...(options?.leaseId ? { leaseId: options.leaseId } : {}),
          ...(options?.discardPartialTransfer ? { discardPartialTransfer: true } : {}),
        },
        deviceId
      )
      publishPersonalStandIn(saved)
      return saved
    },
    proposalTransfer: async (userId, deviceId, proposalId, action, leaseId, recovery) =>
      request<StandInProposal>(
        'runtime.stand_in.proposal.resolve',
        {
          userId,
          proposalId,
          accept: true,
          transferAction: action,
          leaseId,
          ...(recovery ? { recovery } : {}),
          ...(action === 'release' && recovery === null ? { clearRecovery: true } : {}),
        },
        deviceId
      ),
    notifyAssignment: async (projectId, itemId, assignmentId, recipientUserId, deviceId) => {
      await request(
        'runtime.stand_in.assignment',
        { projectId, itemId, assignmentId, recipientUserId },
        deviceId
      )
    },
    sharing: {
      list: (userId, deviceId) => request('runtime.stand_in.share.list', { userId }, deviceId),
      searchUsers: (userId, deviceId, query) =>
        request('runtime.stand_in.share.search_users', { userId, query }, deviceId),
      definition: (userId, deviceId, kind, id) =>
        request('runtime.stand_in.share.definition', { userId, kind, id }, deviceId),
      publish: async (userId, deviceId, share) => {
        await request('runtime.stand_in.share.publish', { userId, share }, deviceId)
      },
      direct: async (userId, deviceId, entry) => {
        await request(
          'runtime.stand_in.share.direct',
          {
            userId,
            ownerUserId: entry.owner_user_id,
            kind: entry.resource_kind,
            id: entry.source_id,
          },
          deviceId
        )
      },
      revoke: async (userId, deviceId, entry) => {
        await request(
          'runtime.stand_in.share.revoke',
          {
            userId,
            kind: entry.resource_kind,
            id: entry.source_id,
            recipientUserId: entry.recipient_user_id,
          },
          deviceId
        )
      },
      copy: async (userId, deviceId, entry, update = false) => {
        const settings = await request<PersonalStandInSettings>(
          'runtime.stand_in.share.copy',
          {
            userId,
            ownerUserId: entry.owner_user_id,
            kind: entry.resource_kind,
            id: entry.source_id,
            expectedRevision: entry.revision,
            update,
          },
          deviceId
        )
        publishPersonalStandIn(settings)
        return settings
      },
    },
    deviceIdentity: deviceId => request('runtime.stand_in.device_identity', {}, deviceId),
    personalGet: (userId, deviceId, options) => {
      const key = JSON.stringify([
        userId,
        deviceId,
        Boolean(options?.includeTeams),
        options?.promptTeamRoleId,
        options?.exportTeamRoleId,
      ])
      const pending = personalReads.get(key)
      if (pending) return pending
      const result = request<PersonalStandInSettings>(
        'runtime.stand_in.personal.get',
        {
          userId,
          ...(options?.promptTeamRoleId ? { promptTeamRoleId: options.promptTeamRoleId } : {}),
          ...(options?.includeTeams ? { includeTeams: true } : {}),
          ...(options?.exportTeamRoleId ? { exportTeamRoleId: options.exportTeamRoleId } : {}),
        },
        deviceId
      )
      personalReads.set(key, result)
      const clear = () => {
        if (personalReads.get(key) === result) personalReads.delete(key)
      }
      void result.then(settings => {
        if (personalReads.get(key) !== result) return
        clear()
        profiles.receive(settings)
      }, clear)
      return result
    },
    binding: (deviceId, operation = 'get', version, target) =>
      request('runtime.stand_in.binding', { operation, version, target }, deviceId),
    assistantLifecycle: (userId, deviceId, roleId, operation, accountRevision) =>
      request(
        'runtime.stand_in.personal.lifecycle',
        { userId, roleId, operation, accountRevision },
        deviceId
      ),
    lifecycle: async (userId, deviceId, operation, expectedVersion) => {
      const saved = await request<PersonalStandInSettings>(
        'runtime.stand_in.personal.lifecycle',
        expectedVersion === undefined
          ? { userId, operation }
          : {
              userId,
              operation: operation === 'stop' ? 'stopIfVersion' : 'startIfVersion',
              expectedVersion,
            },
        deviceId
      )
      publishPersonalStandIn(saved)
      return saved
    },
    personalSave: async (userId, settings, deviceId, transferRoleId, change, portableTeam) => {
      const configuration = { ...settings }
      delete configuration.bindableTeams
      delete configuration.portableTeam
      delete configuration.teamImportVersion
      if (portableTeam && !settings.teamImportVersion) {
        throw Object.assign(new Error('The target Executor cannot import this Team'), {
          code: 'stand_in_team_import_unsupported',
        })
      }
      if (change?.copyTeam) {
        const capabilities = await request<PersonalStandInSettings>(
          'runtime.stand_in.personal.get',
          { userId, checkTeamCopy: true },
          deviceId
        )
        if (!capabilities.teamCopyVersion) {
          throw Object.assign(new Error('The target Executor cannot copy an assistant Team'), {
            code: 'stand_in_team_copy_unsupported',
          })
        }
      }
      delete configuration.teamCopyVersion
      const saved = await request<PersonalStandInSettings>(
        'runtime.stand_in.personal.save',
        {
          userId,
          settings: configuration,
          ...(change?.kind === 'delete' ? { deleteRoleId: change.roleId } : {}),
          ...(change?.copyTeamPrompt !== undefined
            ? { copyTeamPrompt: change.copyTeamPrompt }
            : {}),
          ...(change?.copyTeam ? { copyTeamRoleId: change.roleId } : {}),
          ...(transferRoleId !== undefined ? { transferRoleId } : {}),
          ...(portableTeam ? { portableTeam } : {}),
        },
        deviceId
      )
      publishPersonalStandIn(saved)
      return saved
    },
    saveDelegationRoute: async (userId, deviceId, version, roleId, route) => {
      const saved = await request<PersonalStandInSettings>(
        'runtime.stand_in.personal.save',
        { userId, delegationRoute: { version, roleId, route } },
        deviceId
      )
      publishPersonalStandIn(saved)
      return saved
    },
    readTask: async (deviceId, taskId, options) => {
      try {
        const result = await request<Awaited<ReturnType<StandInExecutorApi['readTask']>>>(
          'runtime.tasks.get',
          { taskId, ...options },
          deviceId
        )
        // The selected transport route owns this read. Runtime-local IDs are not routable aliases.
        return { ...result, deviceId }
      } catch (error) {
        // A missing first conversation is an empty lookup on both transports.
        if (
          error &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'task_not_found'
        )
          return { success: false, code: 'task_not_found' }
        throw error
      }
    },
    assignmentTasks: (userId, deviceId, assignments) =>
      request('runtime.stand_in.assignment_tasks', { userId, assignments }, deviceId),
    catalog: (deviceId, options) => request('runtime.runner.catalog', options ?? {}, deviceId),
    run: (projectId, issueId, userId, projectStore, deviceId, standInId) =>
      request(
        'runtime.stand_in.run',
        { projectId, issueId, userId, projectStore, ...(standInId ? { standInId } : {}) },
        deviceId
      ),
    list: async (userId, deviceId, includeDisabled) =>
      (
        await request<{ items: StandInProjectSettings[] }>(
          'runtime.stand_in.list',
          { userId, ...(includeDisabled ? { includeDisabled: true } : {}) },
          deviceId
        )
      ).items,
    get: (projectId, userId, projectStore, deviceId, standInId = 'default') =>
      request('runtime.stand_in.get', { projectId, userId, projectStore, standInId }, deviceId),
    save: (projectId, userId, projectStore, settings, deviceId) =>
      request('runtime.stand_in.save', { projectId, userId, projectStore, settings }, deviceId),
  }
}

type SettingsListener = (settings: StandInProjectSettings) => void
const listeners = new Set<SettingsListener>()
export function subscribeStandInSettings(listener: SettingsListener) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Each Executor owns its settings; the client only reads and edits them. */
export function bindProjectStandInApi(
  api: StandInExecutorApi,
  userId: number,
  projectStore: ProjectStore,
  currentIdentity: () => Promise<{ deviceId: string } | null>
): NonNullable<SharedWorkspaceApi['standIn']> {
  const resolveDevice = async (deviceId?: string) => {
    const target = deviceId || (await currentIdentity())?.deviceId
    if (!target) throw new Error(getStandInErrorMessage({ code: 'stand_in_unavailable' }))
    return target
  }
  return {
    async run(projectId, issueId, deviceId, standInId) {
      const target = await resolveDevice(deviceId)
      return api.run(projectId, issueId, userId, projectStore, target, standInId)
    },
    async get(projectId, deviceId, standInId = 'default') {
      const target = await resolveDevice(deviceId)
      return api.get(projectId, userId, projectStore, target, standInId)
    },
    async save(projectId, settings, deviceId) {
      const target = await resolveDevice(deviceId)
      const saved = await api.save(projectId, userId, projectStore, settings, target)
      for (const listener of listeners) listener({ ...saved, projectId, projectStore, userId })
      return saved
    },
  }
}
