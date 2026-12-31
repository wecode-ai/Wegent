import { getDefaultRuntimeProvider, supportsRuntimeCapability } from '@/providers'
import { scheduleOwnerKey, type AutomationPageProps } from './contract'
import { WorkbenchRouteLayout } from '@/components/layout/WorkbenchRouteLayout'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useDialogRequests } from '@/components/common/useDialogRequests'
import { AutomationDetailWorkspace } from './AutomationDetailWorkspace'
import {
  automationDraftFromAutomation,
  automationModelFields,
  automationProjectTargetForPath,
  automationTaskKey,
  buildAutomationProjectOptions,
  continuationAddressFromAutomation,
  emptyAutomationDraft,
  initialGoalFromAutomationDraft,
  scheduleFromAutomationDraft,
  type AutomationDraft,
} from './automationDraft'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useStableEvent } from '@/features/workbench/useStableEvent'
import { WORKBENCH_AUTOMATIONS_CHANGED_EVENT } from '@/features/workbench/workbenchCloudDataEvents'
import { useIsMobile } from '@/hooks/useIsMobile'
import { useTranslation } from '@/hooks/useTranslation'
import { canUseForProjectCreation, isCloudDevice, isRemoteDevice } from '@/lib/device-capabilities'
import { buildRuntimeTaskRoute, navigateTo } from '@/lib/navigation'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import {
  findWorkbenchDevice,
  getWorkbenchDeviceIds,
  resolveWorkbenchDeviceId,
} from '@/lib/workbench-device'
import { track } from '@/telemetry/client'
import type { RuntimeTaskAddress, RuntimeTaskCreateRequest } from '@/types/api'
import type {
  Automation,
  AutomationMutation,
  AutomationRun,
  AutomationSource,
} from '@/types/automation'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCallback, useImperativeHandle, useMemo, useState, useSyncExternalStore } from 'react'
import { createAutomationPageSource } from './automationPageSource'

import { getScheduleCatalog, sameSchedule } from './scheduleDirectory'
import {
  AutomationEmptyState,
  AutomationError,
  AutomationListPane,
  type StatusFilter,
} from './AutomationListPane'
import { useAutomationRunNavigation } from './useAutomationRunNavigation'

const EMPTY_AUTOMATIONS: Automation[] = []
const EMPTY_AUTOMATION_RUNS: AutomationRun[] = []

