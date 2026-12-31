import { useActivePaneDiagnostics } from '@/components/layout/activePaneDiagnostics'
import type { ScrollableMessageAreaProps } from '@wegent/collaboration/conversation'
import type { ChatInputHandle } from '@/components/chat/ChatInput'
import { PersonalPipelineConfirmation } from '@/components/chat/PersonalPipelineConfirmation'
import { standInConversationTaskId, type StandInConversationScope } from '@/api/personalStandIn'
import { useWorkbenchTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import type { PersonalAssistantDefinition } from '@/api/personalAssistantAccount'
import type { StandInExecutorApi } from '@/api/standIn'
import {
  resolveConversationActiveModelState,
  sameConversationActiveModelState,
  type ConversationActiveModelState,
} from '@/components/layout/workspace-panels/conversationModelControls'
import { useActiveDeviceDiagnostics } from '@/components/layout/activePaneDiagnostics'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import { useCloudDeviceUpgradeReminder } from '@/features/cloud-devices/useWorkbenchCloudDeviceRestarts'
import {
  applyRuntimeConversationAction,
  removeRuntimeConversationTurn,
} from '@/features/workbench/runtimeConversationCache'
import {
  useRuntimeTaskLifecycleSelection,
  useRuntimeTaskLifecycleStore,
  type RuntimeTaskLifecycleSnapshot,
} from '@/features/workbench/runtimeTaskLifecycle'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { localRuntimeAttachments } from '@/lib/runtime-attachments'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import { findRuntimeProvider, getRuntimeProviderByShell } from '@/providers'
import { createStandInOpenedReceipt } from '@/telemetry/standInOpenedReceipt'
import { modelSelectionFromRuntimeHandle } from '@/features/workbench/runtimeContextUsage'
import type { ModelSelectionConfig, RuntimeTaskAddress, RuntimeTaskSummary } from '@/types/api'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { WorkspaceStandInSettings } from '@wegent/collaboration'
import {
  ComposerContextButton,
  extractComposerMarkdownSummary,
} from '@wegent/collaboration/composer'
import { parseComposerMentions } from '@wegent/collaboration/composer/composerMentions'
import { composerIconActionDensity } from '@wegent/collaboration/controls/recipes'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { LayoutTemplate } from 'lucide-react'
import {
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  activeStandInBranchRows,
  groupStandInDelegations,
  selectStandInDelegatedWork,
  standInDelegationsByMessage,
} from './standInDelegatedBranches'
import type { collectStandInOverview } from './standInWork'
import { StandInActivityResult } from './StandInHandoff'
import { StandInDelegatedWork } from './StandInDelegatedWork'
import { StandInDelegationPopover, type StandInDelegationTasks } from './StandInDelegationPopover'
import type { ExternalProjectDirectory } from './standInExternalApproval'
import { useStandInConversationModel } from './useStandInConversationModel'

// Only the typed message belongs in a schedule. Omit context chips and link destinations.
function scheduleDraftText(draft: string) {
  const parts: string[] = []
  let offset = 0
  for (const mention of parseComposerMentions(draft)) {
    parts.push(draft.slice(offset, mention.start))
    offset = mention.end
  }
  parts.push(draft.slice(offset))
  return extractComposerMarkdownSummary(parts.join(''))
    .segments.map(segment => (segment.kind === 'link' ? segment.label : segment.text))
    .join('')
    .trim()
}

export function StandInConversation({
  externalProjects,
  api,
  userId,
  deviceId,
  roleId,
  onOpenTask,
  findWork,
  active = true,
  searchActive = active,
  hasPendingWork = false,
  draftRequest,
  onDraftRequestConsumed,
  timelineItem,
  contentFooter,
  templates,
  showTemplates,
  onSubmitWhileTemplatesOpen,
  onOpenTemplates,
  onSchedule,
  delegationPopover,
  delegationTasks,
  renderDetails,
  settings,
  services,
  scope,
  definition,
  shellType,
  roleStopped,
  stoppedActions,
  readOnly: deviceReadOnly = false,
}: {
  externalProjects?: ExternalProjectDirectory
  api: StandInExecutorApi
  userId: number
  deviceId: string
  roleId?: string
  findWork?: ReturnType<typeof collectStandInOverview>['findWork']
  onOpenTask?(address: RuntimeTaskAddress): Promise<void> | void
  active?: boolean
  searchActive?: boolean
  hasPendingWork?: boolean
  draftRequest?: { id: number; text: string }
  onDraftRequestConsumed?(id: number): void
  timelineItem?: ScrollableMessageAreaProps['timelineItem']
  contentFooter?: ReactNode
  templates?(composerTarget: HTMLElement | null, visible: boolean): ReactNode
  showTemplates?: boolean
  onSubmitWhileTemplatesOpen?(): void
  onOpenTemplates?(trigger: HTMLElement, expanded: boolean): void
  onSchedule?(text: string): void
  delegationPopover?: { anchor: HTMLElement; onClose(): void }
  delegationTasks?: StandInDelegationTasks
  renderDetails?(activeBranches: ReturnType<typeof activeStandInBranchRows>): ReactNode
  settings?: Pick<WorkspaceStandInSettings, 'model' | 'modelOptions'>
  services?: WorkbenchServices
  scope?: StandInConversationScope
  definition?: PersonalAssistantDefinition
  /** Execution tool of the assistant that runs this conversation. */
  shellType?: string
  readOnly?: boolean
  roleStopped?: boolean
  stoppedActions?: ReactNode
}) {
  useActiveDeviceDiagnostics(active, deviceId)
  const [recordOpened] = useState(createStandInOpenedReceipt)
  const openedIdentity = roleId ? 'role' : 'primary'
  const readOnly = deviceReadOnly || Boolean(roleStopped)
  const editor = useRef<ChatInputHandle>(null)
  const schedule = !scope && !readOnly ? onSchedule : undefined
  const { t } = useTranslation('common')
  const identityTaskId = standInConversationTaskId(userId, roleId, scope)
  const workbench = useContext(WorkbenchContext)
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  const [owner, setOwner] = useState(() =>
    createConversationSource(api, deviceId, identityTaskId, lifecycleStore)
  )
  if (
    owner.api !== api ||
    owner.deviceId !== deviceId ||
    owner.taskId !== identityTaskId ||
    owner.lifecycleStore !== lifecycleStore
  ) {
    const sameConversation = owner.deviceId === deviceId && owner.taskId === identityTaskId
    setOwner(
      createConversationSource(
        api,
        deviceId,
        identityTaskId,
        lifecycleStore,
        sameConversation ? owner.resource.getSnapshot().data : undefined
      )
    )
  }
  const resource = owner.resource
  const remindOnUse = useCloudDeviceUpgradeReminder()
  const { items: taskReminderItems } = useWorkbenchTaskReminders()
  const isSharedConversation = Boolean(scope?.startsWith('shared:'))
  const isPrimaryConversation = !scope && !roleId
  // Without a saved profile model the conversation owns its model. Resolve it from the assistant's
  // device: the workbench catalog follows whichever project the main workspace has selected.
  const showModelSelector = scope === 'collaboration' || isSharedConversation || !settings?.model
  const ownsConversationModel =
    showModelSelector && scope !== 'collaboration' && !isPrimaryConversation
  const devices = workbench?.state.devices
  const aliases = useMemo(() => getUnambiguousWorkbenchDeviceAliases(devices ?? []), [devices])
  const chatStream = (services ?? workbench?.services)?.chatStream
  const reminderItemsByTaskKey = useMemo(() => {
    const byKey = new Map<string, (typeof taskReminderItems)[number]>()
    for (const item of taskReminderItems) {
      const canonicalDevice = aliases.get(item.address.deviceId) ?? item.address.deviceId
      const key = `${canonicalDevice}\0${item.address.taskId}`
      if (!byKey.has(key)) byKey.set(key, item)
    }
    return byKey
  }, [taskReminderItems, aliases])
  const observedTaskId = resource.getSnapshot().data?.taskId ?? identityTaskId
  const canonicalDeviceId = aliases.get(deviceId) ?? deviceId
  const pipelineTask = reminderItemsByTaskKey.get(`${canonicalDeviceId}\0${observedTaskId}`)
  const persistedTaskExists = Boolean(pipelineTask)
  const subscribe = useCallback(
    (listener: () => void) => {
      const release = owner.subscribe(listener, persistedTaskExists)
      const releaseWorkChanged = chatStream?.subscribe({
        onRuntimeWorkChanged: event => {
          const current = resource.getSnapshot().data?.taskId ?? identityTaskId
          if (event.taskId !== current) return
          if (
            event.deviceId &&
            (aliases.get(event.deviceId) ?? event.deviceId) !== (aliases.get(deviceId) ?? deviceId)
          )
            return
          void owner.reload()
        },
      })
      recordOpened('conversation', openedIdentity, active)
      return () => {
        releaseWorkChanged?.()
        release()
      }
    },
    [
      owner,
      resource,
      persistedTaskExists,
      chatStream,
      aliases,
      deviceId,
      identityTaskId,
      recordOpened,
      openedIdentity,
      active,
    ]
  )
  const snapshot = useSyncExternalStore(subscribe, resource.getSnapshot, resource.getSnapshot)
  const taskId = snapshot.data?.taskId ?? identityTaskId
  const address = snapshot.data?.address
  const feedbackDeviceId = address?.deviceId || deviceId
  const feedbackTaskId = address?.taskId ?? null
  const feedbackDiagnostics = useMemo(
    () => ({
      hasActiveTask: false,
      deviceId: feedbackDeviceId,
      taskId: feedbackTaskId,
      getTaskContext: () => Promise.resolve({}),
    }),
    [feedbackDeviceId, feedbackTaskId]
  )
  useActivePaneDiagnostics(active && Boolean(feedbackDeviceId), feedbackDiagnostics)
  const detailActiveModel = useMemo<ConversationActiveModelState | undefined>(
    () =>
      snapshot.data ? detailActiveModelFromSnapshot(snapshot.data, address ?? null) : undefined,
    [snapshot.data, address]
  )
  const selectActiveModel = useCallback(
    (lifecycle: RuntimeTaskLifecycleSnapshot | null) =>
      resolveConversationActiveModelState(detailActiveModel, address ? lifecycle?.task : null),
    [detailActiveModel, address]
  )
  const confirmedActiveModel = useRuntimeTaskLifecycleSelection(
    address ?? null,
    selectActiveModel,
    sameConversationActiveModelState
  )
  const persistedModelSelection = confirmedActiveModel?.selection ?? null
  // Only the primary assistant can switch tools; the Executor rejects other tools' models here.
  const boundRuntime =
    ownsConversationModel && !isSharedConversation
      ? (findRuntimeProvider(address?.runtime) ?? getRuntimeProviderByShell(shellType))?.id
      : undefined
  const modelControls = useStandInConversationModel(
    services ?? workbench?.services,
    {
      ...settings,
      executionDeviceId: deviceId,
      enabled: true,
      prompt: '',
      version: 0,
    },
    active && !readOnly,
    ownsConversationModel
      ? { conversationKey: identityTaskId, selection: persistedModelSelection }
      : undefined,
    address || !showModelSelector
      ? (persistedModelSelection?.options?.providerInstanceId ?? settings?.model?.provider ?? null)
      : null,
    boundRuntime
  )
  // The Executor resolves an untouched default itself, including an agent's fixed model.
  const executorChoosesModel =
    ownsConversationModel && !isSharedConversation && modelControls.usesDefaultModel
  const baseConversationModelControls = executorChoosesModel
    ? { ...modelControls, unavailable: false, loading: Boolean(address) && modelControls.loading }
    : !showModelSelector && modelControls.unavailable
      ? {
          ...modelControls,
          unavailableReason: undefined,
          error: t('standIn.errors.conversation_profile_model_unavailable'),
        }
      : showModelSelector &&
          modelControls.unavailable &&
          !modelControls.loading &&
          !modelControls.unavailableReason &&
          !modelControls.error
        ? {
            ...modelControls,
            error: t('standIn.errors.model_unavailable'),
          }
        : modelControls
  const sendsModel = showModelSelector && !executorChoosesModel
  const conversationModelControls = confirmedActiveModel
    ? { ...baseConversationModelControls, confirmedActiveModel }
    : baseConversationModelControls
  const roleBranches = useMemo(
    () =>
      createAsyncResource(
        JSON.stringify([userId, deviceId, taskId]),
        () => api.remoteRoleBranches(userId, deviceId, taskId),
        { refreshIntervalMs: 3000, refreshIntervalMode: 'after-settle', refreshOnSubscribe: true }
      ),
    [api, userId, deviceId, taskId]
  )
  const roleDelegationEnabled =
    !readOnly && scope !== 'collaboration' && !scope?.startsWith('shared:')
  const remoteBranches = useSyncExternalStore(
    active && roleDelegationEnabled && address ? roleBranches.subscribe : subscribeIdleResource,
    roleBranches.getSnapshot,
    getIdleResourceSnapshot
  )
  const delegatedWork = !roleDelegationEnabled
    ? []
    : selectStandInDelegatedWork(
        taskReminderItems,
        remoteBranches.data?.items ?? [],
        userId,
        deviceId,
        taskId,
        aliases
      )
  const conflictNeedsRetry =
    snapshot.status !== 'loading' && Boolean(confirmedActiveModel?.needsRevalidation)
  const error =
    snapshot.status === 'error'
      ? getStandInErrorMessage(snapshot.error)
      : conflictNeedsRetry
        ? t('standIn.errors.conversation_model_syncing')
        : null
  const setAddress = useCallback(
    (value: RuntimeTaskAddress | null) => {
      const previousAddress = resource.getSnapshot().data?.address
      const revalidatedLifecycleTask = value ? (lifecycleStore.getTask(value)?.task ?? null) : null
      resource.update(previous => ({
        taskId: value?.taskId ?? previous?.taskId ?? identityTaskId,
        address: value,
        task: null,
        revalidatedLifecycleTask,
        modelSelection: value
          ? (modelSelectionFromRuntimeHandle(value.runtimeHandle) ??
            previous?.modelSelection ??
            null)
          : null,
      }))
      if (!value && previousAddress) void owner.reload()
    },
    [owner, resource, identityTaskId, lifecycleStore]
  )
  const failureNotice = error ? (
    <div role="alert" className="p-5 text-sm text-error">
      <p>{error}</p>
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="stand-in-conversation-retry"
        className="mt-2 underline"
        onClick={() => {
          void owner.reload()
        }}
      >
        {t('standIn.reload')}
      </ControlButton>
    </div>
  ) : null
  const [expandedDelegations, setExpandedDelegations] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const groups = groupStandInDelegations(delegatedWork)
  const renderDelegation = (group: (typeof groups)[number], inSidebar = false) => {
    const expansionKey = `${inSidebar ? 'panel' : 'message'}:${group.root}`
    return (
      <StandInDelegatedWork
        key={group.root}
        branches={group.branches}
        inSidebar={inSidebar}
        expanded={expandedDelegations.has(expansionKey)}
        onExpandedChange={expanded => {
          setExpandedDelegations(previous => {
            const next = new Set(previous)
            if (expanded) next.add(expansionKey)
            else next.delete(expansionKey)
            return next
          })
        }}
        taskId={taskId}
        onOpenTask={
          onOpenTask && inSidebar
            ? address => {
                delegationPopover?.onClose()
                return onOpenTask(address)
              }
            : onOpenTask
        }
        onCancel={async (root, branch) => {
          await api.cancelRoleWork(
            userId,
            branch?.dispatcherDeviceId ?? deviceId,
            taskId,
            root,
            branch?.taskId
          )
          void roleBranches.reload()
        }}
        onRetry={async branch => {
          await api.retryRoleWork(
            userId,
            branch.dispatcherDeviceId,
            taskId,
            branch.root,
            branch.taskId,
            branch.attempt
          )
          await roleBranches.reload()
        }}
      />
    )
  }
  const details = renderDetails?.(activeStandInBranchRows(delegatedWork))
  const conversation =
    address === undefined ? (
      error ? null : (
        <p role="status" className="p-5 text-sm text-text-secondary">
          {t('standIn.loading')}
        </p>
      )
    ) : (
      <TemporaryChatPanel
        key={identityTaskId}
        currentProject={null}
        source={null}
        instanceId={`stand-in:${deviceId}:${identityTaskId}`}
        testId="stand-in-conversation"
        draftRequest={readOnly ? undefined : draftRequest}
        timelineItem={timelineItem}
        contentFooter={
          <>
            {address && !readOnly && (
              <PersonalPipelineConfirmation
                handle={pipelineTask?.task.runtimeHandle}
                address={address}
                services={services ?? workbench?.services}
              />
            )}
            {contentFooter}
          </>
        }
        readOnly={readOnly}
        renderStarter={readOnly ? undefined : templates}
        starterOpen={showTemplates}
        onValidSubmit={showTemplates ? onSubmitWhileTemplatesOpen : undefined}
        assistantEditorRef={editor}
        renderComposerToolbarLeading={expanded =>
          (onOpenTemplates || schedule) && (
            <>
              {onOpenTemplates && (
                <Tooltip
                  label={t(
                    expanded ? 'standIn.welcome.collapse_templates' : 'standIn.welcome.templates'
                  )}
                >
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={composerIconActionDensity + ' aria-expanded:bg-muted'}
                    data-testid="stand-in-chat-templates"
                    aria-label={t(
                      expanded ? 'standIn.welcome.collapse_templates' : 'standIn.welcome.templates'
                    )}
                    aria-expanded={expanded}
                    onClick={event => onOpenTemplates(event.currentTarget, expanded)}
                  >
                    <LayoutTemplate aria-hidden="true" className="size-4" />
                  </Button>
                </Tooltip>
              )}
              {schedule && (
                <ComposerContextButton
                  className="shrink-0 whitespace-nowrap"
                  data-testid="stand-in-schedule-create"
                  onClick={() => schedule(scheduleDraftText(editor.current?.getValue() ?? ''))}
                >
                  {t('standIn.workspace.schedule_setup')}
                </ComposerContextButton>
              )}
            </>
          )
        }
        renderActivityResult={
          findWork && (!scope || scope === 'collaboration')
            ? (message, activity, original) => (
                <StandInActivityResult
                  original={original}
                  message={message}
                  activity={activity}
                  userId={userId}
                  deviceId={deviceId}
                  findWork={findWork}
                  readOnly={readOnly || !active}
                  onOpenTask={onOpenTask}
                />
              )
            : undefined
        }
        renderMessageGaps={
          groups.length
            ? messages =>
                new Map(
                  [...standInDelegationsByMessage(messages, groups)].map(
                    ([messageId, messageGroups]) => [
                      messageId,
                      messageGroups.map(group => renderDelegation(group)),
                    ]
                  )
                )
            : undefined
        }
        onDraftRequestConsumed={onDraftRequestConsumed}
        initialAddress={address}
        catalogWorkspace={{ deviceId }}
        controlledAddress={address}
        onAddressChange={setAddress}
        sendEphemeral={false}
        showExecutionTools={false}
        showModelSelector={showModelSelector}
        composerHeader={
          <>
            {!showModelSelector && modelControls.unavailable && !modelControls.loading ? (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 self-start md:min-h-8"
                data-testid="stand-in-conversation-model-retry"
                onClick={modelControls.refreshModelCatalog}
              >
                {t('standIn.errors.reload_conversation_models')}
              </Button>
            ) : null}
          </>
        }
        isAssistantView
        isDefaultAssistant={isPrimaryConversation}
        externalProjects={isPrimaryConversation ? externalProjects : undefined}
        markReadWhenActive
        nativeConversation
        allowExecutionToolSwitch={scope === 'collaboration' || isPrimaryConversation}
        runtimeContext={
          definition ? { assistantPrompt: definition.ghost.spec.systemPrompt } : undefined
        }
        allowMessagesDuringApproval
        modelControls={conversationModelControls}
        expanded
        active={active}
        searchActive={searchActive}
        placeholder={t(
          scope === 'collaboration'
            ? 'personalHome.conversationPrompt'
            : scope?.startsWith('team:')
              ? 'standIn.teams.prompt'
              : roleId
                ? 'standIn.workspace.role_prompt'
                : 'standIn.workspace.primary_prompt'
        )}
        emptyStateText={t(
          scope === 'collaboration'
            ? 'personalHome.conversationEmpty'
            : scope?.startsWith('team:')
              ? 'standIn.teams.empty_conversation'
              : hasPendingWork
                ? 'standIn.workspace.pending_work_help'
                : roleId
                  ? 'standIn.workspace.role_empty'
                  : 'standIn.workspace.primary_empty'
        )}
        onOpenRuntimeTask={onOpenTask}
        createTask={async (message, options) => {
          remindOnUse?.(deviceId)
          const previous = options.replaceConversation
          const target = previous ?? { deviceId, taskId }
          if (!previous) {
            applyRuntimeConversationAction(target, {
              type: 'user_added',
              message: options.optimisticUserMessage,
            })
            lifecycleStore.sendRequested(target)
            options.onRuntimeTaskOptimisticOpen(target)
          }
          try {
            const result = await api.conversation(userId, deviceId, message, roleId, {
              ...(sendsModel ? options.executionModel : {}),
              ...(sendsModel && modelControls.selectedIdentity
                ? { runnerModel: modelControls.selectedIdentity }
                : {}),
              ...(scope ? { conversationScope: scope } : {}),
              ...(definition ? { assistantPrompt: definition.ghost.spec.systemPrompt } : {}),
              attachments: localRuntimeAttachments(options.attachments),
              ...(options.additionalContext && { additionalContext: options.additionalContext }),
              clientUserMessageId: options.optimisticUserMessage.id,
              ...(previous
                ? {
                    startNewSession: true,
                    expectedConversationTaskId: previous.taskId,
                    expectedThreadId: previous.threadId,
                  }
                : {}),
            })
            if (result.taskId !== target.taskId) {
              if (!previous) {
                removeRuntimeConversationTurn(target, {
                  clientUserMessageId: options.optimisticUserMessage.id,
                })
                lifecycleStore.sendRejected(target)
              }
              applyRuntimeConversationAction(result, {
                type: 'user_added',
                message: options.optimisticUserMessage,
              })
              lifecycleStore.sendRequested(result)
            }
            lifecycleStore.sendAccepted(result)
            if (previous) options.onRuntimeTaskOptimisticOpen(result)
            setAddress(result)
            return result
          } catch (cause) {
            if (!previous) lifecycleStore.sendRejected(target)
            options.onError(getStandInErrorMessage(cause))
            return false
          }
        }}
      />
    )
  return (
    <>
      {failureNotice}
      <div className="flex min-h-0 min-w-0 flex-1">{conversation}</div>
      {roleStopped && !deviceReadOnly && (
        <div
          data-testid="stand-in-stopped-actions"
          className="shrink-0 px-4 py-3 text-sm text-text-secondary"
        >
          {stoppedActions ?? <span role="status">{t('standIn.instance.stopped')}</span>}
        </div>
      )}
      {delegationPopover && (
        <StandInDelegationPopover
          {...delegationPopover}
          tasks={delegationTasks}
          delegations={groups.map(group => ({
            key: group.root,
            createdAt: group.createdAt,
            content: renderDelegation(group, true),
          }))}
          onOpenTask={onOpenTask}
        />
      )}
      {details}
    </>
  )
}

interface ConversationSourceSnapshot {
  taskId: string
  address: RuntimeTaskAddress | null
  modelSelection: ModelSelectionConfig | null
  task: RuntimeTaskSummary | null
  revalidatedLifecycleTask: RuntimeTaskSummary | null
}

function detailActiveModelFromSnapshot(
  data: ConversationSourceSnapshot,
  address: RuntimeTaskAddress | null
): ConversationActiveModelState {
  const threadId =
    address?.threadId ??
    (typeof address?.runtimeHandle?.threadId === 'string' ? address.runtimeHandle.threadId : null)
  return {
    taskId: data.taskId,
    selection:
      data.modelSelection ?? modelSelectionFromRuntimeHandle(address?.runtimeHandle) ?? null,
    runtimeHandle: address?.runtimeHandle ?? null,
    threadId,
    task: data.task,
    revalidatedLifecycleTask: data.revalidatedLifecycleTask,
  }
}

const MAX_CONFLICT_REVALIDATIONS = 2

/** API reconnects retain this conversation's accepted address while checking its metadata again. */
function createConversationSource(
  api: StandInExecutorApi,
  deviceId: string,
  taskId: string,
  lifecycleStore: ReturnType<typeof useRuntimeTaskLifecycleStore>,
  initialData?: ConversationSourceSnapshot
) {
  let revalidatingFor: RuntimeTaskSummary | null = null
  let autoRevalidationCount = 0
  let subscriberCount = 0
  let subscribedAddressKey: string | null = null
  let releaseLifecycle: (() => void) | undefined

  const resource: ReturnType<typeof createAsyncResource<ConversationSourceSnapshot>> =
    createAsyncResource<ConversationSourceSnapshot>(
      JSON.stringify(['stand-in-conversation', deviceId, taskId]),
      async () => {
        const currentAddress = resource.getSnapshot().data?.address ?? null
        const lifecycleTaskBeforeRead =
          lifecycleStore.getTask(currentAddress ?? { deviceId, taskId })?.task ?? null
        const result = await api.readTask(deviceId, taskId, { resolveIdentityConversation: true })
        const resolvedTaskId = result.task?.taskId ?? result.conversationTaskId ?? taskId
        const resolvedAddress = result.task
          ? {
              deviceId: result.deviceId ?? deviceId,
              taskId: resolvedTaskId,
              runtime: result.task.runtime,
              threadId: result.task.threadId,
              workspacePath: result.task.workspacePath,
              workspaceKind: result.task.workspaceKind,
              runtimeHandle: result.task.runtimeHandle,
            }
          : null
        return {
          taskId: resolvedTaskId,
          modelSelection: result.task
            ? (result.task.modelSelection ??
              modelSelectionFromRuntimeHandle(result.task.runtimeHandle) ??
              null)
            : null,
          address: resolvedAddress,
          task: result.task ?? null,
          revalidatedLifecycleTask: lifecycleTaskBeforeRead,
        }
      },
      {
        initialData,
        success: () => {
          syncLifecycleSubscription()
          checkConflict()
        },
      }
    )

  const syncLifecycleSubscription = () => {
    if (subscriberCount === 0) return
    const target = resource.getSnapshot().data?.address ?? { deviceId, taskId }
    const nextKey = `${target.deviceId}\0${target.taskId}`
    if (nextKey === subscribedAddressKey) return
    releaseLifecycle?.()
    subscribedAddressKey = nextKey
    releaseLifecycle = lifecycleStore.subscribeTask(target, checkConflict)
  }

  const checkConflict = () => {
    const currentSnapshot = resource.getSnapshot()
    if (currentSnapshot.status === 'loading') return
    const currentData = currentSnapshot.data
    if (!currentData?.address) {
      revalidatingFor = null
      autoRevalidationCount = 0
      return
    }
    const currentLifecycleTask = lifecycleStore.getTask(currentData.address)?.task ?? null
    if (!currentLifecycleTask) {
      revalidatingFor = null
      autoRevalidationCount = 0
      return
    }
    const currentDetail = detailActiveModelFromSnapshot(currentData, currentData.address)
    if (
      !resolveConversationActiveModelState(currentDetail, currentLifecycleTask)?.needsRevalidation
    ) {
      revalidatingFor = null
      autoRevalidationCount = 0
      return
    }
    if (currentLifecycleTask === revalidatingFor) return
    if (autoRevalidationCount >= MAX_CONFLICT_REVALIDATIONS) return
    revalidatingFor = currentLifecycleTask
    autoRevalidationCount += 1
    void resource.reload()
  }

  const subscribe = (listener: () => void, persistedTaskExists: boolean) => {
    subscriberCount += 1
    const release = resource.subscribe(listener, persistedTaskExists)
    syncLifecycleSubscription()
    return () => {
      release()
      subscriberCount -= 1
      if (subscriberCount === 0) {
        releaseLifecycle?.()
        releaseLifecycle = undefined
        subscribedAddressKey = null
      }
    }
  }

  const reload = () => {
    revalidatingFor = null
    autoRevalidationCount = 0
    return resource.reload()
  }

  return { api, deviceId, taskId, lifecycleStore, resource, subscribe, reload }
}
