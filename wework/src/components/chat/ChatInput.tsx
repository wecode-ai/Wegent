import { recordComponentRenderDiagnostic } from '@wegent/collaboration/conversation/conversationDiagnostics'
import type { WorkbenchModelPicker } from '@/components/layout/WorkbenchHarnessSelector'
import { appendConversationMentionContext } from '@/lib/conversation-mentions'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import {
  useComposerMessageSequence,
  type ComposerMessageSequenceTarget,
} from './composer/useComposerMessageSequence'
import type { CloudProject } from '@/api/deliveries'
import type { RuntimeMessageSequenceStep } from '@/api/runtimeMessageSequence'
import { Button } from '@/components/ui/button'
import { X } from 'lucide-react'
import type { QuickPhrase } from '@/desktop/appPreferences'
import type { MessageSequenceMenu } from '@wegent/collaboration/composer/QuickPhraseMenu'
import { buildRefinedPluginPrompt, buildTrialTemplatePrompt } from '@/features/plugins/pluginTrial'
import type { PluginTrialRefinementRequest } from '@/features/plugins/usePluginTrialPromptRefinement'
import { ReplyPredictionProvider } from '@/features/reply-predictions/ReplyPredictionProvider'
import { requiresNewConversationForModelSwitch } from '@/features/workbench/runtimeModelSelection'
import { ComposerPreferencesContext } from '@/features/workbench/workbenchContexts'
import { useIsMobile } from '@/hooks/useIsMobile'
import { usePersistentModeEnabled } from '@/features/app-preferences/useAppPreferencesState'
import {
  getDefaultModelOptions,
  isAntigravityModel,
  isAntigravityProviderId,
  isSameModelSelection,
  MODEL_SELECTION_OPTION,
  withPersistentMode,
} from '@wegent/collaboration/controls/model-ui'
import { useTranslation } from '@/hooks/useTranslation'
import {
  buildConversationMentionCandidates,
  type ConversationMentionCandidate,
} from '@/lib/conversation-mentions'
import { connectionEventSubscriptions } from '@/lib/runtime-connection-events'
import { visibleRuntimeGoal } from '@/lib/runtime-goal'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import { isDeviceRuntimeProject } from '@/lib/runtime-project-state'
import type { ProjectWorktreeAvailability } from '@/lib/worktree-availability'
import type {
  Attachment,
  DeviceInfo,
  LocalDeviceApp,
  LocalDeviceSkill,
  ModelOptions,
  ModelSelectionConfig,
  PluginPathComponent,
  ProjectExecutionMode,
  ProjectWithTasks,
  RuntimeContextUsage,
  RuntimeGoal,
  RuntimeGoalExecutionStatus,
  RuntimeName,
  RuntimePlanEventPayload,
  RuntimeTaskAddress,
  RuntimeTaskInteractionStatus,
  RuntimeWorkListResponse,
  SkillRef,
  UnifiedModel,
  UnifiedSkill,
} from '@/types/api'
import type { GuidanceWorkbenchMessage, QueuedWorkbenchMessage } from '@/types/workbench'
import type { CodeCommentContext, WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import { findRuntimeTask } from '@wegent/chat-core/runtime-task-lookup'
import { applySwarmCommandPrefix, ComposerErrorBanner } from '@wegent/collaboration/composer'
import { PluginTrialSelectionContext } from '@wegent/collaboration/composer/PluginTrialSelectionContext'
import { PluginTrialTemplateStrip } from '@wegent/collaboration/composer/PluginTrialTemplateStrip'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import type { ProjectWorkBarProps } from '@wegent/collaboration/controls/ProjectWorkBar'
import type { ModelSelectorCloseReason } from '@wegent/collaboration/controls/model-selector-types'
import {
  forwardRef,
  useCallback,
  useContext,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'
import { ConversationQueuePanel } from './ConversationQueuePanel'
import { ComposerMessageSequenceQueue } from './composer/ComposerMessageSequenceQueue'
import { QuotaWaitStatus } from './QuotaWaitStatus'
import { CompactChatComposer } from './composer/CompactChatComposer'
import { ComposerPluginIcon } from './composer/ComposerPluginIcon'
import type { ComposerTextareaHandle } from './composer/ComposerTextarea'
import type { ComposerFollowUpBehavior } from './composer/composerTextareaTypes'
import { ConversationEventContext } from './composer/ConversationEventContext'
import { ComposerAvailabilityContext } from './composer/composerAvailability'
import { ProjectChatComposer } from './composer/ProjectChatComposer'
import { TaskPlanProgress } from './composer/TaskPlanProgress'
import type {
  ComposerCloudMentionCandidate,
  ComposerCloudMentionSource,
} from './composer/composerMentionCandidates'
import type {
  ComposerExternalMentionCandidate,
  ComposerExternalMentionSource,
} from './composer/composerTextareaTypes'
import {
  RUNTIME_COMMAND_APPROVAL_OPTION,
  RUNTIME_PERMISSION_MODE_OPTION,
  restrictedRuntimePermissionModes,
  runtimeCommandApprovalMode,
  runtimePermissionMode,
} from '@wegent/chat-core/runtime-permission'
import type { ComposerPermissionControls } from '@wegent/collaboration/controls'
import { composerPermissionLimits } from '@wegent/collaboration/controls/runtimeModelSelection'
import { Tooltip } from '@/components/ui/tooltip'

export type ProjectCreateMode = 'scratch' | 'existing' | 'git'

export type ChatInputHandle = ComposerTextareaHandle
const emptyConversationQueue = { queuedMessages: [], guidanceMessages: [] }

export interface ProjectChatControls {
  scopeKey?: string
  models: UnifiedModel[]
  skills: UnifiedSkill[]
  selectedModel: UnifiedModel | null
  activeModel?: UnifiedModel | null
  activeModelSelection?: ModelSelectionConfig | null
  activeModelProvider?: string | null
  fixedModelName?: string
  supportsModelProviderSwitch?: boolean
  modelSwitchMode?: 'session'
  requiresNewSession?: boolean
  pendingHandoffDraft?: boolean
  pendingHandoffRuntime?: RuntimeName | null
  onSessionStartConfirmed?(model: UnifiedModel): void
  selectedModelOptions: ModelOptions
  permissionControls?: ComposerPermissionControls | null
  permissionError?: { message: string; dismiss(): void }
  isModelSelectionReady?: boolean
  trialTemplates?: PluginPathComponent[]
  trialPluginName?: string
  trialPluginApp?: LocalDeviceApp
  hasConversationContext?: boolean
  showTrialGuide?: (title: string, app: LocalDeviceApp) => void
  onDismissTrialGuide?: () => void
  onRefineTrialPrompt?: (request: PluginTrialRefinementRequest) => Promise<string>
  dismissTrialGuide?: () => void
  selectedSkills: SkillRef[]
  attachments: Attachment[]
  uploadingFiles: Map<string, { file: File; progress: number }>
  errors: Map<string, string>
  contextUsage?: RuntimeContextUsage
  isOptionsLocked: boolean
  modelSelectorOpenSignal?: number
  modelSelectorEmptyState?: ReactNode
  modelSelectorCatalogNotice?: ReactNode
  onModelSelectorOpenChange?: (open: boolean, closeReason?: ModelSelectorCloseReason) => void
  setSelectedModel: (model: UnifiedModel | null) => void
  setSelectedModelAndOptions?: (model: UnifiedModel, options: ModelOptions) => void
  continueInNewConversation?: (
    model: UnifiedModel,
    options?: ModelOptions,
    source?: {
      address?: RuntimeTaskAddress
      draft?: string
    }
  ) => void
  setSelectedModelOption: (optionId: string, value: string) => void
  getSelectedModel?: () => UnifiedModel | null
  getSelectedModelOptions?: () => ModelOptions
  onBlockedModelSelect?: (model: UnifiedModel, message?: string) => void
  toggleSkill: (skill: SkillRef) => void
  handleFileSelect: (files: File | File[]) => Promise<void>
  removeAttachment: (attachmentId: number) => Promise<void>
  releaseAttachmentForScope?: (scope: string, attachmentId: number) => void
  dismissAttachmentError?: (filename: string) => void
  listLocalSkills: () => Promise<LocalDeviceSkill[]>
  listLocalApps?: () => Promise<LocalDeviceApp[]>
}

export interface ProjectWorkControls {
  standaloneTaskScope?: ProjectWorkBarProps['standaloneTaskScope']
  projectSelectorLabel?: string
  projectMenuLabels?: ProjectWorkBarProps['menuLabels']
  projects: ProjectWithTasks[]
  devices: DeviceInfo[]
  runtimeWork?: RuntimeWorkListResponse | null
  currentProject?: ProjectWithTasks | null
  currentProjectId?: number
  currentStandaloneDeviceId?: string | null
  currentRuntimeDeviceId?: string | null
  currentRuntimeTask?: RuntimeTaskAddress | null
  selectedDeviceWorkspaceId?: number | null
  pendingProjectWorkspaceProjectId?: number | null
  executionMode: ProjectExecutionMode
  executionModeLocked?: boolean
  worktreeAvailability?: ProjectWorktreeAvailability
  onSelectProject: (projectId: number | null) => void
  onSelectStandaloneDevice: (deviceId: string | null) => void
  onSelectProjectWorkspace?: (projectId: number, deviceWorkspaceId: number | null) => void
  onBindProjectWorkspace?: (projectId: number) => void
  onExecutionModeChange: (mode: ProjectExecutionMode) => void
  onCreateProjectMode?: (mode: ProjectCreateMode) => void
  branchName?: string
  branchLoading?: boolean
  onListBranches?: () => Promise<string[]>
  onCheckoutBranch?: (branchName: string) => Promise<void>
  onCreateBranch?: (branchName: string) => Promise<void>
  worktreeBranch?: string | null
  onWorktreeBranchChange?: (branchName: string | null) => void
  // When false, the project trigger renders a static folder icon instead of the
  // hover-to-clear button (for defaults that cannot be cleared from the bar).
  showProjectClearButton?: boolean
  showProjectSelector?: boolean
  projectMenuOpenSignal?: number
  projectMenuAnchorElement?: HTMLElement | null
}

export interface ChatInputProps {
  predictionAddress?: RuntimeTaskAddress | null
  runtimeTokenMetricsAddress?: RuntimeTaskAddress | null
  presentation?: 'chat' | 'document' | 'configuration'
  value: string
  onChange: (value: string) => void
  onBlur?: () => void
  onCompositionStart?: () => void
  onCompositionEnd?: () => void
  onSubmit: (
    valueOverride?: string,
    options?: ChatSubmitOptions
  ) => void | boolean | Promise<void | boolean>
  disabled: boolean
  showPluginPicker?: boolean
  pluginPickerIconOnly?: boolean
  submitDisabled?: boolean
  requireText?: boolean
  allowEmptySubmit?: boolean
  error?: string | null
  errorAction?: ReactNode
  onDismissError?: () => void
  disabledReason?: string
  placeholder?: string
  inputTestId?: string
  nativeEmptyCaret?: boolean
  submitButtonTestId?: string
  submitLabel?: string
  showSubmitButton?: boolean
  showAttachmentActions?: boolean
  variant?: 'compact' | 'desktop'
  collapseWhenIdle?: boolean
  alwaysShowComposerToolbar?: boolean
  projectPhrases?: QuickPhrase[]
  sequenceMenu?: MessageSequenceMenu
  messageSequenceTarget?: ComposerMessageSequenceTarget
  sequenceQueueOnly?: boolean
  draftEditorReadyRef?: Ref<boolean>
  projectChat?: ProjectChatControls
  projectWork?: ProjectWorkControls
  conversationMentionSource?: {
    runtimeWork: RuntimeWorkListResponse | null
    currentTask?: RuntimeTaskAddress | null
  }
  showProjectWorkBar?: boolean
  projectWorkBar?: ReactNode
  showModelSelector?: boolean
  showExecutionTools?: boolean
  queuedMessages?: QueuedWorkbenchMessage[]
  guidanceMessages?: GuidanceWorkbenchMessage[]
  codeComments?: CodeCommentContext[]
  onCancelQueuedMessage?: (id: string) => void
  onForceStartQueuedMessage?: (id: string) => void
  onRetryQueuedMessage?: (id: string) => void
  onSendQueuedAsGuidance?: (id: string) => void
  canExpediteQueuedMessage?: (id: string) => boolean
  onInterruptAndSendQueuedMessage?: (id: string) => void
  onEditQueuedMessage?: (id: string) => void
  onReorderQueuedMessages?: (sourceId: string, targetId: string) => void
  queuePaused?: boolean
  onResumeQueue?: () => void
  onResumeQueueWithInput?: (
    valueOverride?: string,
    options?: ChatSubmitOptions
  ) => boolean | void | Promise<boolean | void>
  onClearQueue?: () => void
  onCancelGuidanceMessage?: (id: string) => void
  onClearCodeComments?: () => void
  onOpenSkillFile?: (path: string) => void
  workspaceTarget?: WorkspaceTarget | null
  workspaceFileApi?: WorkspaceFileApi
  cloudMentionSource?: ComposerCloudMentionSource
  externalMentionCandidates?: ComposerExternalMentionSource
  mentionScope?: 'all' | 'external'
  cloudProjectCandidates?: ComposerCloudMentionCandidate[]
  cloudSpaceEnabled?: boolean
  onSelectExternalMention?: (candidate: ComposerExternalMentionCandidate) => void
  onSelectCloudProject?: (project: CloudProject) => void
  isStreaming?: boolean
  isPersistentTurnActive?: boolean
  inlineGuidanceMessageIds?: Pick<ReadonlySet<string>, 'has'>
  showPauseButton?: boolean
  onPause?: () => void
  showWorkspaceMenu?: boolean
  contextHeader?: ReactNode
  allowContextHeaderCollapse?: boolean
  inputLeadingContext?: ReactNode
  hideDraftEditor?: boolean
  onDismissInputLeadingContext?: () => void
  toolbarLeadingContext?: ReactNode
  projectWorkBarMiddleContext?: ReactNode
  projectWorkBarTrailingContext?: ReactNode
  projectWorkBarEndContext?: ReactNode
  workbenchPicker?: WorkbenchModelPicker
  modelSelectorOverride?: ReactNode
  onCompactContext?: () => void | Promise<void>
  goal?: RuntimeGoal | null
  goalContinuing?: boolean
  goalExecutionStatus?: RuntimeGoalExecutionStatus | null
  eventSubscriptions?: unknown
  eventSubscriptionScope?: string
  showLocalGitSettings?: boolean
  onRefreshEventSubscription?: (key: string) => Promise<void>
  onCancelEventSubscription?: (key: string) => Promise<void>
  eventCancellationUnavailable?: boolean
  eventCancellationUnsupported?: boolean
  interactionStatus?: RuntimeTaskInteractionStatus | null
  taskPlan?: RuntimePlanEventPayload | null
  goalDraftActive?: boolean
  onSetGoal?: () => void
  onConfigureSupervisor?: () => void
  supervisorEnabled?: boolean
  supervisorPending?: boolean
  onCancelGoalDraft?: () => void
  onEditGoal?: () => void
  onPauseGoal?: () => void
  onResumeGoal?: () => void
  onClearGoal?: () => void
}

export interface ChatSubmitOptions {
  guideWhenBusy?: boolean
  interruptWhenBusy?: boolean
}

interface PendingQueuedSend {
  valueOverride?: string
  options?: ChatSubmitOptions
  swarmMode?: boolean
}

interface PendingModelSelection {
  model: UnifiedModel | null
  options?: ModelOptions
  continueInNewConversation: boolean
  onSessionStartConfirmed?: (model: UnifiedModel) => void
}

function isSameModel(left: UnifiedModel | null | undefined, right: UnifiedModel | null): boolean {
  return left?.name === right?.name && left?.type === right?.type
}

export const ChatInput = forwardRef<ChatInputHandle, ChatInputProps>(
  function ChatInput(props, ref) {
    return (
      <ReplyPredictionProvider
        address={
          props.predictionAddress === undefined
            ? props.projectWork?.currentRuntimeTask
            : props.predictionAddress
        }
        blocked={
          props.disabled ||
          props.isStreaming ||
          Boolean(
            props.projectChat?.attachments.length ||
            props.projectChat?.uploadingFiles.size ||
            props.codeComments?.length ||
            props.projectChat?.selectedSkills.length
          )
        }
      >
        <ChatInputBody {...props} ref={ref} />
      </ReplyPredictionProvider>
    )
  }
)

const ChatInputBody = forwardRef<ChatInputHandle, ChatInputProps>(function ChatInputBody(
  {
    value,
    runtimeTokenMetricsAddress,
    presentation,
    onChange,
    onBlur,
    onCompositionStart,
    onCompositionEnd,
    onSubmit,
    disabled,
    showPluginPicker = true,
    pluginPickerIconOnly = false,
    submitDisabled = false,
    requireText = false,
    allowEmptySubmit = false,
    error,
    errorAction,
    onDismissError,
    disabledReason,
    placeholder,
    inputTestId,
    nativeEmptyCaret = false,
    submitButtonTestId,
    submitLabel,
    showSubmitButton,
    showAttachmentActions,
    variant = 'compact',
    collapseWhenIdle = false,
    alwaysShowComposerToolbar = false,
    projectPhrases,
    sequenceMenu,
    messageSequenceTarget,
    sequenceQueueOnly = false,
    draftEditorReadyRef,
    projectChat,
    projectWork,
    showProjectWorkBar = true,
    showExecutionTools = true,
    showModelSelector,
    queuedMessages = [],
    guidanceMessages = [],
    codeComments = [],
    onCancelQueuedMessage,
    onForceStartQueuedMessage,
    onRetryQueuedMessage,
    onSendQueuedAsGuidance,
    canExpediteQueuedMessage,
    onInterruptAndSendQueuedMessage,
    onEditQueuedMessage,
    onReorderQueuedMessages,
    queuePaused,
    onResumeQueue,
    onResumeQueueWithInput,
    onClearQueue,
    onCancelGuidanceMessage,
    onClearCodeComments,
    onOpenSkillFile,
    workspaceTarget,
    workspaceFileApi,
    cloudMentionSource,
    externalMentionCandidates,
    mentionScope,
    conversationMentionSource,
    cloudProjectCandidates,
    cloudSpaceEnabled,
    onSelectExternalMention,
    onSelectCloudProject,
    isStreaming = false,
    isPersistentTurnActive = false,
    inlineGuidanceMessageIds,
    showPauseButton,
    onPause,
    showWorkspaceMenu,
    contextHeader,
    allowContextHeaderCollapse,
    inputLeadingContext,
    hideDraftEditor,
    onDismissInputLeadingContext,
    toolbarLeadingContext,
    projectWorkBarMiddleContext,
    projectWorkBar,
    projectWorkBarTrailingContext,
    projectWorkBarEndContext,
    workbenchPicker,
    modelSelectorOverride,
    onCompactContext,
    goal,
    goalContinuing = false,
    goalExecutionStatus = null,
    eventSubscriptions,
    eventSubscriptionScope,
    showLocalGitSettings,
    onRefreshEventSubscription,
    onCancelEventSubscription,
    eventCancellationUnavailable,
    eventCancellationUnsupported,
    interactionStatus,
    taskPlan,
    goalDraftActive = false,
    onSetGoal,
    onConfigureSupervisor,
    supervisorEnabled = false,
    supervisorPending = false,
    onCancelGoalDraft,
    onEditGoal,
    onPauseGoal,
    onResumeGoal,
    onClearGoal,
  },
  ref
) {
  recordComponentRenderDiagnostic('chat-input')
  const { t } = useTranslation('common')
  const isMobile = useIsMobile()
  const persistentModeEnabled = usePersistentModeEnabled()
  const { t: tChat } = useTranslation('chat')
  const preferences = useContext(ComposerPreferencesContext)
  const sendKey = preferences.send_key ?? 'enter'
  const followUpBehavior: ComposerFollowUpBehavior = isPersistentTurnActive
    ? 'send-only'
    : (preferences.follow_up_behavior ?? 'queue')
  const [pendingQueuedSend, setPendingQueuedSend] = useState<PendingQueuedSend | null>(null)
  const [queuedEdit, setQueuedEdit] = useState<{
    scope: string
    step: RuntimeMessageSequenceStep
    value: string
    saving?: boolean
    error?: string
  } | null>(null)
  const sequenceSteps = messageSequenceTarget?.queue?.snapshot.steps
  const sequencePositions = useMemo(
    () => new Map(sequenceSteps?.map((step, index) => [step.id, index])),
    [sequenceSteps]
  )
  const activeQueuedEdit = queuedEdit?.scope === messageSequenceTarget?.scope ? queuedEdit : null
  const swarmDraftRevisionRef = useRef(0)
  const externalSetValueDepthRef = useRef(0)
  const runExternalSetValue = (nextValue: string, selectionOffset?: number) => {
    externalSetValueDepthRef.current += 1
    try {
      composerRef.current?.setValue(nextValue, selectionOffset)
    } finally {
      externalSetValueDepthRef.current -= 1
    }
  }
  const changeComposerValue = activeQueuedEdit
    ? (value: string) => setQueuedEdit(edit => (edit && !edit.saving ? { ...edit, value } : edit))
    : (nextValue: string) => {
        if (externalSetValueDepthRef.current === 0) {
          swarmDraftRevisionRef.current += 1
        }
        onChange(nextValue)
      }
  const [pendingModelSelection, setPendingModelSelection] = useState<PendingModelSelection | null>(
    null
  )

  const composerRef = useRef<ComposerTextareaHandle>(null)
  const sequenceEditContainer = useRef<HTMLDivElement>(null)
  useFocusRequest(sequenceEditContainer, activeQueuedEdit?.step.id, {
    enabled: sequenceQueueOnly && Boolean(activeQueuedEdit),
    selector: '[data-testid="pending-sequence-message-input"]',
  })

  useImperativeHandle(
    ref,
    () => ({
      get element() {
        return composerRef.current?.element ?? null
      },
      focus: () => composerRef.current?.focus(),
      getValue: () => composerRef.current?.getValue() ?? value,
      insertReference: reference => composerRef.current?.insertReference(reference),
      setValue: (nextValue, selectionOffset) => runExternalSetValue(nextValue, selectionOffset),
    }),
    [value]
  )

  // Apply through the live composer handle so BufferedChatInput's debounced parent
  // onChange path cannot leave ProseMirror on the pre-apply draft for ~300ms.
  const applyRefinedPrompt = (prompt: string) => {
    if (activeQueuedEdit?.saving) return
    const next = buildRefinedPluginPrompt(composerRef.current?.getValue() ?? value, prompt)
    composerRef.current?.setValue(next)
    changeComposerValue(next)
  }

  const handleEditQueuedMessage = (id: string) => {
    onEditQueuedMessage?.(id)
    composerRef.current?.focus()
  }

  function editSequenceStep(step: RuntimeMessageSequenceStep) {
    if (!messageSequenceTarget || activeQueuedEdit?.saving) return
    setQueuedEdit({ scope: messageSequenceTarget.scope, step, value: step.content })
    composerRef.current?.focus()
  }

  async function saveSequenceStep(content: string) {
    if (!activeQueuedEdit || activeQueuedEdit.saving || !content) return
    const edit = { ...activeQueuedEdit, value: content }
    const queue = messageSequenceTarget?.queue
    const index = sequencePositions.get(edit.step.id)
    const current = index === undefined ? undefined : sequenceSteps?.[index]
    if (
      !queue ||
      !current ||
      current.content !== edit.step.content ||
      (queue.snapshot.started && current.id === queue.snapshot.steps[0]?.id)
    ) {
      setQueuedEdit({ ...edit, error: t('workbench.message_sequence_edit_reopen') })
      return
    }
    const pending = { ...edit, saving: true, error: undefined }
    setQueuedEdit(pending)
    try {
      const { additionalContext: previousContext, ...step } = current
      const retainedContext = { ...previousContext }
      delete retainedContext.referencedConversations
      const additionalContext = appendConversationMentionContext(
        content,
        Object.keys(retainedContext).length ? retainedContext : undefined
      )
      await queue.change(
        {
          action: 'edit',
          step: { ...step, content, ...(additionalContext && { additionalContext }) },
        },
        queue.snapshot.revision
      )
      setQueuedEdit(value => (value === pending ? null : value))
    } catch (cause) {
      setQueuedEdit(value =>
        value === pending
          ? {
              ...edit,
              error:
                cause instanceof Error
                  ? cause.message
                  : t('workbench.message_sequence_submit_failed'),
            }
          : value
      )
    }
  }

  const displayedGoal = visibleRuntimeGoal(goal)
  const hasEventSubscriptions = useMemo(
    () => connectionEventSubscriptions(eventSubscriptions).length > 0,
    [eventSubscriptions]
  )
  const inputPlaceholder = goalDraftActive
    ? t('workbench.goal_input_placeholder', 'WeWork 应该往哪个方向努力?')
    : (placeholder ?? t('workbench.input_placeholder', '随心输入'))
  const controls: ProjectChatControls = projectChat ?? {
    models: [],
    skills: [],
    selectedModel: null,
    selectedModelOptions: {},
    isModelSelectionReady: true,
    trialTemplates: [],
    trialPluginName: '',
    selectedSkills: [],
    attachments: [],
    uploadingFiles: new Map(),
    errors: new Map(),
    contextUsage: undefined,
    isOptionsLocked: false,
    modelSelectorOpenSignal: undefined,
    setSelectedModel: () => {},
    setSelectedModelOption: () => {},
    onBlockedModelSelect: () => {},
    toggleSkill: () => {},
    handleFileSelect: async () => {},
    removeAttachment: async () => {},
    listLocalSkills: async () => [],
    listLocalApps: async () => [],
  }
  const planModeActive = controls.selectedModelOptions.collaborationMode === 'plan'
  const [swarmDraft, setSwarmDraft] = useState<{ scope: string | undefined; active: boolean }>({
    scope: controls.scopeKey,
    active: false,
  })
  const clearSequenceDraft = useStableEvent(
    (scope: string, expected: string, ids: number[], revision: number) => {
      if (
        messageSequenceTarget?.scope !== scope ||
        messageSequenceTarget.draftOwner.read(scope).revision !== revision ||
        (composerRef.current?.getValue() ?? value) !== expected
      )
        return
      for (const id of ids) controls.releaseAttachmentForScope?.(scope, id)
      composerRef.current?.setValue('', 0)
      onChange('')
    }
  )
  const runtimeWork = projectWork?.runtimeWork
  const projectId = projectWork?.currentProject?.id
  const projectQuickPhrases = useMemo(() => {
    if (projectPhrases) return projectPhrases
    const project = runtimeWork?.projects.find(
      item => runtimeProjectUiId(item.project) === projectId
    )?.project
    return isDeviceRuntimeProject(project) ? project?.aiSettings?.quickPhrases : undefined
  }, [projectPhrases, runtimeWork, projectId])
  const taskId = projectWork?.currentRuntimeTask?.taskId
  const deviceId = projectWork?.currentRuntimeTask?.deviceId
  const currentRuntimeTaskSummary = useMemo(
    () => (deviceId && taskId ? findRuntimeTask(runtimeWork, { deviceId, taskId }) : undefined),
    [runtimeWork, deviceId, taskId]
  )
  const quotaWait = currentRuntimeTaskSummary?.runtimeHandle?.quotaWait
  const effectiveModel = controls.selectedModel ?? controls.activeModel ?? null
  const isAntigravityTool = effectiveModel
    ? isAntigravityModel(effectiveModel)
    : projectWork?.currentRuntimeTask?.runtime === 'acp' &&
      isAntigravityProviderId(
        projectWork.currentRuntimeTask.runtimeHandle?.providerInstanceId ??
          currentRuntimeTaskSummary?.runtimeHandle?.providerInstanceId
      )
  const applyTrialTemplate = (template: PluginPathComponent) => {
    if (activeQueuedEdit?.saving) return
    const editor = composerRef.current
    if (!editor) return
    const next = buildTrialTemplatePrompt(editor.getValue(), template, controls.trialPluginName)
    editor.setValue(next)
    changeComposerValue(next)
    editor.focus()
  }
  const mentionWork = conversationMentionSource
    ? conversationMentionSource.runtimeWork
    : projectWork?.runtimeWork
  const mentionCurrentTask = conversationMentionSource
    ? conversationMentionSource.currentTask
    : projectWork?.currentRuntimeTask
  const getConversationMentionCandidates = useCallback(
    () =>
      buildConversationMentionCandidates(mentionWork, mentionCurrentTask).map(candidate =>
        conversationMentionCandidate(candidate, t)
      ),
    [mentionWork, mentionCurrentTask, t]
  )

  const sequenceEditorContext = useMemo(
    () => ({
      nativeEmptyCaret,
      onOpenSkillFile,
      workspaceTarget,
      workspaceFileApi,
      cloudMentionSource,
      externalMentionCandidates,
      mentionScope,
      getConversationMentionCandidates,
      cloudProjectCandidates,
      cloudSpaceEnabled,
      onSelectExternalMention,
      onSelectCloudProject,
      onListLocalSkills: controls.listLocalSkills,
      onListLocalApps: controls.listLocalApps,
    }),
    [
      nativeEmptyCaret,
      onOpenSkillFile,
      workspaceTarget,
      workspaceFileApi,
      cloudMentionSource,
      externalMentionCandidates,
      mentionScope,
      getConversationMentionCandidates,
      cloudProjectCandidates,
      cloudSpaceEnabled,
      onSelectExternalMention,
      onSelectCloudProject,
      controls.listLocalSkills,
      controls.listLocalApps,
    ]
  )
  const targetRuntime = controls.pendingHandoffRuntime ?? workbenchPicker?.harness?.harnessId
  const boundRuntime = controls.hasConversationContext
    ? (currentRuntimeTaskSummary?.runtime ?? projectWork?.currentRuntimeTask?.runtime)
    : undefined
  const useRuntimeLimits = Boolean(
    targetRuntime ||
    (controls.permissionControls === undefined &&
      (!controls.hasConversationContext || boundRuntime))
  )
  const limits = useMemo(
    () =>
      useRuntimeLimits
        ? composerPermissionLimits(effectiveModel, { target: targetRuntime, bound: boundRuntime })
        : { supportedModes: restrictedRuntimePermissionModes(effectiveModel) },
    [effectiveModel, targetRuntime, boundRuntime, useRuntimeLimits]
  )
  const permissionMode =
    controls.permissionControls?.value ?? runtimePermissionMode(controls.selectedModelOptions)
  const unsupportedPermission = limits.supportedModes?.includes(permissionMode) === false
  const messageSequence = useComposerMessageSequence({
    target: variant === 'desktop' ? messageSequenceTarget : undefined,
    disabled: disabled || unsupportedPermission,
    readDraft: () => composerRef.current?.getValue() ?? value,
    clearDraft: clearSequenceDraft,
    mode: goalDraftActive ? 'goal' : planModeActive ? 'plan' : 'normal',
    attachments: controls.attachments,
    editorContext: sequenceEditorContext,
    onReturn: () =>
      window.requestAnimationFrame(() => {
        const active = document.activeElement
        if (active && active !== document.body && active !== document.documentElement) return
        composerRef.current?.focus()
      }),
    projectPhrases: projectQuickPhrases,
  })

  const availableMenu = sequenceMenu ?? messageSequence?.menu
  const editingQueuedStep = Boolean(activeQueuedEdit)
  const sequenceDraftOpen = Boolean(messageSequence?.draftOpen)
  const canUseSwarmMode = isAntigravityTool && !sequenceDraftOpen
  if (swarmDraft.active && (!canUseSwarmMode || swarmDraft.scope !== controls.scopeKey)) {
    setSwarmDraft({ scope: controls.scopeKey, active: false })
  }
  const swarmModeActive =
    canUseSwarmMode &&
    !goalDraftActive &&
    !planModeActive &&
    swarmDraft.scope === controls.scopeKey &&
    swarmDraft.active
  const draftEditorHidden = hideDraftEditor || Boolean(sequenceDraftOpen && !editingQueuedStep)
  const draftEditorReady =
    !sequenceQueueOnly && !editingQueuedStep && !draftEditorHidden && !disabled
  useImperativeHandle(draftEditorReadyRef, () => draftEditorReady, [draftEditorReady])
  const desktopSequenceMenu = useMemo(
    () =>
      editingQueuedStep && availableMenu ? { ...availableMenu, onOpen: undefined } : availableMenu,
    [availableMenu, editingQueuedStep]
  )

  const handleSetPlanMode = useStableEvent(() => {
    swarmDraftRevisionRef.current += 1
    if (goalDraftActive) {
      onCancelGoalDraft?.()
    }
    setSwarmDraft(current =>
      current.active ? { scope: controls.scopeKey, active: false } : current
    )
    controls.setSelectedModelOption('collaborationMode', 'plan')
  })
  const handleClearPlanMode = useStableEvent(() => {
    controls.setSelectedModelOption('collaborationMode', 'default')
  })
  const handleSetSwarmMode = useStableEvent(() => {
    swarmDraftRevisionRef.current += 1
    if (goalDraftActive) {
      onCancelGoalDraft?.()
    }
    if (planModeActive) {
      controls.setSelectedModelOption('collaborationMode', 'default')
    }
    setSwarmDraft({ scope: controls.scopeKey, active: true })
  })
  const handleClearSwarmMode = useStableEvent(() => {
    swarmDraftRevisionRef.current += 1
    setSwarmDraft(current =>
      current.active ? { scope: controls.scopeKey, active: false } : current
    )
  })
  const handleSetGoalEvent = useStableEvent(() => {
    swarmDraftRevisionRef.current += 1
    setSwarmDraft(current =>
      current.active ? { scope: controls.scopeKey, active: false } : current
    )
    onSetGoal?.()
  })
  const handleSetGoal = onSetGoal ? handleSetGoalEvent : undefined
  const handleCompactContext = useCallback(() => {
    void onSubmit('/compact')
  }, [onSubmit])

  const applyModelSelection = (model: UnifiedModel | null, options?: ModelOptions) => {
    if (options && model && controls.setSelectedModelAndOptions) {
      controls.setSelectedModelAndOptions(model, options)
      if (
        goalDraftActive &&
        options.reasoning === 'persistent' &&
        controls.selectedModelOptions.reasoning !== 'persistent'
      ) {
        onCancelGoalDraft?.()
      }
      return
    }
    controls.setSelectedModel(model)
  }

  const selectableModels = controls.fixedModelName ? [] : controls.models
  const fixedModel = controls.fixedModelName ? (
    <Tooltip
      label={t('workbench.fixed_task_model', { model: controls.fixedModelName }) ?? ''}
      onlyWhenTruncated="not-full"
    >
      <span
        className="min-w-0 truncate text-chat text-text-secondary"
        data-testid="fixed-task-model"
      >
        <span className="sr-only">
          {t('workbench.fixed_task_model', { model: controls.fixedModelName })}
        </span>
        <span aria-hidden="true">{controls.fixedModelName}</span>
      </span>
    </Tooltip>
  ) : undefined
  const requestModelSelection = (model: UnifiedModel | null, options?: ModelOptions) => {
    if (controls.fixedModelName) return false
    const selectionChangesModel = !isSameModel(controls.selectedModel, model)
    const continueInNewConversation = controls.pendingHandoffDraft
      ? false
      : (controls.modelSwitchMode === 'session' && Boolean(controls.requiresNewSession && model)) ||
        requiresNewConversationForModelSwitch(
          controls.activeModel,
          model,
          controls.activeModelSelection,
          controls.activeModelProvider,
          controls.supportsModelProviderSwitch,
          projectWork?.currentRuntimeTask?.runtime
        )
    if (
      (controls.modelSwitchMode === 'session' && continueInNewConversation) ||
      (selectionChangesModel &&
        ((controls.activeModel && !isSameModel(controls.activeModel, model)) ||
          continueInNewConversation))
    ) {
      setPendingModelSelection({
        model,
        options,
        continueInNewConversation,
        onSessionStartConfirmed:
          controls.modelSwitchMode === 'session' ? controls.onSessionStartConfirmed : undefined,
      })
      return false
    }
    applyModelSelection(model, options)
    return true
  }
  const selectModel = useStableEvent(requestModelSelection, controls.scopeKey)

  const selectPersistentModel = useStableEvent((model: UnifiedModel) => {
    const current = isSameModelSelection(model, controls.selectedModel)
    const preservedOptions: ModelOptions = {}
    const currentPermissionMode =
      controls.permissionControls?.value ??
      controls.selectedModelOptions[RUNTIME_PERMISSION_MODE_OPTION]
    if (currentPermissionMode) {
      preservedOptions[RUNTIME_PERMISSION_MODE_OPTION] = currentPermissionMode
    }
    const currentCommandApproval =
      controls.permissionControls?.commandApproval ??
      controls.selectedModelOptions[RUNTIME_COMMAND_APPROVAL_OPTION]
    if (currentCommandApproval) {
      preservedOptions[RUNTIME_COMMAND_APPROVAL_OPTION] = currentCommandApproval
    }
    if (controls.selectedModelOptions.collaborationMode) {
      preservedOptions.collaborationMode = controls.selectedModelOptions.collaborationMode
    }
    const options: ModelOptions = current
      ? { ...controls.selectedModelOptions, ...preservedOptions }
      : {
          ...getDefaultModelOptions(model),
          ...preservedOptions,
          [MODEL_SELECTION_OPTION]: 'model',
        }
    if (options.reasoning === 'persistent') {
      if (goalDraftActive) onCancelGoalDraft?.()
      return
    }
    requestModelSelection(
      model,
      withPersistentMode(options, options.reasoning ?? getDefaultModelOptions(model).reasoning)
    )
  })

  const confirmModelSelection = () => {
    if (!pendingModelSelection) return
    const { model, options, continueInNewConversation, onSessionStartConfirmed } =
      pendingModelSelection
    setPendingModelSelection(null)
    if (continueInNewConversation && controls.modelSwitchMode !== 'session' && model) {
      if (controls.continueInNewConversation) {
        controls.continueInNewConversation(model, options, { draft: value })
      } else {
        controls.onBlockedModelSelect?.(
          model,
          t(
            'workbench.model_switch_new_conversation_unavailable',
            'Start a new conversation before switching to a different model provider.'
          )
        )
      }
      return
    }
    if (continueInNewConversation && model) onSessionStartConfirmed?.(model)
    applyModelSelection(model, options)
  }
  const cancelModelSelection = () => {
    setPendingModelSelection(null)
    controls.onModelSelectorOpenChange?.(false, 'dismiss')
  }

  const availability = useContext(ComposerAvailabilityContext)
  const specializedEditor =
    sequenceQueueOnly ||
    editingQueuedStep ||
    draftEditorHidden ||
    controls.trialPluginName ||
    controls.trialTemplates?.length
  const editor = specializedEditor
    ? 'specialized'
    : unsupportedPermission
      ? 'permission'
      : planModeActive || swarmModeActive
        ? 'configured'
        : 'ordinary'
  useImperativeHandle(availability?.editor.report, () => editor, [editor])
  const {
    permissionControls: controlPermissionControls,
    selectedModelOptions: controlSelectedModelOptions,
    setSelectedModelOption: controlSetSelectedModelOption,
  } = controls
  const effectivePermissionControls = useMemo<ComposerPermissionControls | null | undefined>(() => {
    if (!useRuntimeLimits || !limits.supportedModes || controlPermissionControls === null) {
      return controlPermissionControls
    }
    const base: ComposerPermissionControls = controlPermissionControls ?? {
      value: runtimePermissionMode(controlSelectedModelOptions),
      commandApproval: runtimeCommandApprovalMode(controlSelectedModelOptions),
      onCommandApprovalChange: mode =>
        controlSetSelectedModelOption(RUNTIME_COMMAND_APPROVAL_OPTION, mode),
      onChange: (mode, approval) => {
        if (approval) controlSetSelectedModelOption(RUNTIME_COMMAND_APPROVAL_OPTION, approval)
        controlSetSelectedModelOption(RUNTIME_PERMISSION_MODE_OPTION, mode)
      },
    }
    return {
      ...base,
      ...limits,
    }
  }, [
    limits,
    useRuntimeLimits,
    controlPermissionControls,
    controlSelectedModelOptions,
    controlSetSelectedModelOption,
  ])

  const restoreSwarmOnRejection = (
    result: boolean | void | Promise<boolean | void>,
    submitScope: string | undefined,
    submitRevision: number
  ) => {
    const restoreSwarmDraft = () => {
      if (swarmDraftRevisionRef.current !== submitRevision) return
      setSwarmDraft(current =>
        current.scope === submitScope ? { scope: submitScope, active: true } : current
      )
    }
    void Promise.resolve(result).then(accepted => {
      if (accepted === false) restoreSwarmDraft()
    }, restoreSwarmDraft)
  }

  const submitToHost = (
    valueOverride: string | undefined,
    options: ChatSubmitOptions | undefined,
    useSwarmPrefix: boolean
  ) => {
    const submitScope = controls.scopeKey
    const submitRevision = ++swarmDraftRevisionRef.current
    const preparedValue = useSwarmPrefix
      ? applySwarmCommandPrefix(valueOverride ?? value)
      : valueOverride
    if (useSwarmPrefix) {
      setSwarmDraft({ scope: submitScope, active: false })
    }
    const result =
      options === undefined ? onSubmit(preparedValue) : onSubmit(preparedValue, options)
    if (useSwarmPrefix) {
      restoreSwarmOnRejection(result, submitScope, submitRevision)
    }
    return result
  }

  const handleSubmit = (valueOverride?: string, options?: ChatSubmitOptions) => {
    if (activeQueuedEdit) {
      void saveSequenceStep((valueOverride ?? activeQueuedEdit.value).trim())
      return
    }
    if (sequenceQueueOnly || unsupportedPermission || messageSequence?.draftOpen) return
    const submittedValue = (valueOverride ?? value).trim()
    if (isPersistentTurnActive) {
      // Cover all submission paths, including an expanded editor and alternate shortcuts.
      void submitToHost(valueOverride, { guideWhenBusy: true }, swarmModeActive)
      return
    }
    if (queuePaused && queuedMessages.length > 0 && submittedValue) {
      setPendingQueuedSend({ valueOverride, options, swarmMode: swarmModeActive })
      return
    }
    void submitToHost(valueOverride, options, swarmModeActive)
  }

  const sendWithQueue = (clearQueue: boolean) => {
    if (!pendingQueuedSend || unsupportedPermission) return
    const { valueOverride, options, swarmMode } = pendingQueuedSend
    const useSwarmPrefix = Boolean(swarmMode && isAntigravityTool)
    setPendingQueuedSend(null)
    if (clearQueue) {
      onClearQueue?.()
      void submitToHost(valueOverride, options, useSwarmPrefix)
      return
    }
    if (onResumeQueueWithInput) {
      const submitScope = controls.scopeKey
      const submitRevision = ++swarmDraftRevisionRef.current
      const preparedValue = useSwarmPrefix
        ? applySwarmCommandPrefix(valueOverride ?? value)
        : valueOverride
      if (useSwarmPrefix) {
        setSwarmDraft({ scope: submitScope, active: false })
      }
      runExternalSetValue('', 0)
      onChange('')
      const result = onResumeQueueWithInput(preparedValue, options)
      if (useSwarmPrefix) {
        restoreSwarmOnRejection(result, submitScope, submitRevision)
      }
      return
    }
    void Promise.resolve(submitToHost(valueOverride, options, useSwarmPrefix)).finally(() =>
      onResumeQueue?.()
    )
  }

  const composerProps = {
    hasConversationContext: controls.hasConversationContext,
    runtimeTokenMetricsAddress,
    presentation,
    value: activeQueuedEdit?.value ?? value,
    onChange: changeComposerValue,
    onBlur: activeQueuedEdit ? undefined : onBlur,
    onCompositionStart: activeQueuedEdit ? undefined : onCompositionStart,
    onCompositionEnd: activeQueuedEdit ? undefined : onCompositionEnd,
    onSubmit: handleSubmit,
    disabled: disabled || Boolean(activeQueuedEdit?.saving),
    submitDisabled: activeQueuedEdit
      ? Boolean(activeQueuedEdit.saving || !activeQueuedEdit.value.trim())
      : unsupportedPermission ||
        messageSequence?.draftOpen ||
        (submitDisabled && !messageSequence?.pending),
    requireText: activeQueuedEdit ? true : requireText,
    allowEmptySubmit: activeQueuedEdit ? false : allowEmptySubmit,
    disabledReason,
    placeholder: disabledReason ? '' : inputPlaceholder,
    inputTestId,
    submitButtonTestId,
    submitLabel: activeQueuedEdit ? t('common.save', '保存') : submitLabel,
    showSubmitButton: activeQueuedEdit
      ? true
      : messageSequence?.draftOpen
        ? false
        : showSubmitButton,
    showAttachmentActions: activeQueuedEdit ? false : showAttachmentActions,
    ...sequenceEditorContext,
    sendKey,
    followUpBehavior,
    onSelectPersistentModel:
      persistentModeEnabled &&
      controls.setSelectedModelAndOptions &&
      !controls.isOptionsLocked &&
      !activeQueuedEdit &&
      !messageSequence?.draftOpen &&
      !disabled
        ? selectPersistentModel
        : undefined,
    isStreaming,
  }
  const dismissError = unsupportedPermission
    ? undefined
    : (controls.permissionError?.dismiss ?? onDismissError)
  // The action belongs to the supplied error, not to a permission error shown in its place.
  const bannerAction = unsupportedPermission || controls.permissionError ? undefined : errorAction
  const errorBanner = (
    <ComposerErrorBanner
      error={
        unsupportedPermission
          ? t('workbench.permission_mode_choose_supported')
          : (controls.permissionError?.message ?? error)
      }
      action={
        (bannerAction || dismissError) && (
          <>
            {bannerAction}
            {dismissError && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-11 w-11 shrink-0 text-current md:h-7 md:w-7"
                aria-label={t('workbench.dismiss_composer_error')}
                data-testid="dismiss-chat-input-error"
                onClick={dismissError}
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </Button>
            )}
          </>
        )
      }
    />
  )
  const quotaWaitStatus = <QuotaWaitStatus onCancel={onPause} wait={quotaWait} />
  const queue = {
    queuedMessages,
    guidanceMessages,
    inlineGuidance: isPersistentTurnActive,
    inlineGuidanceIds: inlineGuidanceMessageIds,
    onCancelQueuedMessage,
    onForceStartQueuedMessage,
    onRetryQueuedMessage,
    onSendQueuedAsGuidance,
    canExpediteQueuedMessage,
    onInterruptAndSendQueuedMessage,
    onEditQueuedMessage: onEditQueuedMessage ? handleEditQueuedMessage : undefined,
    onReorderQueuedMessages,
    queuePaused,
    onResumeQueue,
    onCancelGuidanceMessage,
  }
  const queuePanel =
    variant === 'desktop' ? (
      <ComposerMessageSequenceQueue
        key={controls.scopeKey}
        conversation={sequenceQueueOnly ? emptyConversationQueue : queue}
        sequence={messageSequenceTarget?.queue}
        positions={sequencePositions}
        admission={sequenceQueueOnly ? undefined : messageSequence?.pending}
        onEditStep={editSequenceStep}
      />
    ) : (
      <ConversationQueuePanel {...queue} />
    )
  const sequenceEditContext = activeQueuedEdit && (
    <div className="px-2">
      <div className="flex items-center justify-between gap-2 text-sm text-text-secondary">
        <span>{t('workbench.message_sequence_edit_pending')}</span>
        <Button
          data-testid="cancel-sequence-composer-edit"
          type="button"
          variant="ghost"
          size="sm"
          disabled={activeQueuedEdit.saving}
          onClick={() => setQueuedEdit(null)}
        >
          {t('workbench.cancel', 'Cancel')}
        </Button>
      </div>
      <ComposerErrorBanner error={activeQueuedEdit.error} />
    </div>
  )
  if (sequenceQueueOnly) {
    return (
      <>
        {queuePanel}
        {activeQueuedEdit && (
          <div ref={sequenceEditContainer}>
            <ProjectChatComposer
              {...composerProps}
              ref={composerRef}
              inputTestId="pending-sequence-message-input"
              submitButtonTestId="save-pending-sequence-message"
              inputLeadingContext={sequenceEditContext}
              showPluginPicker={false}
              showExecutionTools={false}
              showModelSelector={false}
              showWorkspaceMenu={false}
              isStreaming={false}
              models={[]}
              selectedModel={null}
              selectedModelOptions={{}}
              attachments={[]}
              uploadingFiles={controls.uploadingFiles}
              attachmentErrors={controls.errors}
              isModelSelectionReady
              onSelectModel={() => {}}
              onSelectModelOption={() => {}}
              onFileSelect={() => {}}
              onRemoveAttachment={() => {}}
            />
          </div>
        )}
      </>
    )
  }
  const queueResumeDialog = pendingQueuedSend ? (
    <QueueResumeDialog
      t={tChat}
      onCancel={() => setPendingQueuedSend(null)}
      onPreserve={() => sendWithQueue(false)}
      onClear={() => sendWithQueue(true)}
    />
  ) : null
  const modelSwitchWarningDialog = pendingModelSelection ? (
    <ModelSwitchWarningDialog
      t={t}
      targetModelLabel={
        pendingModelSelection.model?.displayName ||
        pendingModelSelection.model?.name ||
        t('workbench.model_auto_select', 'Auto select')
      }
      continueInNewConversation={
        pendingModelSelection.continueInNewConversation && controls.modelSwitchMode !== 'session'
      }
      startNewSession={
        pendingModelSelection.continueInNewConversation && controls.modelSwitchMode === 'session'
      }
      onCancel={cancelModelSelection}
      onConfirm={confirmModelSelection}
    />
  ) : null

  if (variant === 'desktop') {
    const hasExecutionContext = hasEventSubscriptions || Boolean(displayedGoal && !goalDraftActive)
    return (
      <PluginTrialSelectionContext.Provider value={controls.showTrialGuide}>
        <div className="w-full min-w-0">
          <TaskPlanProgress plan={taskPlan} />
          {queuePanel}
          {quotaWaitStatus}
          {errorBanner}
          <PluginTrialTemplateStrip
            translate={(key, fallback, options) => t(key, fallback ?? key, options)}
            renderPluginIcon={(app, props) => <ComposerPluginIcon app={app} {...props} />}
            key={controls.trialPluginName || 'plugin-trial'}
            templates={controls.trialTemplates ?? []}
            pluginName={controls.trialPluginName}
            pluginApp={controls.trialPluginApp}
            draft={value}
            hasConversationContext={controls.hasConversationContext}
            onApplyTemplate={applyTrialTemplate}
            onRefinePrompt={
              controls.onRefineTrialPrompt
                ? draft =>
                    controls.onRefineTrialPrompt?.({
                      pluginName: controls.trialPluginName ?? '',
                      draft,
                      templates: controls.trialTemplates ?? [],
                    }) ?? Promise.reject(new Error('AI refinement unavailable'))
                : undefined
            }
            onApplyRefinedPrompt={applyRefinedPrompt}
            onDismiss={controls.onDismissTrialGuide ?? controls.dismissTrialGuide}
          />
          <ProjectChatComposer
            composerScopeKey={controls.scopeKey}
            ref={composerRef}
            {...composerProps}
            showPluginPicker={showPluginPicker}
            pluginPickerIconOnly={pluginPickerIconOnly}
            models={selectableModels}
            selectedModel={controls.selectedModel}
            activeModel={controls.activeModel}
            selectedModelOptions={controls.selectedModelOptions}
            permissionControls={effectivePermissionControls}
            modelSelectorOpenSignal={controls.modelSelectorOpenSignal}
            onModelSelectorOpenChange={controls.onModelSelectorOpenChange}
            isModelSelectionReady={
              Boolean(activeQueuedEdit) || (controls.isModelSelectionReady ?? true)
            }
            hideDraftEditor={draftEditorHidden}
            attachments={activeQueuedEdit || messageSequence?.draftOpen ? [] : controls.attachments}
            codeComments={activeQueuedEdit ? undefined : codeComments}
            uploadingFiles={controls.uploadingFiles}
            attachmentErrors={controls.errors}
            onDismissAttachmentError={controls.dismissAttachmentError}
            contextUsage={controls.contextUsage}
            runtimeTokenMetricsAddress={runtimeTokenMetricsAddress}
            onSelectModel={selectModel}
            onSelectModelAndOptions={selectModel}
            onSelectModelOption={controls.setSelectedModelOption}
            onBlockedModelSelect={controls.onBlockedModelSelect}
            onFileSelect={files => {
              if (!activeQueuedEdit) controls.handleFileSelect(files)
            }}
            planModeActive={planModeActive}
            onSetPlanMode={handleSetPlanMode}
            onClearPlanMode={handleClearPlanMode}
            swarmModeActive={swarmModeActive}
            onSetSwarmMode={canUseSwarmMode ? handleSetSwarmMode : undefined}
            onClearSwarmMode={handleClearSwarmMode}
            onSetGoal={handleSetGoal}
            onConfigureSupervisor={onConfigureSupervisor}
            supervisorEnabled={supervisorEnabled}
            supervisorPending={supervisorPending}
            onCompactContext={onCompactContext ?? handleCompactContext}
            goalDraftActive={goalDraftActive}
            onCancelGoalDraft={onCancelGoalDraft}
            onRemoveAttachment={attachmentId => {
              void controls.removeAttachment(attachmentId)
            }}
            onClearCodeComments={onClearCodeComments}
            projectWork={
              projectWork ?? {
                projects: [],
                devices: [],
                runtimeWork: null,
                currentProject: null,
                currentProjectId: undefined,
                currentStandaloneDeviceId: null,
                selectedDeviceWorkspaceId: null,
                pendingProjectWorkspaceProjectId: null,
                executionMode: 'current_workspace',
                executionModeLocked: false,
                onSelectProject: () => {},
                onSelectStandaloneDevice: () => {},
                onSelectProjectWorkspace: () => {},
                onBindProjectWorkspace: () => {},
                onExecutionModeChange: () => {},
                onCreateProjectMode: undefined,
              }
            }
            projectPhrases={projectQuickPhrases}
            sequenceMenu={desktopSequenceMenu}
            showProjectWorkBar={showProjectWorkBar}
            showExecutionTools={showExecutionTools}
            showModelSelector={showModelSelector}
            projectWorkBarMiddleContext={projectWorkBarMiddleContext}
            projectWorkBar={projectWorkBar}
            projectWorkBarTrailingContext={projectWorkBarTrailingContext}
            projectWorkBarEndContext={projectWorkBarEndContext}
            workbenchPicker={workbenchPicker}
            modelSelectorOverride={fixedModel ?? modelSelectorOverride}
            modelSelectorEmptyState={controls.modelSelectorEmptyState}
            modelSelectorCatalogNotice={controls.modelSelectorCatalogNotice}
            isStreaming={isStreaming}
            showPauseButton={showPauseButton}
            onPause={onPause}
            showWorkspaceMenu={showWorkspaceMenu}
            collapseWhenIdle={collapseWhenIdle}
            alwaysShowComposerToolbar={alwaysShowComposerToolbar || isMobile}
            allowContextHeaderCollapse={allowContextHeaderCollapse && !hasExecutionContext}
            contextHeader={
              (contextHeader || onCancelEventSubscription || hasExecutionContext) && (
                <div
                  data-testid="composer-context-rail"
                  className={[
                    'mb-1 grid min-w-0 items-center text-sm text-text-secondary empty:hidden [&>*]:min-w-0 [&>*]:max-w-full',
                    contextHeader && displayedGoal && !goalDraftActive
                      ? 'grid-cols-[minmax(0,1fr)_minmax(13rem,32%)]'
                      : 'grid-cols-1',
                  ].join(' ')}
                >
                  <ConversationEventContext
                    integrated
                    goal={goal}
                    goalDraftActive={goalDraftActive}
                    continuing={goalContinuing}
                    executionStatus={goalExecutionStatus}
                    subscriptions={eventSubscriptions}
                    eventSubscriptionScope={eventSubscriptionScope}
                    showLocalGitSettings={showLocalGitSettings}
                    onRefreshEventSubscription={onRefreshEventSubscription}
                    onCancelEventSubscription={onCancelEventSubscription}
                    eventCancellationUnavailable={eventCancellationUnavailable}
                    eventCancellationUnsupported={eventCancellationUnsupported}
                    interactionStatus={interactionStatus}
                    onEditGoal={onEditGoal}
                    onPauseGoal={onPauseGoal}
                    onResumeGoal={onResumeGoal}
                    onClearGoal={onClearGoal}
                  >
                    {contextHeader}
                  </ConversationEventContext>
                </div>
              )
            }
            inputLeadingContext={
              activeQueuedEdit ? (
                <div className="w-full min-w-0 space-y-1">
                  {inputLeadingContext}
                  {sequenceEditContext}
                </div>
              ) : messageSequence?.panel || messageSequence?.cancelFailedAdmission ? (
                <div className="w-full min-w-0 space-y-1">
                  {inputLeadingContext}
                  {messageSequence.panel}
                  {messageSequence.cancelFailedAdmission}
                </div>
              ) : (
                inputLeadingContext
              )
            }
            onDismissInputLeadingContext={onDismissInputLeadingContext}
            toolbarLeadingContext={toolbarLeadingContext}
          />
          {queueResumeDialog}
          {modelSwitchWarningDialog}
        </div>
      </PluginTrialSelectionContext.Provider>
    )
  }

  return (
    <PluginTrialSelectionContext.Provider value={controls.showTrialGuide}>
      <div className="w-full">
        <TaskPlanProgress plan={taskPlan} />
        {queuePanel}
        {quotaWaitStatus}
        {errorBanner}
        <PluginTrialTemplateStrip
          translate={(key, fallback, options) => t(key, fallback ?? key, options)}
          renderPluginIcon={(app, props) => <ComposerPluginIcon app={app} {...props} />}
          key={controls.trialPluginName || 'plugin-trial'}
          templates={controls.trialTemplates ?? []}
          pluginName={controls.trialPluginName}
          pluginApp={controls.trialPluginApp}
          draft={value}
          hasConversationContext={controls.hasConversationContext}
          onApplyTemplate={applyTrialTemplate}
          onRefinePrompt={
            controls.onRefineTrialPrompt
              ? draft =>
                  controls.onRefineTrialPrompt?.({
                    pluginName: controls.trialPluginName ?? '',
                    draft,
                    templates: controls.trialTemplates ?? [],
                  }) ?? Promise.reject(new Error('AI refinement unavailable'))
              : undefined
          }
          onApplyRefinedPrompt={applyRefinedPrompt}
          onDismiss={controls.onDismissTrialGuide ?? controls.dismissTrialGuide}
        />
        <ConversationEventContext
          goal={goal}
          goalDraftActive={goalDraftActive}
          continuing={goalContinuing}
          executionStatus={goalExecutionStatus}
          subscriptions={eventSubscriptions}
          eventSubscriptionScope={eventSubscriptionScope}
          showLocalGitSettings={showLocalGitSettings}
          onRefreshEventSubscription={onRefreshEventSubscription}
          onCancelEventSubscription={onCancelEventSubscription}
          eventCancellationUnavailable={eventCancellationUnavailable}
          eventCancellationUnsupported={eventCancellationUnsupported}
          interactionStatus={interactionStatus}
          onEditGoal={onEditGoal}
          onPauseGoal={onPauseGoal}
          onResumeGoal={onResumeGoal}
          onClearGoal={onClearGoal}
        />
        <CompactChatComposer
          ref={composerRef}
          {...composerProps}
          attachments={controls.attachments}
          codeComments={codeComments}
          uploadingFiles={controls.uploadingFiles}
          attachmentErrors={controls.errors}
          runtimeTokenMetricsAddress={runtimeTokenMetricsAddress}
          onDismissAttachmentError={controls.dismissAttachmentError}
          onFileSelect={files => controls.handleFileSelect(files)}
          planModeActive={planModeActive}
          onSetPlanMode={handleSetPlanMode}
          onClearPlanMode={handleClearPlanMode}
          swarmModeActive={swarmModeActive}
          onSetSwarmMode={canUseSwarmMode ? handleSetSwarmMode : undefined}
          onClearSwarmMode={handleClearSwarmMode}
          onSetGoal={handleSetGoal}
          goalDraftActive={goalDraftActive}
          onCancelGoalDraft={onCancelGoalDraft}
          onRemoveAttachment={attachmentId => {
            void controls.removeAttachment(attachmentId)
          }}
          onClearCodeComments={onClearCodeComments}
          onListLocalSkills={controls.listLocalSkills}
          onListLocalApps={controls.listLocalApps}
          models={selectableModels}
          selectedModel={controls.selectedModel}
          activeModel={controls.activeModel}
          selectedModelOptions={controls.selectedModelOptions}
          permissionControls={effectivePermissionControls}
          onSelectModel={selectModel}
          onSelectModelAndOptions={controls.setSelectedModelAndOptions ? selectModel : undefined}
          onSelectModelOption={controls.setSelectedModelOption}
          onBlockedModelSelect={controls.onBlockedModelSelect}
          isModelSelectionReady={controls.isModelSelectionReady ?? true}
          modelSelectorOverride={fixedModel ?? modelSelectorOverride}
          isStreaming={isStreaming}
          showPauseButton={showPauseButton}
          onPause={onPause}
          projectPhrases={projectQuickPhrases}
          sequenceMenu={sequenceMenu}
        />
        {queueResumeDialog}
        {modelSwitchWarningDialog}
      </div>
    </PluginTrialSelectionContext.Provider>
  )
})

function conversationMentionCandidate(
  candidate: ConversationMentionCandidate,
  t: ReturnType<typeof useTranslation>['t']
) {
  const workspaceLabel =
    candidate.projectName || candidate.address.workspacePath || candidate.address.deviceId
  return {
    kind: 'conversation' as const,
    key: candidate.key,
    title: candidate.title,
    description: workspaceLabel,
    metaLabel: t('workbench.mention_conversation', 'Conversation'),
    testId: candidate.testId,
    enabled: true,
    reference: candidate.reference,
    searchAliases: [
      candidate.title,
      candidate.projectName ?? '',
      candidate.address.workspacePath ?? '',
    ],
    conversation: candidate,
  }
}

function QueueResumeDialog({
  t,
  onCancel,
  onPreserve,
  onClear,
}: {
  t: (key: string) => string
  onCancel: () => void
  onPreserve: () => void
  onClear: () => void
}) {
  return createPortal(
    <div
      data-testid="paused-queue-send-dialog-overlay"
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 px-4"
    >
      <DialogSurface
        onClose={onCancel}
        render={
          <div
            aria-labelledby="paused-queue-send-dialog-title"
            data-testid="paused-queue-send-dialog"
            className="w-full max-w-[360px] rounded-lg border border-border bg-popover p-4 shadow-[0_18px_50px_rgba(0,0,0,0.28)]"
          />
        }
      >
        <h2
          id="paused-queue-send-dialog-title"
          className="text-base font-semibold text-text-primary"
        >
          {t('queue.send_with_paused_title')}
        </h2>
        <p className="mt-1.5 text-sm leading-5 text-text-secondary">
          {t('queue.send_with_paused_description')}
        </p>
        <div className="mt-4 flex justify-end gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="paused-queue-send-cancel-button"
            onClick={onCancel}
            className="h-8 rounded-md border-border bg-base px-3 text-xs text-text-secondary hover:bg-muted hover:text-text-primary"
          >
            {t('queue.send_with_paused_cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="paused-queue-send-clear-button"
            onClick={onClear}
            className="h-8 rounded-md border-destructive/30 bg-base px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive wework:border-red-200 wework:text-red-600 wework:hover:bg-red-50 wework:hover:text-red-700"
          >
            {t('queue.send_with_paused_clear')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="paused-queue-send-preserve-button"
            onClick={onPreserve}
            className="h-8 rounded-md border-text-primary bg-text-primary px-3 text-xs text-background hover:bg-text-primary/90 hover:text-background"
          >
            {t('queue.send_with_paused_preserve')}
          </Button>
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
}

function ModelSwitchWarningDialog({
  t,
  targetModelLabel,
  continueInNewConversation,
  startNewSession,
  onCancel,
  onConfirm,
}: {
  t: ReturnType<typeof useTranslation>['t']
  targetModelLabel: string
  continueInNewConversation: boolean
  startNewSession: boolean
  onCancel: () => void
  onConfirm: () => void
}) {
  return createPortal(
    <div
      data-testid="model-switch-warning-dialog-overlay"
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 px-4"
    >
      <DialogSurface
        onClose={onCancel}
        render={
          <div
            aria-labelledby="model-switch-warning-dialog-title"
            aria-describedby="model-switch-warning-dialog-description"
            data-testid="model-switch-warning-dialog"
            className="w-full max-w-[400px] rounded-2xl border border-border bg-popover p-5 shadow-[0_18px_50px_rgba(0,0,0,0.24)]"
          />
        }
      >
        <h2 id="model-switch-warning-dialog-title" className="heading-small text-text-primary">
          {continueInNewConversation
            ? t('workbench.model_switch_new_conversation_title', 'Continue in a new conversation?')
            : t('workbench.model_switch_warning_title', 'Switch model?')}
        </h2>
        <p
          id="model-switch-warning-dialog-description"
          className="mt-2 text-sm leading-5 text-text-secondary"
        >
          {continueInNewConversation || startNewSession
            ? t(
                'workbench.model_switch_new_conversation_description',
                'The current session cannot continue with {{model}}.',
                { model: targetModelLabel }
              )
            : t(
                'workbench.model_switch_warning_description',
                'Switching to {{model}} may change how the existing context is understood. Tool support, response style, and task continuity may also differ.',
                { model: targetModelLabel }
              )}
        </p>
        <p className="mt-2 text-sm leading-5 text-text-secondary">
          {startNewSession
            ? t(
                'workbench.model_switch_new_session_effect',
                'Your next message will start a new session here. Earlier messages and the current draft will remain available.'
              )
            : continueInNewConversation
              ? t(
                  'workbench.model_switch_new_conversation_effect',
                  'The new conversation will include the reference and text draft. Attachments stay in this conversation.'
                )
              : t(
                  'workbench.model_switch_warning_effect',
                  'The new model will be used for the next message. If a response is in progress, it will continue with the current model.'
                )}
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="model-switch-warning-cancel-button"
            onClick={onCancel}
            className="h-8 rounded-lg px-3 text-sm text-text-secondary hover:bg-muted hover:text-text-primary"
          >
            {t('workbench.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="model-switch-warning-confirm-button"
            onClick={onConfirm}
            className="h-8 rounded-lg bg-text-primary px-4 text-sm text-background hover:bg-text-primary/90"
          >
            {continueInNewConversation
              ? t('workbench.model_switch_new_conversation_confirm', 'Continue in new conversation')
              : t('workbench.model_switch_warning_confirm', 'Switch model')}
          </Button>
        </div>
      </DialogSurface>
    </div>,
    document.body
  )
}
