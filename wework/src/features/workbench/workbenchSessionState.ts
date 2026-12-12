import { getDesktopE2EInjectedConfig } from '@/e2e/runtime-config'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import type { SetStateAction } from 'react'
import type {
  LocalDeviceApp,
  ProjectExecutionMode,
  RuntimeContextUsage,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  User,
  UserPreferences,
} from '@/types/api'
import type { RuntimeProjectSyncTarget } from '@/lib/runtime-project-identity'
import {
  runtimeConversationKey,
  syncRuntimeConversationDeviceAliases,
} from './runtimeConversationCache'
import { isNewerRuntimeTaskSnapshotRevision } from './runtimeTaskLifecycle/projection'
import {
  createRuntimeTaskLifecycleOwnershipView,
  type RuntimeTaskLifecycleSnapshot,
  type RuntimeTaskLifecycleStore,
} from './runtimeTaskLifecycle'
import {
  findProjectMetadataDeviceWorkspace,
  resolveComposerProjectPluginNames,
} from './workbenchRuntimeHelpers'
import {
  getProjectWorkPreferenceKey,
  readProjectWorkPreference,
  resolveProjectWorkPreferenceScope,
} from './projectWorkPreferences'
import { initialWorkbenchState, workbenchReducer, type WorkbenchAction } from './workbenchReducer'

export interface RemoteProjectSyncAttempt {
  signature: string
  queued: boolean
  activationRevision: number
}

export interface WorkbenchSessionStateOptions {
  initialStandaloneChatKey?: number
  onStandaloneChatKeyChange?: (value: number) => void
}

