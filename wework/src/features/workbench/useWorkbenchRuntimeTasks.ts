import {
  readRuntimeThreadConversation,
  synchronizeRuntimeConversation,
} from './runtimeConversationSynchronization'
import { useCallback, useRef } from 'react'
import type { Dispatch } from 'react'
import type { ExecutorClient } from '@/api/executorAccess'
import type { StandInExecutorApi } from '@/api/standIn'
import { stripAppBasePath } from '@/config/runtime'
import { useTranslation } from '@/hooks/useTranslation'
import { track } from '@/telemetry/client'
import { buildRuntimeTaskRoute, navigateTo, parseRuntimeTaskRoute } from '@/lib/navigation'
import { runtimeProjectToProject, runtimeProjectUiId } from '@/lib/runtime-project'
import { getErrorMessage } from '@/lib/error-message'
import { reportStandInError } from '@/lib/stand-in-error-message'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type {
  RuntimeTaskSummary,
  ProjectWithTasks,
  RuntimeGoalSetRequest,
  RuntimeTaskAddress,
  RuntimeTaskForkTarget,
  RuntimeTranscriptRequest,
  RuntimeTranscriptSearchResponse,
  RuntimeWorkSearchRequest,
  ModelSelectionConfig,
} from '@/types/api'
import type {
  RuntimePaneTranscript,
  RuntimePaneTranscriptLoadOptions,
  WorkbenchState,
} from '@/types/workbench'
import {
  createRuntimeTaskStreamHandlers,
  runtimeAddressDebug,
  type RuntimeTaskStreamHandlers,
} from './runtimePaneMessages'
import type { WorkbenchAction } from './workbenchReducer'
import {
  findRuntimeTask,
  findRuntimeTaskProjectWork,
  findRuntimeTaskWorkspace,
  getRuntimeTaskRouteKey,
  getRuntimeTaskWorkspacePath,
  isSameRuntimeTaskAddress,
  isSameRuntimeTaskIdentity,
  mergeRuntimeTaskAddresses,
  projectTaskAddresses,
  writeLastProjectId,
} from './workbenchRuntimeHelpers'
import { modelSelectionFromRuntimeHandle } from './runtimeContextUsage'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'
import { isAssistantIssueTaskOrigin } from './useRuntimeTaskPermissions'
import type { WorkbenchServices } from './workbenchServices'
import type {
  ArchiveRuntimeTaskOptions,
  ArchiveRuntimeTaskResult,
  ArchiveRuntimeConversationsResult,
  RefreshWorkLists,
} from './workbenchContextTypes'
import {
  archiveRuntimeConversation,
  beginRuntimeConversationHydration,
  completeRuntimeConversationHydration,
} from './runtimeConversationCache'
import { archiveRuntimeTaskAddresses, findFailedRuntimeTaskArchive } from './runtimeTaskArchive'
import { logRuntimeQueueStage } from './runtimeQueueDiagnostics'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import { projectRuntimePaneTranscript } from './runtimeTaskLifecycle/projection'

interface UseWorkbenchRuntimeTasksOptions {
  ownershipKey: string
  state: WorkbenchState
  dispatch: Dispatch<WorkbenchAction>
  executorClient: ExecutorClient
  services: WorkbenchServices
  lifecycleStore: RuntimeTaskLifecycleStore
  markRuntimeTasksArchived: (addresses: RuntimeTaskAddress[]) => void
  refreshWorkLists: RefreshWorkLists
  setComposerErrorForScope: (scopeKey: string, error: string | null) => void
  getCurrentRuntimeTask(): RuntimeTaskAddress | null
  isHeld(): boolean
  canNavigate?: () => boolean
}

