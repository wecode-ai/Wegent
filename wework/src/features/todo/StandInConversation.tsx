import type { ScrollableMessageAreaProps } from '@wegent/collaboration/conversation'
import { PersonalPipelineConfirmation } from '@/components/chat/PersonalPipelineConfirmation'
import { standInConversationTaskId, type StandInConversationScope } from '@/api/personalStandIn'
import { useWorkbenchTaskReminders } from '@/features/workbench/runtimeTaskReminders'
import type { PersonalAssistantDefinition } from '@/api/personalAssistantAccount'
import type { StandInExecutorApi } from '@/api/standIn'
import { TemporaryChatPanel } from '@/components/layout/workspace-panels/TemporaryChatPanel'
import { Button } from '@/components/ui/button'
import { Tooltip } from '@/components/ui/tooltip'
import {
  applyRuntimeConversationAction,
  removeRuntimeConversationTurn,
} from '@/features/workbench/runtimeConversationCache'
import { useRuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import { WorkbenchContext } from '@/features/workbench/useWorkbench'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import { localRuntimeAttachments } from '@/lib/runtime-attachments'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { getUnambiguousWorkbenchDeviceAliases } from '@/lib/workbench-device'
import { createStandInOpenedReceipt } from '@/telemetry/standInOpenedReceipt'
import {
  CLOUD_MODEL_NAMESPACE_OPTION,
  CLOUD_MODEL_RESOURCE_USER_ID_OPTION,
} from '@/features/workbench/runtimeModelSelection'
import { modelSelectionFromRuntimeHandle } from '@/features/workbench/runtimeContextUsage'
import type { ModelOptions, ModelSelectionConfig, RuntimeTaskAddress } from '@/types/api'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import type { RunnerModelIdentity, WorkspaceStandInSettings } from '@wegent/collaboration'
import { composerIconActionDensity } from '@wegent/collaboration/controls/recipes'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { LayoutGrid } from 'lucide-react'
import {
  useCallback,
  useContext,
  useMemo,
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
import { StandInDelegatedWork } from './StandInDelegatedWork'
import { StandInSidebarTaskList, type StandInSidebarTasks } from './StandInSidebarTaskList'
import { standInModelOptions, useStandInConversationModel } from './useStandInConversationModel'

export function StandInConversation({
  api,
  userId,
  deviceId,
  roleId,
  onOpenTask,
  active = true,
  hasPendingWork = false,
  draftRequest,
  onDraftRequestConsumed,
  timelineItem,
  contentFooter,
  templates,
  showTemplates,
  onSubmitWhileTemplatesOpen,
  onOpenTemplates,
  delegationPanelOpen,
  sidebarTasks,
  renderDetails,
  settings,
  services,
  scope,
  definition,
  readOnly = false,
}: {
  api: StandInExecutorApi
  userId: number
  deviceId: string
  roleId?: string
  onOpenTask?(address: RuntimeTaskAddress): Promise<void> | void
  active?: boolean
  hasPendingWork?: boolean
  draftRequest?: { id: number; text: string }
  onDraftRequestConsumed?(id: number): void
  timelineItem?: ScrollableMessageAreaProps['timelineItem']
  contentFooter?: ReactNode
  templates?(composerTarget: HTMLElement | null, visible: boolean): ReactNode
  showTemplates?: boolean
  onSubmitWhileTemplatesOpen?(): void
  onOpenTemplates?(trigger: HTMLElement, expanded: boolean): void
  delegationPanelOpen?: boolean
  sidebarTasks?: StandInSidebarTasks
  renderDetails?(activeBranches: ReturnType<typeof activeStandInBranchRows>): ReactNode
  settings?: Pick<WorkspaceStandInSettings, 'model' | 'modelOptions'>
  services?: WorkbenchServices
  scope?: StandInConversationScope
  definition?: PersonalAssistantDefinition
  readOnly?: boolean
}) {
  const [recordOpened] = useState(createStandInOpenedReceipt)
  const openedIdentity = roleId ? 'role' : 'primary'
  const { t } = useTranslation('common')
  const identityTaskId = standInConversationTaskId(userId, roleId, scope)
  const [owner, setOwner] = useState(() => createConversationSource(api, deviceId, identityTaskId))
  if (owner.api !== api || owner.deviceId !== deviceId || owner.taskId !== identityTaskId) {
    const sameConversation = owner.deviceId === deviceId && owner.taskId === identityTaskId
    setOwner(
      createConversationSource(
        api,
        deviceId,
        identityTaskId,
        sameConversation ? owner.resource.getSnapshot().data : undefined
      )
    )
  }
  const resource = owner.resource
  const workbench = useContext(WorkbenchContext)
  const lifecycleStore = useRuntimeTaskLifecycleStore()
  const { items: taskReminderItems } = useWorkbenchTaskReminders()
  const isSharedConversation = Boolean(scope?.startsWith('shared:'))
  const showModelSelector = scope === 'collaboration' || isSharedConversation
  const devices = workbench?.state.devices
  const aliases = useMemo(() => getUnambiguousWorkbenchDeviceAliases(devices ?? []), [devices])
  const chatStream = (services ?? workbench?.services)?.chatStream
  const observedTaskId = resource.getSnapshot().data?.taskId ?? identityTaskId
  const pipelineTask = taskReminderItems.find(
    item =>
      item.address.taskId === observedTaskId &&
      (aliases.get(item.address.deviceId) ?? item.address.deviceId) ===
        (aliases.get(deviceId) ?? deviceId)
  )
  const persistedTaskExists = Boolean(pipelineTask)
  const subscribe = useCallback(
    (listener: () => void) => {
      const release = resource.subscribe(listener, persistedTaskExists)
      const releaseWorkChanged = chatStream?.subscribe({
        onRuntimeWorkChanged: event => {
          const current = resource.getSnapshot().data?.taskId ?? identityTaskId
          if (event.taskId !== current) return
          if (
            event.deviceId &&
            (aliases.get(event.deviceId) ?? event.deviceId) !== (aliases.get(deviceId) ?? deviceId)
          )
            return
          void resource.reload()
        },
      })
      recordOpened('conversation', openedIdentity, active)
      return () => {
        releaseWorkChanged?.()
        release()
      }
    },
    [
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
  const address =
    snapshot.status !== 'ready' && !persistedTaskExists && snapshot.data?.address
      ? null
      : snapshot.data?.address
  const persistedModelSelection =
    pipelineTask?.task.modelSelection ??
    snapshot.data?.modelSelection ??
    modelSelectionFromRuntimeHandle(address?.runtimeHandle)
  const modelSettings = isSharedConversation
    ? sharedConversationModelSettings(settings, persistedModelSelection)
    : settings
  const hasComposerModel = showModelSelector || Boolean(modelSettings?.model)
  const modelControls = useStandInConversationModel(
    services ?? workbench?.services,
    {
      ...modelSettings,
      executionDeviceId: deviceId,
      enabled: true,
      prompt: '',
      version: 0,
    },
    active && !readOnly && hasComposerModel
  )
  const conversationModelControls =
    !showModelSelector && modelControls.unavailable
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
  const error = snapshot.status === 'error' ? getStandInErrorMessage(snapshot.error) : null
  const setAddress = useCallback(
    (value: RuntimeTaskAddress | null) => {
      const previousAddress = resource.getSnapshot().data?.address
      resource.update(previous => ({
        taskId: value?.taskId ?? previous?.taskId ?? identityTaskId,
        address: value,
        modelSelection: value
          ? (modelSelectionFromRuntimeHandle(value.runtimeHandle) ?? previous?.modelSelection)
          : null,
      }))
      if (!value && previousAddress) void resource.reload()
    },
    [resource, identityTaskId]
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
          void resource.reload()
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
        onOpenTask={onOpenTask}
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
        renderComposerToolbarLeading={expanded =>
          onOpenTemplates && (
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
                <LayoutGrid aria-hidden="true" className="size-4" />
              </Button>
            </Tooltip>
          )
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
        controlledAddress={address}
        onAddressChange={setAddress}
        sendEphemeral={false}
        showExecutionTools={false}
        showModelSelector={showModelSelector}
        composerHeader={
          <>
            {!showModelSelector &&
            hasComposerModel &&
            modelControls.unavailable &&
            !modelControls.loading ? (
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
        hideProcessing
        isAssistantView
        markReadWhenActive
        nativeConversation
        runtimeContext={
          definition ? { assistantPrompt: definition.ghost.spec.systemPrompt } : undefined
        }
        allowMessagesDuringApproval
        modelControls={hasComposerModel ? conversationModelControls : undefined}
        expanded
        active={active}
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
          const target = { deviceId, taskId }
          applyRuntimeConversationAction(target, {
            type: 'user_added',
            message: options.optimisticUserMessage,
          })
          lifecycleStore.sendRequested(target)
          options.onRuntimeTaskOptimisticOpen(target)
          try {
            const result = await api.conversation(userId, deviceId, message, roleId, {
              ...(showModelSelector ? options.executionModel : {}),
              ...(scope ? { conversationScope: scope } : {}),
              ...(definition ? { assistantPrompt: definition.ghost.spec.systemPrompt } : {}),
              attachments: localRuntimeAttachments(options.attachments),
              ...(options.additionalContext && { additionalContext: options.additionalContext }),
              clientUserMessageId: options.optimisticUserMessage.id,
            })
            if (result.taskId !== target.taskId) {
              removeRuntimeConversationTurn(target, {
                clientUserMessageId: options.optimisticUserMessage.id,
              })
              lifecycleStore.sendRejected(target)
              applyRuntimeConversationAction(result, {
                type: 'user_added',
                message: options.optimisticUserMessage,
              })
              lifecycleStore.sendRequested(result)
            }
            lifecycleStore.sendAccepted(result)
            setAddress(result)
            return result
          } catch (cause) {
            lifecycleStore.sendRejected(target)
            options.onError(getStandInErrorMessage(cause))
            return false
          }
        }}
      />
    )
  return (
    <>
      {failureNotice}
      <div className="flex min-h-0 flex-1">
        <div
          className={delegationPanelOpen ? 'hidden min-w-0 flex-1 md:flex' : 'flex min-w-0 flex-1'}
        >
          {conversation}
        </div>
        {delegationPanelOpen && (
          <StandInSidebarTaskList
            tasks={sidebarTasks}
            delegations={groups.map(group => ({
              key: group.root,
              createdAt: group.createdAt,
              content: renderDelegation(group, true),
            }))}
            onOpenTask={onOpenTask}
          />
        )}
      </div>
      {details}
    </>
  )
}

function conversationModelIdentity(
  selection?: ModelSelectionConfig | null
): RunnerModelIdentity | null {
  if (!selection?.modelName) return null
  const options = selection.options ?? {}
  if (
    selection.modelType === 'public' ||
    selection.modelType === 'user' ||
    selection.modelType === 'group'
  ) {
    const namespace = options[CLOUD_MODEL_NAMESPACE_OPTION]
    const rawOwner = options[CLOUD_MODEL_RESOURCE_USER_ID_OPTION]
    const owner = rawOwner !== undefined && rawOwner !== '' ? Number(rawOwner) : NaN
    if (!namespace || !Number.isInteger(owner) || owner < 0) return null
    return {
      runtime: 'codex',
      source: 'cloud',
      provider: 'cloud_gateway',
      model_id: selection.modelName,
      cloud_model: {
        name: selection.modelName,
        type: selection.modelType,
        namespace,
        resource_user_id: owner,
      },
    }
  }
  if (selection.modelType === 'runtime') {
    const provider = options.codexProviderId ?? options.runnerModelProvider
    if (!provider) return null
    return {
      runtime: 'codex',
      provider,
      model_id: selection.modelName,
    }
  }
  return null
}

const SHARED_CONVERSATION_BEHAVIORAL_OPTIONS = [
  'reasoning',
  'speed',
  'summary',
  'collaborationMode',
  'permissionMode',
] as const

function sharedConversationModelSettings(
  settings: Pick<WorkspaceStandInSettings, 'model' | 'modelOptions'> | undefined,
  selection?: ModelSelectionConfig | null
): Pick<WorkspaceStandInSettings, 'model' | 'modelOptions'> | undefined {
  const model = conversationModelIdentity(selection)
  if (!model) return settings
  const options = standInModelOptions(selection?.options ?? {})
  const modelOptions: ModelOptions = {}
  for (const key of SHARED_CONVERSATION_BEHAVIORAL_OPTIONS) {
    if (options[key]) modelOptions[key] = options[key]
  }
  return { model, modelOptions }
}

/** API reconnects retain this conversation's accepted address while checking its metadata again. */
function createConversationSource(
  api: StandInExecutorApi,
  deviceId: string,
  taskId: string,
  initialData?: {
    taskId: string
    address: RuntimeTaskAddress | null
    modelSelection?: ModelSelectionConfig | null
  }
) {
  const resource = createAsyncResource<{
    taskId: string
    address: RuntimeTaskAddress | null
    modelSelection?: ModelSelectionConfig | null
  }>(
    JSON.stringify(['stand-in-conversation', deviceId, taskId]),
    async () => {
      const result = await api.readTask(deviceId, taskId, { resolveIdentityConversation: true })
      const resolvedTaskId = result.task?.taskId ?? result.conversationTaskId ?? taskId
      return {
        taskId: resolvedTaskId,
        modelSelection: result.task
          ? (result.task.modelSelection ??
            modelSelectionFromRuntimeHandle(result.task.runtimeHandle))
          : null,
        address: result.task
          ? {
              deviceId: result.deviceId ?? deviceId,
              taskId: resolvedTaskId,
              runtime: result.task.runtime,
              threadId: result.task.threadId,
              workspacePath: result.task.workspacePath,
              workspaceKind: result.task.workspaceKind,
              runtimeHandle: result.task.runtimeHandle,
            }
          : null,
      }
    },
    { initialData }
  )
  return { api, deviceId, taskId, resource }
}