/** The reducer and scoped draft choices are the canonical state of one Workbench owner. */
export function createWorkbenchSessionState(
  identity: User,
  sharedLifecycleStore: RuntimeTaskLifecycleStore,
  initialLifecycleEnabled: boolean,
  options: WorkbenchSessionStateOptions = {}
) {
  let alive = true
  let lifecycleEnabled = initialLifecycleEnabled
  const initialState = workbenchReducer(initialWorkbenchState, {
    type: 'user_updated',
    user: identity,
  })
  let snapshot = {
    state: {
      ...initialState,
      standaloneChatKey: options.initialStandaloneChatKey ?? initialState.standaloneChatKey,
    },
    contextUsageByRuntimeTask: {} as Record<string, RuntimeContextUsage>,
    projectExecutionMode: 'current_workspace' as ProjectExecutionMode,
    projectWorktreeBranch: null as string | null,
  }
  let renderSnapshot = {
    state: snapshot.state,
    currentContextUsage: undefined as RuntimeContextUsage | undefined,
    projectExecutionMode: snapshot.projectExecutionMode,
    projectWorktreeBranch: snapshot.projectWorktreeBranch,
  }
  const getRenderSnapshot = () => {
    const { state, contextUsageByRuntimeTask, projectExecutionMode, projectWorktreeBranch } =
      snapshot
    const currentContextUsage = state.currentRuntimeTask
      ? contextUsageByRuntimeTask[runtimeConversationKey(state.currentRuntimeTask)]
      : undefined
    if (
      state !== renderSnapshot.state ||
      currentContextUsage !== renderSnapshot.currentContextUsage ||
      projectExecutionMode !== renderSnapshot.projectExecutionMode ||
      projectWorktreeBranch !== renderSnapshot.projectWorktreeBranch
    ) {
      renderSnapshot = { state, currentContextUsage, projectExecutionMode, projectWorktreeBranch }
    }
    return renderSnapshot
  }
  const listeners = new Set<() => void>()
  const lifecycleStore = createRuntimeTaskLifecycleOwnershipView(
    sharedLifecycleStore,
    () => alive && lifecycleEnabled
  )
  const publish = () => {
    for (const listener of listeners) listener()
  }
  const preferenceScope = () => {
    const state = snapshot.state
    if (!state.currentProject) return null
    return resolveProjectWorkPreferenceScope(
      state.currentProject,
      findProjectMetadataDeviceWorkspace(
        state.runtimeWork,
        state.currentProject.id,
        state.selectedDeviceWorkspaceId
      )
    )
  }
  const syncLifecycle = (
    previous: typeof snapshot.state | null,
    receivedRuntimeWork = false,
    inventoryOnly = false
  ) => {
    const state = snapshot.state
    if (!previous || previous.devices !== state.devices) {
      syncRuntimeConversationDeviceAliases(state.devices)
      lifecycleStore.syncDevices(state.devices)
    }
    if (
      receivedRuntimeWork ||
      (!inventoryOnly && (!previous || previous.runtimeWork !== state.runtimeWork))
    ) {
      lifecycleStore.syncRuntimeWork(state.runtimeWork)
    }
    if (!previous || previous.currentRuntimeTask !== state.currentRuntimeTask)
      lifecycleStore.setCurrentTask(state.currentRuntimeTask)
  }
  const dispatch = (action: WorkbenchAction) => {
    if (!alive) return
    const previous = snapshot.state
    if (
      action.type === 'user_preferences_updated' &&
      previous.user?.preferences === action.preferences
    )
      return
    // The point snapshot and supervisor stream already publish executor facts to lifecycle.
    const inventoryOnly =
      action.type === 'runtime_task_snapshot_updated' ||
      action.type === 'runtime_task_supervisor_updated'
    const previousPreferenceKey = inventoryOnly
      ? undefined
      : getProjectWorkPreferenceKey(preferenceScope())
    const state = workbenchReducer(previous, action)
    const receivedRuntimeWork =
      action.type === 'runtime_work_refreshed' ||
      (action.type === 'lists_refreshed' && action.runtimeWork !== undefined)
    if (state === previous) {
      // A fresh executor snapshot can settle an optimistic lifecycle transition.
      if (receivedRuntimeWork) syncLifecycle(previous, true)
      return
    }
    if (state.standaloneChatKey !== previous.standaloneChatKey)
      options.onStandaloneChatKeyChange?.(state.standaloneChatKey)
    snapshot = { ...snapshot, state }
    const userPreferencesChanged = previous.user?.preferences !== state.user?.preferences
    const nextPreferenceScope = inventoryOnly ? undefined : preferenceScope()
    if (
      nextPreferenceScope &&
      (userPreferencesChanged ||
        previousPreferenceKey !== getProjectWorkPreferenceKey(nextPreferenceScope))
    ) {
      const preference = readProjectWorkPreference(
        state.user?.preferences ?? identity.preferences,
        nextPreferenceScope
      ).preference
      if (snapshot.projectWorktreeBranch && !preference.worktreeBranch) {
        const config = getDesktopE2EInjectedConfig()
        if (config.controlUrl && !config.disabled) {
          logRuntimeTaskCreateStage('workbench-worktree-branch-cleared', {
            action: action.type,
            preferenceScopeChanged:
              previousPreferenceKey !== getProjectWorkPreferenceKey(nextPreferenceScope),
            userPreferencesChanged,
            executionMode: preference.executionMode,
          })
        }
      }
      snapshot = {
        ...snapshot,
        projectExecutionMode: preference.executionMode,
        projectWorktreeBranch: preference.worktreeBranch,
      }
    }
    syncLifecycle(previous, receivedRuntimeWork, inventoryOnly)
    publish()
  }
  const applyRuntimeTaskSnapshot = (
    address: RuntimeTaskAddress,
    task: RuntimeTaskSummary,
    expectedLifecycle: RuntimeTaskLifecycleSnapshot | null
  ) => {
    const current = lifecycleStore.getTask(address)
    if (
      isNewerRuntimeTaskSnapshotRevision(current?.task?.snapshotRevision, task.snapshotRevision)
    ) {
      return false
    }
    const updatedTask = { ...current?.task, ...task }
    const updatedAddress = {
      ...address,
      runtime: updatedTask.runtime ?? address.runtime,
      threadId: updatedTask.threadId ?? address.threadId,
      workspacePath:
        updatedTask.workspacePath || address.workspacePath || current?.address.workspacePath,
      runtimeHandle: updatedTask.runtimeHandle ?? address.runtimeHandle,
    }
    if (!lifecycleStore.syncRuntimeTask(updatedAddress, updatedTask, expectedLifecycle))
      return false

    dispatch({ type: 'runtime_task_snapshot_updated', address, task })
    return true
  }
  const resources = {
    runtimeTaskSettleSyncGenerationRef: { current: new Map<string, number>() },
    runtimeTaskSettleSyncGenerationCounterRef: { current: 0 },
    runtimeTaskSettleSyncActiveRef: {
      get current() {
        return alive && lifecycleEnabled
      },
    },
    remoteProjectSyncSignatureRef: { current: '' },
    remoteProjectSyncRevisionRef: { current: 0 },
    remoteProjectSyncAttemptRef: { current: null as RemoteProjectSyncAttempt | null },
    remoteProjectSyncActivationRevisionRef: { current: 0 },
    removedRemoteProjectsRef: { current: [] as RuntimeProjectSyncTarget[] },
    remoteProjectMutationQueueRef: { current: Promise.resolve() },
    projectWorkPreferenceMutationQueueRef: { current: Promise.resolve() },
    modelSelectionMutationQueueRef: { current: Promise.resolve() },
    projectActivationSignatureRef: { current: '' },
    lastProjectRestoreAttemptedRef: { current: false },
    projectSelectionStartedRef: { current: false },
    localAppsInflightRef: { current: null as Promise<LocalDeviceApp[]> | null },
    localAppsLoadGenerationRef: { current: 0 },
    localAppsRefreshTimerRef: { current: null as number | null },
    localAppsRefreshObservationRef: { current: null as (() => void) | null },
    localAppsRequestedRef: { current: false },
    activeProjectWorkPreferenceKeyRef: {
      get current() {
        return getProjectWorkPreferenceKey(preferenceScope())
      },
    },
    latestUserPreferencesRef: {
      get current(): UserPreferences | null | undefined {
        return snapshot.state.user?.preferences ?? identity.preferences
      },
      set current(preferences: UserPreferences | null | undefined) {
        if (preferences) dispatch({ type: 'user_preferences_updated', preferences })
      },
    },
    sidebarDevicesRef: {
      get current() {
        return snapshot.state.devices
      },
    },
    projectPluginNamesRef: {
      get current() {
        const state = snapshot.state
        const names = resolveComposerProjectPluginNames(
          state.runtimeWork,
          state.currentProject?.id,
          state.currentRuntimeTask
        )
        return names === null ? null : new Set(names)
      },
    },
  }
  return {
    lifecycleStore,
    resources,
    getSnapshot: () => snapshot,
    getRenderSnapshot,
    getCurrentRuntimeTask: () => snapshot.state.currentRuntimeTask,
    applyRuntimeTaskSnapshot,
    dispatch,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    isAlive: () => alive,
    canSyncLifecycle: () => alive && lifecycleEnabled,
    setLifecycleEnabled(enabled: boolean) {
      if (lifecycleEnabled === enabled) return
      lifecycleEnabled = enabled
      if (enabled) syncLifecycle(null)
    },
    setContextUsageByRuntimeTask(value: SetStateAction<Record<string, RuntimeContextUsage>>) {
      if (!alive) return
      const next = typeof value === 'function' ? value(snapshot.contextUsageByRuntimeTask) : value
      if (next === snapshot.contextUsageByRuntimeTask) return
      snapshot = { ...snapshot, contextUsageByRuntimeTask: next }
      publish()
    },
    setProjectExecutionMode(value: SetStateAction<string>) {
      if (!alive || snapshot.state.currentRuntimeTask) return
      const next = typeof value === 'function' ? value(snapshot.projectExecutionMode) : value
      const projectExecutionMode = next === 'git_worktree' ? 'git_worktree' : 'current_workspace'
      if (projectExecutionMode === snapshot.projectExecutionMode) return
      snapshot = { ...snapshot, projectExecutionMode }
      publish()
    },
    setProjectWorktreeBranchState(value: SetStateAction<string | null>) {
      const activeRuntimeTask = Boolean(snapshot.state.currentRuntimeTask)
      const config = getDesktopE2EInjectedConfig()
      if (config.controlUrl && !config.disabled) {
        logRuntimeTaskCreateStage('workbench-worktree-branch-selection', {
          activeRuntimeTask,
          sessionActive: alive,
          requestedRefPresent: typeof value === 'string' && Boolean(value),
        })
      }
      if (!alive || activeRuntimeTask) return
      const next = typeof value === 'function' ? value(snapshot.projectWorktreeBranch) : value
      if (next === snapshot.projectWorktreeBranch) return
      snapshot = { ...snapshot, projectWorktreeBranch: next }
      publish()
    },
    activate() {
      alive = true
      syncLifecycle(null)
    },
    dispose() {
      alive = false
      resources.runtimeTaskSettleSyncGenerationRef.current.clear()
      resources.localAppsLoadGenerationRef.current += 1
      resources.localAppsInflightRef.current = null
      if (resources.localAppsRefreshTimerRef.current !== null)
        window.clearTimeout(resources.localAppsRefreshTimerRef.current)
      resources.localAppsRefreshTimerRef.current = null
      resources.localAppsRefreshObservationRef.current?.()
      resources.localAppsRefreshObservationRef.current = null
    },
  }
}
export type WorkbenchSessionState = ReturnType<typeof createWorkbenchSessionState>