export function useWorkbenchRuntimeTasks({
  ownershipKey,
  state,
  dispatch,
  executorClient,
  services,
  lifecycleStore,
  markRuntimeTasksArchived,
  refreshWorkLists,
  setComposerErrorForScope,
  getCurrentRuntimeTask,
  isHeld,
  canNavigate = () => true,
}: UseWorkbenchRuntimeTasksOptions) {
  const { t } = useTranslation('common')
  const openedRuntimeTaskKeysRef = useRef<Set<string>>(new Set())
  const issuePermissionReads = useRef(new Map<string, ReturnType<StandInExecutorApi['readTask']>>())
  const openGeneration = useRef(0)
  const openRuntimeTaskView = useCallback(
    (
      address: RuntimeTaskAddress,
      project: ProjectWithTasks | null,
      options?: { markOpened?: boolean; navigate?: boolean }
    ) => {
      const reopeningCurrentTask = isSameRuntimeTaskIdentity(getCurrentRuntimeTask(), address)
      const openedAddress = mergeRuntimeTaskAddresses(getCurrentRuntimeTask(), address)
      if (options?.markOpened !== false) {
        openedRuntimeTaskKeysRef.current.add(getRuntimeTaskRouteKey(openedAddress))
      }
      dispatch({
        type: 'runtime_task_opened',
        address: openedAddress,
        project,
      })
      console.info('[Wework] Runtime task view opened', {
        address: runtimeAddressDebug(openedAddress),
        reopeningCurrentTask,
        navigate: options?.navigate === true,
      })
      if (options?.navigate && canNavigate()) {
        navigateTo(buildRuntimeTaskRoute(openedAddress))
      }
    },
    [canNavigate, dispatch, getCurrentRuntimeTask]
  )

  const isCurrentRuntimeTask = useCallback(
    (address: RuntimeTaskAddress) => isSameRuntimeTaskIdentity(getCurrentRuntimeTask(), address),
    [getCurrentRuntimeTask]
  )

  const reconcileCurrentRuntimeTaskAddress = useCallback(
    (previousAddress: RuntimeTaskAddress, address: RuntimeTaskAddress) => {
      dispatch({
        type: 'runtime_task_address_reconciled',
        previousAddress,
        address,
      })
    },
    [dispatch]
  )

  const clearCurrentRuntimeTaskView = useCallback(
    (navigate = true) => {
      openGeneration.current += 1
      dispatch({ type: 'current_task_cleared' })
      if (navigate) navigateTo('/')
    },
    [dispatch]
  )

  const loadRuntimeTranscriptForPane = useCallback(
    async (
      address: RuntimeTaskAddress,
      options: RuntimePaneTranscriptLoadOptions = {}
    ): Promise<RuntimePaneTranscript> => {
      const { threadOnly, isolated, ...requestOptions } = options
      const read = (request: RuntimeTranscriptRequest, readOptions?: { signal?: AbortSignal }) =>
        readOptions
          ? executorClient.runtime.getRuntimeTranscript(request, readOptions)
          : executorClient.runtime.getRuntimeTranscript(request)
      return threadOnly
        ? readRuntimeThreadConversation(read, address, requestOptions)
        : synchronizeRuntimeConversation(read, address, {
            ...requestOptions,
            isolated,
            authorityScope: lifecycleStore.notificationScope,
          })
    },
    [executorClient, lifecycleStore]
  )

  const searchRuntimeTranscriptForPane = useCallback(
    async (
      address: RuntimeTaskAddress,
      query: string
    ): Promise<RuntimeTranscriptSearchResponse> => {
      const startedAt = performance.now()
      try {
        return await executorClient.runtime.searchRuntimeTranscript({
          ...address,
          query,
          limit: 250,
        })
      } catch (error) {
        logRuntimeTaskCreateStage('pane-transcript-search-failed', {
          taskId: address.taskId,
          deviceId: address.deviceId,
          queryLength: query.length,
          elapsedMs: Math.round(performance.now() - startedAt),
          error: getErrorMessage(error, 'Unknown transcript search error'),
        })
        throw error
      }
    },
    [executorClient]
  )

  const subscribeRuntimeTaskStream = useCallback(
    (address: RuntimeTaskAddress, handlers: RuntimeTaskStreamHandlers) =>
      services.chatStream.subscribe(createRuntimeTaskStreamHandlers(address, handlers)),
    [services.chatStream]
  )

  const openRuntimeTask = useCallback(
    async (
      address: RuntimeTaskAddress,
      options?: { fallbackProject?: ProjectWithTasks | null }
    ) => {
      const generation = ++openGeneration.current
      const runtimeProjectWork = findRuntimeTaskProjectWork(state.runtimeWork, address)
      const project = runtimeProjectWork
        ? (state.projects.find(
            item => item.id === runtimeProjectUiId(runtimeProjectWork.project)
          ) ?? runtimeProjectToProject(runtimeProjectWork))
        : (options?.fallbackProject ?? null)
      const listed = findRuntimeTask(state.runtimeWork, address)
      const cached = listed ?? lifecycleStore.getTask(address)?.task
      const userId = state.user?.id
      const listedOrigin = listed?.runtimeHandle?.origin
      const current = getCurrentRuntimeTask()
      const isOwnedListedIssue =
        isAssistantIssueTaskOrigin(listedOrigin) &&
        userId !== undefined &&
        listedOrigin.userId === userId
      const currentPermissions =
        isOwnedListedIssue && isSameRuntimeTaskIdentity(current, address)
          ? current?.runtimeHandle?.taskPermissions
          : undefined
      const needsIssuePermissions =
        isOwnedListedIssue &&
        !listed?.runtimeHandle?.taskPermissions &&
        !address.runtimeHandle?.taskPermissions &&
        !currentPermissions
      const openingAddress =
        currentPermissions && !address.runtimeHandle?.taskPermissions
          ? {
              ...address,
              runtimeHandle: { ...address.runtimeHandle, taskPermissions: currentPermissions },
            }
          : address

      writeLastProjectId(ownershipKey, project?.id ?? null)
      openRuntimeTaskView(
        !listed && cached ? taskAddressWithMetadata(openingAddress, cached) : openingAddress,
        project,
        {
          markOpened: !openedRuntimeTaskKeysRef.current.has(getRuntimeTaskRouteKey(address)),
          navigate: true,
        }
      )
      // Task lists omit inherited Issue permissions. Load them after selecting the conversation.
      if (listed && !needsIssuePermissions) return
      const stillOpening = () => {
        const route = parseRuntimeTaskRoute(
          stripAppBasePath(window.location.pathname),
          window.location.search
        )
        return (
          isHeld() &&
          generation === openGeneration.current &&
          isCurrentRuntimeTask(address) &&
          Boolean(route && isSameRuntimeTaskIdentity(address, route))
        )
      }
      try {
        const api = services.standInApi
        if (listed && !api) return
        const result =
          listed && api
            ? await readIssuePermissions(api, address, userId, issuePermissionReads.current)
            : await api?.readTask(address.deviceId, address.taskId)
        if (!stillOpening()) return
        if (
          !result?.success ||
          !result.task ||
          result.task.taskId !== address.taskId ||
          (address.workspacePath && result.task.workspacePath !== address.workspacePath)
        ) {
          throw new Error(t('workbench.runtime_task_load_failed'))
        }
        const task = result.task
        if (listed) {
          const taskPermissions = task.runtimeHandle?.taskPermissions
          if (!taskPermissions) return
          openRuntimeTaskView(
            {
              ...openingAddress,
              runtimeHandle: { ...openingAddress.runtimeHandle, taskPermissions },
            },
            project
          )
          return
        }
        if (!lifecycleStore.syncRuntimeTask(address, task)) return
        openRuntimeTaskView(taskAddressWithMetadata(address, task), project, { navigate: true })
      } catch (cause) {
        if (!stillOpening()) return
        if (listed) {
          reportStandInError('read_issue_task_permissions', cause, address.deviceId)
          return
        }
        dispatch({ type: 'error_set', error: t('workbench.runtime_task_load_failed') })
      }
    },
    [
      dispatch,
      getCurrentRuntimeTask,
      isCurrentRuntimeTask,
      isHeld,
      lifecycleStore,
      openRuntimeTaskView,
      services.standInApi,
      state.projects,
      state.runtimeWork,
      state.user?.id,
      t,
      ownershipKey,
    ]
  )

  const clearCurrentRuntimeTaskIfArchived = useCallback(
    (addresses: RuntimeTaskAddress[]) => {
      if (!addresses.some(address => isSameRuntimeTaskAddress(getCurrentRuntimeTask(), address))) {
        return
      }
      const activeRoute = parseRuntimeTaskRoute(
        stripAppBasePath(window.location.pathname),
        window.location.search
      )
      const shouldNavigateHome = addresses.some(address =>
        isSameRuntimeTaskAddress(activeRoute, address)
      )
      clearCurrentRuntimeTaskView(shouldNavigateHome)
    },
    [clearCurrentRuntimeTaskView, getCurrentRuntimeTask]
  )

  const archiveRuntimeConversations = useCallback(
    async (
      addresses: RuntimeTaskAddress[],
      fallbackError: string
    ): Promise<ArchiveRuntimeConversationsResult> => {
      const archiveTargets = uniqueRuntimeTaskAddresses(addresses)
      if (archiveTargets.length === 0) return { status: 'archived' }
      const localFailedTargets = archiveTargets.filter(address => {
        const task = findRuntimeTask(state.runtimeWork, address)
        return task?.status === 'failed' && task.optimistic === true
      })
      const persistedTargets = archiveTargets.filter(
        address =>
          !localFailedTargets.some(localAddress => isSameRuntimeTaskAddress(localAddress, address))
      )
      localFailedTargets.forEach(address =>
        logRuntimeQueueStage(address, 'queue-archive-requested', { localOnly: true })
      )
      persistedTargets.forEach(address =>
        logRuntimeQueueStage(address, 'queue-archive-requested', { localOnly: false })
      )
      const archiveResults = await archiveRuntimeTaskAddresses(persistedTargets, address =>
        executorClient.runtime.archiveConversation({ ...address, cleanupWorktree: true })
      )
      localFailedTargets.forEach(address =>
        logRuntimeQueueStage(address, 'queue-archive-result', {
          localOnly: true,
          accepted: true,
          failed: false,
        })
      )
      archiveResults.forEach(result =>
        logRuntimeQueueStage(result.address, 'queue-archive-result', {
          localOnly: false,
          accepted: result.response?.accepted ?? false,
          failed: !result.response,
        })
      )
      const archivedAddresses = [
        ...localFailedTargets,
        ...archiveResults.flatMap(result => (result.response?.accepted ? [result.address] : [])),
      ]
      if (archivedAddresses.length > 0) {
        archivedAddresses.forEach(archiveRuntimeConversation)
        archivedAddresses.forEach(address => logRuntimeQueueStage(address, 'queue-archive-evicted'))
        markRuntimeTasksArchived(archivedAddresses)
        const cleanupFailures = archiveResults.filter(result => result.response?.cleanupError)
        for (const result of cleanupFailures) {
          dispatch({
            type: 'error_set',
            error: t('workbench.archive_runtime_task_remove_failed_detail', {
              message: result.response!.cleanupError!,
            }),
          })
        }
        clearCurrentRuntimeTaskIfArchived(archivedAddresses)
        await refreshWorkLists({ syncCloud: false })
        if (cleanupFailures.length > 0) {
          track('operation_failed', { operation: 'worktree_archive_cleanup' })
        }
      }
      const failedResult = findFailedRuntimeTaskArchive(archiveResults)
      if (!failedResult) {
        track('feature_action_completed', { domain: 'conversation', action: 'archive' })
        return { status: 'archived' }
      }
      track('operation_failed', { operation: 'conversation_archive' })
      dispatch({
        type: 'error_set',
        error:
          failedResult.response?.error ||
          (failedResult.error instanceof Error ? failedResult.error.message : fallbackError),
      })
      return { status: 'failed' }
    },
    [
      clearCurrentRuntimeTaskIfArchived,
      dispatch,
      executorClient,
      markRuntimeTasksArchived,
      refreshWorkLists,
      state.runtimeWork,
      t,
    ]
  )

  const archiveRuntimeTask = useCallback(
    async (
      address: RuntimeTaskAddress,
      options: ArchiveRuntimeTaskOptions = {}
    ): Promise<ArchiveRuntimeTaskResult> => {
      console.debug('[Wework] Runtime archive task start', {
        address: runtimeAddressDebug(address),
        force: Boolean(options.force),
      })
      const result = await archiveRuntimeConversations([address], 'Failed to archive runtime task')
      console.debug('[Wework] Runtime archive task finished', {
        address: runtimeAddressDebug(address),
        status: result.status,
      })
      return result
    },
    [archiveRuntimeConversations]
  )

  const renameRuntimeTask = useCallback(
    async (address: RuntimeTaskAddress, title: string) => {
      const response = await executorClient.runtime.renameRuntimeTask({ address, title })
      if (!response.accepted) {
        throw new Error(response.error || 'Failed to rename runtime task')
      }
      await refreshWorkLists()
    },
    [executorClient, refreshWorkLists]
  )

  const archiveProjectConversations = useCallback(
    async (
      runtimeProjectKey: string,
      options: ArchiveRuntimeTaskOptions = {}
    ): Promise<ArchiveRuntimeConversationsResult> => {
      const addresses = projectTaskAddresses(state.runtimeWork, [runtimeProjectKey])
      console.debug('[Wework] Runtime archive project start', {
        runtimeProjectKey,
        addresses: addresses.map(runtimeAddressDebug),
        force: Boolean(options.force),
      })
      const result = await archiveRuntimeConversations(addresses, 'Failed to archive project')
      console.debug('[Wework] Runtime archive project finished', {
        runtimeProjectKey,
        status: result.status,
        archivedAddresses: addresses.length,
      })
      return result
    },
    [archiveRuntimeConversations, state.runtimeWork]
  )

  const archiveProjectsConversations = useCallback(
    async (
      runtimeProjectKeys: string[],
      options: ArchiveRuntimeTaskOptions = {}
    ): Promise<ArchiveRuntimeConversationsResult> => {
      const uniqueProjectKeys = [...new Set(runtimeProjectKeys.filter(Boolean))]
      if (uniqueProjectKeys.length === 0) return { status: 'archived' }

      const archivedAddresses = projectTaskAddresses(state.runtimeWork, uniqueProjectKeys)
      console.debug('[Wework] Runtime archive projects start', {
        runtimeProjectKeys: uniqueProjectKeys,
        addresses: archivedAddresses.map(runtimeAddressDebug),
        force: Boolean(options.force),
      })
      const result = await archiveRuntimeConversations(
        archivedAddresses,
        'Failed to archive project conversations'
      )
      console.debug('[Wework] Runtime archive projects finished', {
        runtimeProjectKeys: uniqueProjectKeys,
        status: result.status,
        archivedAddresses: archivedAddresses.length,
      })
      return result
    },
    [archiveRuntimeConversations, state.runtimeWork]
  )

  const archiveChatConversations = useCallback(
    async (
      addresses: RuntimeTaskAddress[],
      options: ArchiveRuntimeTaskOptions = {}
    ): Promise<ArchiveRuntimeConversationsResult> => {
      if (addresses.length === 0) return { status: 'archived' }

      console.debug('[Wework] Runtime archive chats start', {
        addresses: addresses.map(runtimeAddressDebug),
        force: Boolean(options.force),
      })
      const result = await archiveRuntimeConversations(
        addresses,
        'Failed to archive chat conversations'
      )
      console.debug('[Wework] Runtime archive chats finished', {
        status: result.status,
        archivedAddresses: addresses.length,
      })
      return result
    },
    [archiveRuntimeConversations]
  )

  const searchRuntimeWork = useCallback(
    async (request: RuntimeWorkSearchRequest) => executorClient.runtime.searchRuntimeWork(request),
    [executorClient]
  )

  const forkCurrentRuntimeTask = useCallback(
    async (
      target: RuntimeTaskForkTarget,
      options: {
        source?: RuntimeTaskAddress
        lastTurnId?: string
        title?: string
        modelSelection?: ModelSelectionConfig | null
      } = {}
    ) => {
      const source = options.source ?? state.currentRuntimeTask
      if (!source) {
        throw new Error('No runtime task is selected')
      }

      const sourceTask = findRuntimeTask(state.runtimeWork, source)
      const sourceWorkspace = findRuntimeTaskWorkspace(state.runtimeWork, source)
      const requestOptions = { ...options }
      delete requestOptions.source
      const response = await executorClient.runtime.forkRuntimeTask({
        source,
        target,
        ...requestOptions,
      })
      if (!response.accepted) {
        throw new Error(response.error || t('workbench.task_fork_failed'))
      }

      if (sourceTask && sourceWorkspace) {
        const now = new Date().toISOString()
        const workspacePath =
          response.target.workspacePath || getRuntimeTaskWorkspacePath(sourceWorkspace, sourceTask)
        const modelSelection =
          options.modelSelection ??
          sourceTask.modelSelection ??
          modelSelectionFromRuntimeHandle(source.runtimeHandle)
        dispatch({
          type: 'runtime_task_optimistic_upserted',
          project: state.currentProject,
          workspace: {
            ...sourceWorkspace,
            deviceId: response.target.deviceId,
            workspacePath,
            tasks: [],
          },
          task: {
            taskId: response.target.taskId,
            workspacePath,
            title: options.title ?? sourceTask.title,
            runtime: response.runtime ?? sourceTask.runtime,
            status: 'active',
            running: false,
            optimistic: true,
            createdAt: now,
            updatedAt: now,
            modelSelection,
          },
        })
      }

      // Creation is committed; subsequent setup errors must not invite another fork.
      const reportSetupError = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.warn('[Wework] Runtime task fork setup failed', {
          taskId: response.target.taskId,
          error: message,
        })
        setComposerErrorForScope(
          getRuntimeTaskChatScopeKey(response.target),
          t('workbench.task_fork_setup_failed', {
            taskId: response.target.taskId,
            error: message,
          })
        )
      }
      if (response.setupError) reportSetupError(response.setupError)
      try {
        if (response.transcript) {
          const forkedTranscript = projectRuntimePaneTranscript(response.transcript)
          const hydrationToken = beginRuntimeConversationHydration(response.target)
          completeRuntimeConversationHydration(
            response.target,
            hydrationToken,
            forkedTranscript.turns
          )
          lifecycleStore.syncTranscript(response.target, forkedTranscript)
        }
      } catch (error) {
        reportSetupError(error)
      }
      try {
        await openRuntimeTask(response.target, { fallbackProject: state.currentProject })
        await refreshWorkLists()
      } catch (error) {
        reportSetupError(error)
      }
    },
    [
      dispatch,
      executorClient,
      lifecycleStore,
      openRuntimeTask,
      refreshWorkLists,
      setComposerErrorForScope,
      state.currentProject,
      state.currentRuntimeTask,
      state.runtimeWork,
      t,
    ]
  )

  const getRuntimeGoal = useCallback(
    async (address: RuntimeTaskAddress) => executorClient.runtime.getRuntimeGoal({ address }),
    [executorClient]
  )

  const setRuntimeGoal = useCallback(
    async (request: RuntimeGoalSetRequest) => {
      const response = await executorClient.runtime.setRuntimeGoal(request)
      if (!response.accepted) {
        dispatch({
          type: 'error_set',
          error: response.error || t('workbench.goal_set_failed', 'Failed to set goal'),
        })
      }
      return response
    },
    [dispatch, executorClient, t]
  )

  const clearRuntimeGoal = useCallback(
    async (address: RuntimeTaskAddress) => {
      const response = await executorClient.runtime.clearRuntimeGoal({ address })
      if (!response.accepted) {
        dispatch({
          type: 'error_set',
          error: response.error || t('workbench.goal_clear_failed', 'Failed to delete goal'),
        })
      }
      return response
    },
    [dispatch, executorClient, t]
  )

  return {
    openRuntimeTaskView,
    isCurrentRuntimeTask,
    reconcileCurrentRuntimeTaskAddress,
    clearCurrentRuntimeTaskView,
    loadRuntimeTranscriptForPane,
    searchRuntimeTranscriptForPane,
    subscribeRuntimeTaskStream,
    openRuntimeTask,
    renameRuntimeTask,
    archiveRuntimeTask,
    archiveProjectConversations,
    archiveProjectsConversations,
    archiveChatConversations,
    searchRuntimeWork,
    forkCurrentRuntimeTask,
    getRuntimeGoal,
    setRuntimeGoal,
    clearRuntimeGoal,
  }
}