export function AutomationsPage({
  embedded = false,
  active = true,
  scheduleDirectory,
  preferredScheduleOwner,
  directoryIncomplete,
  standInOwner,
  standInDeviceId,
  initialSchedule,
  scheduleOwnerName,
  onEditorChange,
  onNavigate,
  ref,
}: AutomationPageProps = {}) {
  const { t, i18n } = useTranslation('common')
  const { confirm: requestConfirmation, dialogs: requestDialogs } = useDialogRequests(
    (key, fallback) => t(key, fallback)
  )

  const isMobile = useIsMobile()
  const { state, services, projectChat, openRuntimeTask, refreshWorkLists } = useWorkbench()
  const assistantSchedule = Boolean(standInOwner && (scheduleOwnerName || initialSchedule))
  const automationApi = services.automationApi
  const ownerKey = JSON.stringify([
    state.user?.id,
    standInOwner?.userId,
    scheduleDirectory?.userId,
    standInOwner?.roleId,
    standInDeviceId,
  ])
  const localDevices = useMemo(
    () => state.devices.filter(device => !isCloudDevice(device) && !isRemoteDevice(device)),
    [state.devices]
  )

  const defaultProjectTargetForDevice = (deviceId: string) => {
    const projects = state.runtimeWork?.projects ?? []
    if (state.currentRuntimeTask?.deviceId === deviceId && state.currentRuntimeTask.workspacePath) {
      return automationProjectTargetForPath(
        projects,
        deviceId,
        state.currentRuntimeTask.workspacePath
      )
    }
    if (state.standaloneDeviceId === deviceId && state.standaloneWorkspacePath) {
      return automationProjectTargetForPath(projects, deviceId, state.standaloneWorkspacePath)
    }
    const currentProjectWork = projects.find(
      project => runtimeProjectUiId(project.project) === state.currentProject?.id
    )
    return currentProjectWork
      ? (buildAutomationProjectOptions([currentProjectWork], deviceId)[0]?.target ?? null)
      : null
  }

  function createDraft(template?: Partial<AutomationDraft>) {
    const device = standInDeviceId
      ? findWorkbenchDevice(state.devices, standInDeviceId)
      : localDevices.find(canUseForProjectCreation)
    const deviceId = standInDeviceId ?? device?.device_id ?? ''
    const nextDraft = emptyAutomationDraft(
      device && (isCloudDevice(device) || isRemoteDevice(device)) ? 'cloud' : 'local',
      deviceId,
      assistantSchedule ? null : defaultProjectTargetForDevice(deviceId),
      projectChat.selectedModel,
      projectChat.selectedModelOptions
    )
    if (template) Object.assign(nextDraft, template)
    return nextDraft
  }

  function createOwner(schedule?: AutomationPageProps['initialSchedule']) {
    const source = createAutomationPageSource({
      api: automationApi,
      standInOwner,
      directory: Boolean(scheduleDirectory),
      deviceId: standInDeviceId,
    })
    if (schedule && standInOwner && standInDeviceId) {
      source.select(null, createDraft({ prompt: schedule.prompt }), Boolean(schedule.prompt.trim()))
    }
    return { api: automationApi, key: ownerKey, source }
  }

  // Consume the prompt once. A later change of owner must never inherit this draft.
  const [owner, setOwner] = useState(() => createOwner(initialSchedule))
  if (owner.api !== automationApi || owner.key !== ownerKey) {
    setOwner(createOwner())
  }
  const source = owner.source
  const subscribeDraft = useCallback(
    (notify: () => void) => source.subscribe(notify, onEditorChange),
    [source, onEditorChange]
  )
  const {
    editing,
    draft,
    saving,
    dirty,
    pendingNavigation,
    running,
    error: operationError,
    draftError,
  } = useSyncExternalStore(subscribeDraft, source.getSnapshot, source.getSnapshot)
  const {
    setEditing,
    setSaving,
    setRunning,
    setError,
    setDraftError,
    requestLeave,
    readSnapshot,
    loadRuns,
  } = source
  const assistantDevices = scheduleDirectory?.deviceIds
  const subscribeCatalog = useCallback(
    (notify: () => void) => source.subscribeCatalog(notify, assistantDevices),
    [source, assistantDevices]
  )
  const catalog = useSyncExternalStore(
    active ? subscribeCatalog : subscribeIdleResource,
    source.catalog.getSnapshot,
    source.catalog.getSnapshot
  )
  const automations = catalog.data?.items ?? EMPTY_AUTOMATIONS
  const directory =
    scheduleDirectory &&
    getScheduleCatalog(
      scheduleDirectory,
      automations,
      state.devices,
      t('standIn.workspace.schedule_independent')
    )
  const deviceNames = useMemo(
    () => directory?.deviceNames(state.devices, t('standIn.current_device')),
    [directory, state.devices, t]
  )
  const editingTarget = editing && deviceNames && directory?.targetFor(editing, deviceNames)
  const ownerUnavailable = Boolean(editing && directory && !editingTarget && !saving)
  const executorKey = draft?.scheduleExecutor
  const creatingInDirectory = !!executorKey && !editing
  const executor = editing?.taskRequest?.standInCalendar
    ? editingTarget?.owner
    : executorKey
      ? scheduleDirectory?.members.get(executorKey)
      : undefined
  const missingExecutor = creatingInDirectory && executorKey !== 'task' && !executor
  const calendarMode = Boolean(standInOwner || executor || missingExecutor)
  const scheduleExecutors = useMemo(() => {
    if (!creatingInDirectory || !scheduleDirectory) return
    return [
      ...Array.from(scheduleDirectory.members, ([value, member]) => ({
        value,
        label: member.name,
      })),
      { value: 'task', label: t('standIn.workspace.schedule_custom_task') },
    ]
  }, [creatingInDirectory, scheduleDirectory, t])
  const loading =
    (catalog.status === 'idle' || catalog.status === 'loading') && catalog.data === undefined
  const runRead = ownerUnavailable ? undefined : source.runsFor(editing)
  const subscribeRuns = useCallback(
    (notify: () => void) =>
      active && runRead ? runRead.subscribe(notify, refreshWorkLists) : subscribeIdleResource(),
    [active, runRead, refreshWorkLists]
  )
  const runSnapshot = useSyncExternalStore(
    subscribeRuns,
    runRead?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const runs = runSnapshot.data ?? EMPTY_AUTOMATION_RUNS
  const [dismissedCatalog, dismissCatalog] = useState<WeakRef<typeof catalog>>()
  const [dismissedRuns, dismissRuns] = useState<WeakRef<typeof runSnapshot>>()
  const listError = !automationApi
    ? t('todo.automations_unavailable', '当前运行环境不支持自动化')
    : catalog.status === 'error' || (catalog.status === 'ready' && catalog.data?.failed)
      ? t('standIn.workspace.schedule_load_failed')
      : null
  const runsError =
    runSnapshot.status === 'error' && runSnapshot !== dismissedRuns?.deref()
      ? runSnapshot.error instanceof Error
        ? runSnapshot.error.message
        : t('todo.automation_runs_load_failed', '运行记录加载失败')
      : null
  const visibleListError = catalog !== dismissedCatalog?.deref() ? listError : null
  const message = operationError ?? visibleListError ?? runsError
  const error =
    message && !(draft && directory) ? (
      <AutomationError
        error={message}
        onClear={() => {
          if (operationError) setError(null)
          else if (visibleListError) dismissCatalog(new WeakRef(catalog))
          else dismissRuns(new WeakRef(runSnapshot))
        }}
        onRetry={
          !operationError && visibleListError && automationApi
            ? () => void source.catalog.reload()
            : undefined
        }
      />
    ) : null
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [rowFocusRequest, setRowFocusRequest] = useState<Automation>()
  const locale = i18n.language
  useDOMEvent('window', WORKBENCH_AUTOMATIONS_CHANGED_EVENT, () => void readSnapshot(), {
    enabled: active,
  })

  const cloudDevices = useMemo(
    () => state.devices.filter(device => isCloudDevice(device) || isRemoteDevice(device)),
    [state.devices]
  )
  const openCreate = useStableEvent(
    (template?: Partial<AutomationDraft>, group?: string) =>
      requestLeave(() => {
        setRowFocusRequest(undefined)
        const nextDraft = createDraft(template)
        if (scheduleDirectory) {
          const key =
            preferredScheduleOwner?.userId === scheduleDirectory.userId
              ? scheduleOwnerKey(preferredScheduleOwner)
              : undefined
          nextDraft.scheduleExecutor =
            group ?? (key && scheduleDirectory.members.has(key) ? key : 'task')
        }
        source.select(
          null,
          nextDraft,
          (!assistantSchedule && !scheduleDirectory) || Boolean(template)
        )
      }),
    source
  )

  const openReviewTemplate = async () => {
    if (!standInOwner || !standInDeviceId || !services.standInApi) return
    const isCurrent = source.capture(true)
    try {
      const { reviewTemplate } = await services.standInApi.onboarding(
        standInOwner.userId,
        standInDeviceId,
        locale
      )
      if (!isCurrent()) return
      const template = automationDraftFromAutomation({
        ...reviewTemplate,
        source: 'local',
        sourceDeviceId: standInDeviceId,
      })
      openCreate({
        name: template.name,
        prompt: template.prompt,
        cronPreset: template.cronPreset,
        weeklyDay: template.weeklyDay,
        cronExpression: template.cronExpression,
        cronTime: template.cronTime,
        timezone: template.timezone,
        calendarTemplate: template.calendarTemplate,
      })
    } catch (cause) {
      if (!isCurrent()) return
      setError(getStandInErrorMessage(cause))
    }
  }

  const selectAutomation = useStableEvent(
    (automation: Automation) =>
      requestLeave(() => {
        setRowFocusRequest(undefined)
        source.select(automation)
      }),
    source
  )

  const updateDraft = <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) => {
    source.updateDraft({ [key]: value })
  }

  const changeSource = (nextSource: AutomationSource) => {
    if (!draft || editing) return
    const devices = nextSource === 'cloud' ? cloudDevices : localDevices
    const deviceId = devices.find(canUseForProjectCreation)?.device_id ?? ''
    source.updateDraft({
      source: nextSource,
      deviceId,
      projectTarget: defaultProjectTargetForDevice(deviceId),
      conversationMode: 'independent',
    })
  }

  const changeModel = (model: (typeof projectChat.models)[number] | null) => {
    if (!draft) return
    const reasoningEffort = draft.modelOptions.reasoningEffort ?? 'medium'
    const modelFields = automationModelFields(model, model ? { reasoningEffort } : {})
    source.updateDraft(modelFields)
  }

  const buildMutation = (): AutomationMutation => {
    if (!draft) throw new Error('Automation draft is missing')
    if (missingExecutor) throw new Error(t('standIn.workspace.schedule_no_owner'))
    const calendarOwner = executor
      ? { userId: executor.userId, roleId: executor.roleId }
      : standInOwner
    if (calendarOwner) {
      const target = executor && findWorkbenchDevice(state.devices, executor.deviceId)
      return {
        id: editing?.id,
        version: editing?.version,
        source:
          editing?.source ??
          (executor
            ? target && (isCloudDevice(target) || isRemoteDevice(target))
              ? 'cloud'
              : 'local'
            : draft.source),
        name: draft.name.trim(),
        description: '',
        prompt: draft.prompt.trim(),
        schedule: scheduleFromAutomationDraft(draft),
        timezone: draft.timezone,
        enabled: editing?.enabled ?? true,
        conversationMode: 'independent',
        notificationPolicy: draft.notificationPolicy,
        taskRequest: {
          schemaVersion: 2,
          standInOwner: editing?.taskRequest?.standInOwner ?? calendarOwner,
          standInCalendar:
            editing?.taskRequest?.standInCalendar ??
            (draft.calendarTemplate ? { template: draft.calendarTemplate } : {}),
          deviceId:
            editing?.taskRequest?.deviceId ??
            executor?.deviceId ??
            standInDeviceId ??
            draft.deviceId,
          runtime: getDefaultRuntimeProvider().id,
          message: draft.prompt.trim(),
          title: draft.name.trim(),
        },
        continuationPayload: null,
      }
    }
    const initialGoal = initialGoalFromAutomationDraft(draft)
    if (draft.conversationMode === 'continue_thread' && !draft.continuationAddress) {
      throw new Error(t('todo.automation_target_task_required', '请选择一个可用的已固定任务'))
    }
    if (!draft.deviceId) {
      throw new Error(t('todo.automation_target_required', '请选择设备'))
    }
    const project = draft.conversationMode === 'independent' ? draft.projectTarget : null
    const projectTarget =
      project?.workspacePath &&
      project.projectId == null &&
      project.deviceWorkspaceId == null &&
      !project.runtimeProjectKey
        ? automationProjectTargetForPath(
            state.runtimeWork?.projects ?? [],
            resolveWorkbenchDeviceId(state.devices, draft.deviceId) ?? draft.deviceId,
            project.workspacePath
          )
        : project
    const continuationAddress =
      draft.conversationMode === 'continue_thread' ? draft.continuationAddress : null
    const modelFields = draft.runtime
      ? draft
      : automationModelFields(projectChat.selectedModel, projectChat.selectedModelOptions)
    const runtime = continuationAddress?.runtime ?? modelFields.runtime
    if (!runtime) {
      throw new Error(t('todo.automation_model_required'))
    }
    if (!supportsRuntimeCapability(runtime, 'supportsGoal') && initialGoal) {
      throw new Error(t('todo.automation_goal_provider_unavailable'))
    }
    const savedContinuation = editing ? continuationAddressFromAutomation(editing) : null
    const retainsContinuationModel =
      continuationAddress &&
      automationTaskKey(continuationAddress) === automationTaskKey(savedContinuation) &&
      draft.runtime === runtime
    const executionModel =
      (!continuationAddress || retainsContinuationModel) && modelFields.modelId
        ? {
            modelId: modelFields.modelId,
            modelType: modelFields.modelType as RuntimeTaskCreateRequest['modelType'],
            modelOptions: modelFields.modelOptions,
          }
        : {}
    const taskRequest: RuntimeTaskCreateRequest = {
      schemaVersion: 2,
      ...(editing?.taskRequest?.standInOwner
        ? { standInOwner: editing.taskRequest.standInOwner }
        : {}),
      deviceId: draft.deviceId,
      ...(projectTarget ?? { standaloneChatWorkspace: true }),
      runtime,
      message: draft.prompt.trim(),
      title: draft.name.trim(),
      ...(initialGoal ? { initialGoal } : {}),
      ...executionModel,
    }
    const continuationPayload = continuationAddress
      ? {
          address: continuationAddress,
          message: draft.prompt.trim(),
          ...(initialGoal ? { initialGoal } : {}),
          ...executionModel,
        }
      : null
    return {
      id: editing?.id,
      version: editing?.version,
      source: draft.source,
      name: draft.name.trim(),
      description: '',
      prompt: draft.prompt.trim(),
      schedule: scheduleFromAutomationDraft(draft),
      timezone: draft.timezone,
      enabled: editing?.enabled ?? true,
      conversationMode: draft.conversationMode,
      notificationPolicy: draft.notificationPolicy,
      taskRequest,
      continuationPayload,
    }
  }

  const saveAutomation = async () => {
    if (!automationApi || !draft || ownerUnavailable) return
    if (!draft.name.trim() || !draft.prompt.trim()) {
      setDraftError(t('todo.automation_name_prompt_required', '请填写名称和任务说明'))
      return
    }
    const isCurrent = source.capture()
    if (!isCurrent()) return
    setDraftError(null)
    setSaving(true)
    try {
      const mutation = buildMutation()
      const response = editing
        ? await automationApi.updateAutomation(editing, mutation)
        : await automationApi.createAutomation(mutation)
      if (!isCurrent()) return
      await readSnapshot()
      if (!isCurrent()) return
      if (calendarMode && editing) setRowFocusRequest(editing)
      source.select(calendarMode ? null : response.automation)
      track('automation_action_completed', { action: editing ? 'update' : 'create' })
    } catch (saveError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_save' })
      setDraftError(
        saveError instanceof Error
          ? saveError.message
          : t('todo.automation_save_failed', '保存自动化失败')
      )
    } finally {
      setSaving(false)
    }
  }

  const toggleAutomation = async (automation: Automation) => {
    if (!automationApi) return
    const isCurrent = source.capture(true)
    if (!isCurrent()) return
    try {
      const response = await automationApi.toggleAutomation(automation, !automation.enabled)
      if (!isCurrent()) return
      setEditing(response.automation)
      await readSnapshot()
      track('automation_action_completed', {
        action: response.automation.enabled ? 'enable' : 'disable',
      })
    } catch (toggleError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_toggle' })
      setError(toggleError instanceof Error ? toggleError.message : String(toggleError))
    }
  }

  const runNow = async (automation: Automation) => {
    if (!automationApi) return
    const isCurrent = source.capture(true)
    if (!isCurrent()) return
    setRunning(automation)
    try {
      await automationApi.runAutomationNow(automation)
      if (!isCurrent()) return
      await Promise.all([readSnapshot(), loadRuns(automation, refreshWorkLists)])
      if (!isCurrent()) return
      track('automation_action_completed', { action: 'run' })
    } catch (runError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_run' })
      setError(runError instanceof Error ? runError.message : String(runError))
    } finally {
      if (source.getSnapshot().running === automation) setRunning(null)
    }
  }

  const deleteAutomation = async (automation: Automation) => {
    if (!automationApi) return
    const message = calendarMode
      ? t('standIn.workspace.connection_schedule_delete', { name: automation.name })
      : t('todo.automation_delete_confirm', '删除这个自动化？')
    const isCurrent = source.capture(true)
    if (!(await requestConfirmation(message)) || !isCurrent()) return
    try {
      await automationApi.deleteAutomation(automation)
      if (!isCurrent()) return
      source.select(null)
      const finishCurrent = source.capture(true)
      await readSnapshot()
      if (!finishCurrent()) return
      track('automation_action_completed', { action: 'delete' })
    } catch (deleteError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_delete' })
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError))
    }
  }

  const closeDetail = () =>
    requestLeave(() => {
      if ((standInOwner || scheduleDirectory) && editing) setRowFocusRequest(editing)
      source.select(null)
    })
  useImperativeHandle(ref, () => ({ requestLeave, returnToList: closeDetail }))
  const handleOpenRuntimeTask = async (address: RuntimeTaskAddress) => {
    const isCurrent = source.capture()
    if (!isCurrent()) return
    await openRuntimeTask(address)
    if (isCurrent()) navigateTo(buildRuntimeTaskRoute(address))
  }
  const openRun = useAutomationRunNavigation({
    openRuntimeTask,
    requestLeave,
    onNavigate,
    onError: setError,
  })
  const hasWorkspace = Boolean(
    scheduleDirectory || automations.length || draft || catalog.data?.pending
  )
  const canAddReview =
    standInOwner?.roleId === '@primary' &&
    Boolean(services.standInApi) &&
    !draft &&
    !loading &&
    !listError &&
    !error
  const showReviewTemplate = useMemo(
    () =>
      canAddReview &&
      !automations.some(item => item.taskRequest?.standInCalendar?.template === 'weekly_review'),
    [automations, canAddReview]
  )
  const reviewTemplate = showReviewTemplate ? openReviewTemplate : undefined

  const content = hasWorkspace ? (
    <>
      {(!standInOwner || !draft) && (
        <AutomationListPane
          calendar={Boolean(standInOwner || scheduleDirectory)}
          directory={directory}
          deviceNames={deviceNames}
          directoryIncomplete={directoryIncomplete}
          automations={automations}
          query={query}
          status={statusFilter}
          onFilterChange={setStatusFilter}
          selected={editing}
          rowFocusRequest={rowFocusRequest}
          locale={locale}
          loading={loading}
          pending={catalog.data?.pending}
          error={error}
          detailOpen={Boolean(draft)}
          mobileDetailOpen={isMobile && Boolean(draft)}
          onQueryChange={setQuery}
          onSelect={selectAutomation}
          onCreate={openCreate}
          onReviewTemplate={reviewTemplate}
        />
      )}
      {ownerUnavailable ? (
        <div
          data-testid="automation-detail-status"
          className="p-5 text-sm text-text-secondary"
          role={directoryIncomplete ? 'status' : 'alert'}
        >
          {!directoryIncomplete && t('todo.automation_not_found')}
          <ControlButton
            variant="ghost"
            size="sm"
            data-testid="automation-detail-retry"
            onClick={closeDetail}
          >
            {t('standIn.workspace.schedule_back_to_list')}
          </ControlButton>
        </div>
      ) : draft ? (
        <AutomationDetailWorkspace
          compact={calendarMode}
          inDirectory={Boolean(directory)}
          validationError={
            draftError || (directory || standInOwner ? (operationError ?? runsError) : null)
          }
          draft={draft}
          calendarMode={calendarMode}
          scheduleExecutors={scheduleExecutors}
          scheduleOwnerName={executor?.name ?? scheduleOwnerName}
          scheduleError={
            missingExecutor
              ? t('standIn.workspace.schedule_no_owner')
              : assistantSchedule
                ? listError
                : null
          }
          saveUnavailable={missingExecutor || !automationApi}
          inheritStandIn={calendarMode || Boolean(editing?.taskRequest?.standInOwner)}
          automation={editing}
          runs={runs}
          onOpenRun={openRun}
          locale={locale}
          devices={state.devices}
          projects={state.runtimeWork?.projects ?? []}
          models={projectChat.models}
          currentRuntimeTask={state.currentRuntimeTask}
          runtimeWork={state.runtimeWork}
          localDeviceIds={localDevices.flatMap(getWorkbenchDeviceIds)}
          cloudAvailable={cloudDevices.length > 0}
          saving={saving}
          dirty={dirty}
          running={Boolean(editing && sameSchedule(running, editing))}
          onChange={updateDraft}
          onModelChange={changeModel}
          onSourceChange={changeSource}
          onClose={closeDetail}
          onSave={() => void saveAutomation()}
          onRun={() => editing && void runNow(editing)}
          onToggle={() => editing && void toggleAutomation(editing)}
          onDelete={() => editing && void deleteAutomation(editing)}
        />
      ) : null}
    </>
  ) : (
    <AutomationEmptyState
      calendar={Boolean(standInOwner)}
      assistantSchedule={assistantSchedule}
      loading={loading}
      error={error}
      query={query}
      onQueryChange={setQuery}
      onCreate={openCreate}
      onReviewTemplate={reviewTemplate}
    />
  )
  return (
    <>
      {requestDialogs}
      <div
        className={`relative flex min-h-0 overflow-hidden bg-background text-text-primary ${standInOwner && !draft && (hasWorkspace || !assistantSchedule) ? 'shrink-0' : 'h-full flex-1'}`}
      >
        <ConfirmDialog
          open={pendingNavigation !== null}
          onClose={source.cancelNavigation}
          title={t('standIn.personal.discard_help')}
          description={t('standIn.personal.discard_description')}
          confirmLabel={t('standIn.personal.discard')}
          cancelLabel={t('standIn.personal.keep_editing')}
          confirmTestId="automation-discard"
          destructive
          cancelTestId="automation-keep-editing"
          onConfirm={source.discardChanges}
        />
        {embedded ? (
          <main className="relative flex min-w-0 flex-1 overflow-hidden">{content}</main>
        ) : (
          <WorkbenchRouteLayout
            activeItem="automation"
            mobileMenuTestId="automations-mobile-menu"
            onOpenStandIn={() => requestLeave(() => navigateTo('/stand-in'))}
            onOpenRuntimeTask={handleOpenRuntimeTask}
          >
            <main className="flex min-w-0 flex-1 overflow-hidden">{content}</main>
          </WorkbenchRouteLayout>
        )}
      </div>
    </>
  )
}
