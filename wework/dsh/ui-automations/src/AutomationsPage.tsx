import { getDefaultRuntimeProvider, supportsRuntimeCapability } from '@/providers'
import type { AutomationPageProps } from './contract'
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

import { AutomationEmptyState, AutomationListPane, type StatusFilter } from './AutomationListPane'
import { useAutomationRunNavigation } from './useAutomationRunNavigation'

const EMPTY_AUTOMATIONS: Automation[] = []
const EMPTY_AUTOMATION_RUNS: AutomationRun[] = []

export function AutomationsPage({
  embedded = false,
  active = true,
  scheduleDirectory,
  standInOwner,
  standInDeviceId,
  initialAutomationId,
  initialSchedule,
  scheduleOwnerName,
  detailOnly = false,
  onClose,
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
  const ownerUserId = standInOwner?.userId
  const ownerRoleId = standInOwner?.roleId
  const assistantSchedule = Boolean(
    standInOwner && !detailOnly && (scheduleOwnerName || initialSchedule)
  )
  const automationApi = services.automationApi
  const ownerKey = JSON.stringify([
    state.user?.id,
    ownerUserId,
    scheduleDirectory?.userId,
    ownerRoleId,
    standInDeviceId,
    initialAutomationId,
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
      userId: ownerUserId,
      directoryUserId: scheduleDirectory?.userId,
      roleId: ownerRoleId,
      deviceId: standInDeviceId,
      initialAutomationId,
    })
    if (schedule && standInOwner && standInDeviceId) {
      source.resolveInitialSelection()
      source.setDraft(createDraft({ prompt: schedule.prompt }))
      source.setDirty(Boolean(schedule.prompt.trim()))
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
    selectedAutomationId,
    editing,
    draft,
    saving,
    dirty,
    pendingNavigation,
    runningId,
    error: operationError,
    draftError,
    dismissedReadErrors,
  } = useSyncExternalStore(subscribeDraft, source.getSnapshot, source.getSnapshot)
  const {
    setSelectedAutomationId,
    setEditing,
    setDraft,
    setSaving,
    setDirty,
    setPendingNavigation,
    setRunningId,
    setError,
    setDraftError,
    requestLeave,
    loadAutomations,
    loadRuns,
  } = source
  const catalog = useSyncExternalStore(
    active ? source.subscribeCatalog : subscribeIdleResource,
    source.catalog.getSnapshot,
    source.catalog.getSnapshot
  )
  const scheduleTarget = useCallback(
    (automation: Automation) => {
      const request = automation.taskRequest
      const identity = request?.standInOwner
      if (
        !request ||
        !scheduleDirectory ||
        !identity ||
        identity.userId !== scheduleDirectory.userId ||
        !request.deviceId
      )
        return
      return scheduleDirectory.members.get(JSON.stringify([identity.roleId, request.deviceId]))
    },
    [scheduleDirectory]
  )
  const automations = useMemo(() => {
    const items = catalog.data ?? EMPTY_AUTOMATIONS
    return scheduleDirectory
      ? items.filter(item => !item.taskRequest?.standInCalendar || scheduleTarget(item))
      : items
  }, [catalog.data, scheduleDirectory, scheduleTarget])
  const executorKey = draft?.scheduleExecutor
  const creatingInDirectory = !!executorKey && !editing
  const executor =
    executorKey && executorKey !== 'task' ? scheduleDirectory?.members.get(executorKey) : undefined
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
  const runRead = source.runsFor(selectedAutomationId)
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
  const listError = !automationApi
    ? t('todo.automations_unavailable', '当前运行环境不支持自动化')
    : catalog.status === 'error' && !dismissedReadErrors.includes(catalog.error)
      ? catalog.error instanceof Error
        ? catalog.error.message
        : t('todo.automations_load_failed', '自动化加载失败')
      : null
  const runsError =
    runSnapshot.status === 'error' && !dismissedReadErrors.includes(runSnapshot.error)
      ? runSnapshot.error instanceof Error
        ? runSnapshot.error.message
        : t('todo.automation_runs_load_failed', '运行记录加载失败')
      : null
  const error = operationError ?? listError ?? runsError
  const [query, setQuery] = useState('')
  const [rowFocusRequest, setRowFocusRequest] = useState<{ id: string }>()
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const locale = i18n.language
  useDOMEvent(
    'window',
    WORKBENCH_AUTOMATIONS_CHANGED_EVENT,
    () => {
      void loadAutomations()
    },
    { enabled: active }
  )

  const cloudDevices = useMemo(
    () => state.devices.filter(device => isCloudDevice(device) || isRemoteDevice(device)),
    [state.devices]
  )
  const filteredAutomations = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    return automations.filter(automation => {
      const matchesFilter =
        statusFilter === 'all' ||
        (statusFilter === 'active' ? automation.enabled : !automation.enabled)
      const matchesQuery =
        !normalized ||
        `${automation.name} ${automation.description} ${automation.prompt}`
          .toLowerCase()
          .includes(normalized)
      return matchesFilter && matchesQuery
    })
  }, [automations, query, statusFilter])

  const openCreate = (template?: Partial<AutomationDraft>) =>
    requestLeave(() => {
      setRowFocusRequest(undefined)
      const nextDraft = createDraft(template)
      if (scheduleDirectory) nextDraft.scheduleExecutor = scheduleDirectory.preferred ?? 'task'
      source.resolveInitialSelection()
      setSelectedAutomationId(null)
      setEditing(null)
      setDraft(nextDraft)
      setDirty((!assistantSchedule && !scheduleDirectory) || Boolean(template))
    })

  const openReviewTemplate = async () => {
    if (!standInOwner || !standInDeviceId || !services.standInApi) return
    const existing = automations.find(
      item => item.taskRequest?.standInCalendar?.template === 'weekly_review'
    )
    if (existing) {
      selectAutomation(existing)
      return
    }
    const isCurrent = source.capture(true)
    try {
      const { reviewTemplate } = await services.standInApi.onboarding(
        standInOwner.userId,
        standInDeviceId,
        locale
      )
      if (!isCurrent()) return
      const template = automationDraftFromAutomation({ ...reviewTemplate, source: 'local' })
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

  const selectAutomation = (automation: Automation) =>
    requestLeave(() => {
      setRowFocusRequest(undefined)
      source.resolveInitialSelection()
      if (scheduleDirectory && automation.taskRequest?.standInCalendar) {
        const target = scheduleTarget(automation)
        if (target) scheduleDirectory.open(automation.id, target)
        return
      }
      setSelectedAutomationId(automation.id)
      setEditing(automation)
      setDraft(automationDraftFromAutomation(automation))
      setDirty(false)
    })

  const updateDraft = <K extends keyof AutomationDraft>(key: K, value: AutomationDraft[K]) => {
    if (key === 'name' || key === 'prompt' || key === 'scheduleExecutor') setDraftError(null)
    setDraft(current => (current ? { ...current, [key]: value } : current))
    setDirty(true)
  }

  const changeSource = (source: AutomationSource) => {
    if (!draft || editing) return
    const devices = source === 'cloud' ? cloudDevices : localDevices
    const deviceId = devices.find(canUseForProjectCreation)?.device_id ?? ''
    setDraft(current =>
      current
        ? {
            ...current,
            source,
            deviceId,
            projectTarget: defaultProjectTargetForDevice(deviceId),
            conversationMode: 'independent',
          }
        : current
    )
    setDirty(true)
  }

  const changeModel = (model: (typeof projectChat.models)[number] | null) => {
    if (!draft) return
    const reasoningEffort = draft.modelOptions.reasoningEffort ?? 'medium'
    const modelFields = automationModelFields(model, model ? { reasoningEffort } : {})
    setDraft(current => (current ? { ...current, ...modelFields } : current))
    setDirty(true)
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
        source: executor
          ? target && (isCloudDevice(target) || isRemoteDevice(target))
            ? 'cloud'
            : 'local'
          : draft.source,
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
          standInCalendar: draft.calendarTemplate ? { template: draft.calendarTemplate } : {},
          deviceId: executor?.deviceId ?? standInDeviceId ?? draft.deviceId,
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
    if (!automationApi || !draft) return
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
        ? await automationApi.updateAutomation(editing.id, mutation)
        : await automationApi.createAutomation(mutation)
      if (!isCurrent()) return
      setSelectedAutomationId(response.automation.id)
      setEditing(response.automation)
      setDraft(automationDraftFromAutomation(response.automation))
      setDirty(false)
      await loadAutomations()
      if (!isCurrent()) return
      if (detailOnly) {
        onClose?.()
      } else if (standInOwner || executor) {
        if (editing) setRowFocusRequest({ id: response.automation.id })
        setSelectedAutomationId(null)
        setEditing(null)
        setDraft(null)
      }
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
      const response = await automationApi.toggleAutomation(automation.id, !automation.enabled)
      if (!isCurrent()) return
      setEditing(response.automation)
      await loadAutomations()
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
    setRunningId(automation.id)
    try {
      await automationApi.runAutomationNow(automation.id)
      if (!isCurrent()) return
      await Promise.all([loadAutomations(), loadRuns(automation.id, refreshWorkLists)])
      if (!isCurrent()) return
      setSelectedAutomationId(automation.id)
      track('automation_action_completed', { action: 'run' })
    } catch (runError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_run' })
      setError(runError instanceof Error ? runError.message : String(runError))
    } finally {
      setRunningId(null)
    }
  }

  const deleteAutomation = async (automation: Automation) => {
    if (!automationApi) return
    const message = standInOwner
      ? t('standIn.workspace.connection_schedule_delete', { name: automation.name })
      : t('todo.automation_delete_confirm', '删除这个自动化？')
    if (!(await requestConfirmation(message))) return
    const isCurrent = source.capture(true)
    if (!isCurrent()) return
    try {
      await automationApi.deleteAutomation(automation.id)
      if (!isCurrent()) return
      setSelectedAutomationId(null)
      setEditing(null)
      setDraft(null)
      setDirty(false)
      const finishCurrent = source.capture(true)
      await loadAutomations()
      if (!finishCurrent()) return
      if (detailOnly) onClose?.()
      track('automation_action_completed', { action: 'delete' })
    } catch (deleteError) {
      if (!isCurrent()) return
      track('operation_failed', { operation: 'automation_delete' })
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError))
    }
  }

  const closeDetail = () =>
    requestLeave(() => {
      if (detailOnly) {
        onClose?.()
        return
      }
      if (standInOwner && editing) setRowFocusRequest({ id: editing.id })
      source.resolveInitialSelection()
      setDraftError(null)
      setSelectedAutomationId(null)
      setEditing(null)
      setDraft(null)
      setDirty(false)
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
  const hasWorkspace =
    Boolean(scheduleDirectory) ||
    automations.length > 0 ||
    Boolean(draft) ||
    catalog.status === 'error'

  const content =
    detailOnly && !draft ? (
      <div
        data-testid="automation-detail-status"
        className="p-4 text-sm text-text-secondary"
        role={loading ? 'status' : 'alert'}
      >
        {loading ? t('standIn.loading') : error || t('todo.automation_not_found')}
        {!loading && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="automation-detail-retry"
            onClick={() => void loadAutomations()}
            className="ml-2 min-h-8 underline"
          >
            {t('standIn.reload')}
          </ControlButton>
        )}
      </div>
    ) : hasWorkspace ? (
      <>
        {!detailOnly && !creatingInDirectory && (!standInOwner || !draft) && (
          <AutomationListPane
            calendar={Boolean(standInOwner || scheduleDirectory)}
            suggestSchedules={Boolean(scheduleDirectory)}
            automations={filteredAutomations}
            allAutomations={automations}
            query={query}
            statusFilter={statusFilter}
            selectedAutomationId={selectedAutomationId}
            rowFocusRequest={rowFocusRequest}
            locale={locale}
            loading={loading}
            error={error}
            detailOpen={Boolean(draft)}
            mobileDetailOpen={isMobile && Boolean(draft)}
            onQueryChange={setQuery}
            onFilterChange={setStatusFilter}
            ownerLabel={
              scheduleDirectory
                ? item =>
                    scheduleTarget(item)?.name ??
                    t(
                      item.taskRequest?.standInOwner
                        ? 'standIn.workspace.schedule_unavailable'
                        : 'standIn.workspace.schedule_custom_task'
                    )
                : undefined
            }
            onSelect={selectAutomation}
            onCreate={openCreate}
            onReviewTemplate={
              standInOwner?.roleId === '@primary' &&
              services.standInApi &&
              !loading &&
              !error &&
              !automations.some(
                item => item.taskRequest?.standInCalendar?.template === 'weekly_review'
              )
                ? () => void openReviewTemplate()
                : undefined
            }
            onClearError={() => setError(null)}
          />
        )}
        {draft ? (
          <AutomationDetailWorkspace
            dialogMode={detailOnly}
            compact={calendarMode}
            validationError={draftError || (detailOnly ? error : null)}
            draft={draft}
            calendarMode={calendarMode}
            scheduleExecutors={scheduleExecutors}
            scheduleOwnerName={standInOwner ? scheduleOwnerName : undefined}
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
            running={Boolean(editing && runningId === editing.id)}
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
        onReviewTemplate={
          standInOwner?.roleId === '@primary' && services.standInApi && !loading && !error
            ? () => void openReviewTemplate()
            : undefined
        }
        onClearError={() => setError(null)}
      />
    )
  return (
    <>
      {' '}
      {requestDialogs}{' '}
      <div
        className={`relative flex min-h-0 overflow-hidden bg-background text-text-primary ${standInOwner && !draft && (hasWorkspace || !assistantSchedule) ? 'shrink-0' : 'h-full flex-1'}`}
      >
        <ConfirmDialog
          open={pendingNavigation !== null}
          onClose={() => setPendingNavigation(null)}
          title={t('standIn.personal.discard_help')}
          description={t('standIn.personal.discard_description')}
          confirmLabel={t('standIn.personal.discard')}
          cancelLabel={t('standIn.personal.keep_editing')}
          confirmTestId="automation-discard"
          destructive
          cancelTestId="automation-keep-editing"
          onConfirm={() => {
            const action = pendingNavigation
            setPendingNavigation(null)
            setDraftError(null)
            setDirty(false)
            setDraft(editing ? automationDraftFromAutomation(editing) : null)
            if (!editing) setSelectedAutomationId(null)
            action?.()
          }}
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