function readIssuePermissions(
  api: StandInExecutorApi,
  address: RuntimeTaskAddress,
  userId: number | undefined,
  requests: Map<string, ReturnType<StandInExecutorApi['readTask']>>
) {
  const key = JSON.stringify([userId, address.deviceId, address.taskId])
  const pending = requests.get(key)
  if (pending) return pending
  const request = api
    .readTask(address.deviceId, address.taskId, { issuePermissionsOnly: true })
    .finally(() => requests.delete(key))
  requests.set(key, request)
  return request
}

function taskAddressWithMetadata(
  address: RuntimeTaskAddress,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    ...address,
    runtime: address.runtime ?? task.runtime,
    threadId: address.threadId ?? task.threadId,
    workspacePath: address.workspacePath ?? task.workspacePath,
    workspaceKind: address.workspaceKind ?? task.workspaceKind,
    worktreeId: address.worktreeId ?? task.worktreeId,
    runtimeHandle: task.runtimeHandle ?? address.runtimeHandle,
  }
}

function uniqueRuntimeTaskAddresses(addresses: RuntimeTaskAddress[]): RuntimeTaskAddress[] {
  const uniqueAddresses = new Map(
    addresses.map(address => [getRuntimeTaskRouteKey(address), address])
  )
  return [...uniqueAddresses.values()]
}

export type WorkbenchRuntimeTasks = ReturnType<typeof useWorkbenchRuntimeTasks>
