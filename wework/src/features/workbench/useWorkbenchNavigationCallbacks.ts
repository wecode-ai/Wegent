import { workbenchCloudProjectPendingBindings } from '@/components/layout/workbenchCloudProjectPendingBindings'
import { getWorkbenchPaneKey } from '@/components/layout/workbenchPaneIdentity'
import { isPopoutWindowRuntime } from '@/appWindowIdentity'
import type { ExecutorClient } from '@/api/executorAccess'
import type { DeviceInfo, ModelOptions, UnifiedModel } from '@/types/api'
import type { RefreshWorkLists, WorkbenchSelectionOptions } from './workbenchContextTypes'
import {
  findFirstSelectableProject,
  getModelSelectionScopeKey,
  getProjectChatScopeKey,
  hasBlankComposerContent,
} from './workbenchProviderHelpers'
// Keep memoized callbacks in independent scopes so they cannot retain prior provider renders.
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import {
  assertLocalRuntimeSidebarIdentity,
  getLocalRuntimeSourceIdentity,
  type LocalRuntimeSidebarIdentity,
} from '@/lib/local-runtime-sidebar-identity'
import { navigateTo } from '@/lib/navigation'
import {
  normalizeRuntimeWorkspacePath,
  runtimeProjectToProject,
  runtimeProjectUiId,
} from '@/lib/runtime-project'
import {
  runtimeProjectSyncTargetKey,
  type RuntimeProjectSyncTarget,
} from '@/lib/runtime-project-identity'
import { getRuntimeRemoteProjectRegistrations } from '@/lib/runtime-project-state'
import {
  createWorkbenchDeviceResolver,
  resolveLocalWorkbenchDeviceId,
} from '@/lib/workbench-device'
import {
  requestNewChatComposerFocus,
  requestWorkbenchNewChat,
  type NewWorkbenchChatOptions,
} from '@/lib/workbenchComposerFocus'
import type { RuntimeTaskAddress, RuntimeWorkListResponse, User } from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'
import type { ActionDispatch, RefObject } from 'react'
import { useCallback } from 'react'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import type { ScopedDraftStore } from './scopedDraftStore'
import type { useWorkbenchAttachments } from './useWorkbenchAttachments'
import type { WorkbenchAction } from './workbenchReducer'
import type { WorkbenchServices } from './workbenchServices'
import {
  findProjectDeviceWorkspace,
  findSelectableProject,
  getDefaultProjectDeviceWorkspaceId,
  getRememberedStandaloneDeviceId,
  ordinaryStandaloneDeviceId,
  writeLastProjectId,
} from './workbenchRuntimeHelpers'
import {
  queueWorkbenchWorkspaceLaunch,
  type WorkbenchWorkspaceLaunchOptions,
} from './workspaceLaunchRequest'
export function useMarkRuntimeTasksArchived({
  sharedLifecycleStore,
  markRuntimeTasksArchivedInView,
  userId,
  services,
}: {
  sharedLifecycleStore: RuntimeTaskLifecycleStore
  userId: number
  services: WorkbenchServices
  markRuntimeTasksArchivedInView: (addresses: RuntimeTaskAddress[]) => void
}) {
  return useCallback(
    (addresses: RuntimeTaskAddress[]) => {
      // Successful explicit archival is authoritative even when another pane owns snapshot writes.
      const pendingBindings = workbenchCloudProjectPendingBindings(userId, services)
      addresses.forEach(address => {
        sharedLifecycleStore.remove(address)
        pendingBindings.discardDeferredAutoJoin(address)
      })
      markRuntimeTasksArchivedInView(addresses)
    },
    [markRuntimeTasksArchivedInView, services, sharedLifecycleStore, userId]
  )
}

export function useEnqueueRemoteProjectStateMutation({
  remoteProjectMutationQueueRef,
}: {
  remoteProjectMutationQueueRef: RefObject<Promise<void>>
}) {
  return useCallback(
    <T>(mutation: () => Promise<T>): Promise<T> => {
      const run = remoteProjectMutationQueueRef.current.catch(() => undefined).then(mutation)
      remoteProjectMutationQueueRef.current = run.then(
        () => undefined,
        () => undefined
      )
      return run
    },
    [remoteProjectMutationQueueRef]
  )
}

export function useInvalidateRemoteProjectSync({
  removedRemoteProjectsRef,
  remoteProjectSyncRevisionRef,
}: {
  removedRemoteProjectsRef: RefObject<RuntimeProjectSyncTarget[]>
  remoteProjectSyncRevisionRef: RefObject<number>
}) {
  return useCallback(
    (target: RuntimeProjectSyncTarget) => {
      removedRemoteProjectsRef.current.push(target)
      remoteProjectSyncRevisionRef.current += 1
    },
    [remoteProjectSyncRevisionRef, removedRemoteProjectsRef]
  )
}

export function useClearRemoteProjectSyncRemoval({
  state,
  removedRemoteProjectsRef,
  remoteProjectSyncSignatureRef,
}: {
  state: WorkbenchState
  removedRemoteProjectsRef: RefObject<RuntimeProjectSyncTarget[]>
  remoteProjectSyncSignatureRef: RefObject<string>
}) {
  return useCallback(
    (target: RuntimeProjectSyncTarget) => {
      const devices = createWorkbenchDeviceResolver(state.devices)
      const key = runtimeProjectSyncTargetKey(target, devices)
      removedRemoteProjectsRef.current = removedRemoteProjectsRef.current.filter(
        removed => runtimeProjectSyncTargetKey(removed, devices) !== key
      )
      remoteProjectSyncSignatureRef.current = ''
    },
    [remoteProjectSyncSignatureRef, removedRemoteProjectsRef, state.devices]
  )
}

export function useGetRemoteProjectRegistrations({
  removedRemoteProjectsRef,
  getRuntimeWorkSnapshot,
  sidebarDevicesRef,
  getRemoteAccountScope,
  getAuthorizedRemoteHostIds,
}: {
  removedRemoteProjectsRef: RefObject<RuntimeProjectSyncTarget[]>
  getRuntimeWorkSnapshot: () => RuntimeWorkListResponse | null
  sidebarDevicesRef: RefObject<DeviceInfo[]>
  getRemoteAccountScope?: () => string | undefined
  getAuthorizedRemoteHostIds?: () => ReadonlySet<string> | undefined
}) {
  return useCallback(
    (identity: LocalRuntimeSidebarIdentity) => {
      assertLocalRuntimeSidebarIdentity(identity, identity)
      removedRemoteProjectsRef.current = removedRemoteProjectsRef.current.filter(target => {
        const source = getLocalRuntimeSourceIdentity(target)
        return (
          !source ||
          (source.deviceId === identity.deviceId &&
            source.runtimeInstanceId === identity.runtimeInstanceId)
        )
      })
      return getRuntimeRemoteProjectRegistrations(getRuntimeWorkSnapshot(), identity.deviceId, {
        localSidebarIdentity: identity,
        devices: sidebarDevicesRef.current,
        excludedTargets: removedRemoteProjectsRef.current,
        accountScope: getRemoteAccountScope?.(),
        authorizedRemoteHostIds: getAuthorizedRemoteHostIds?.(),
      })
    },
    [
      getAuthorizedRemoteHostIds,
      getRemoteAccountScope,
      getRuntimeWorkSnapshot,
      removedRemoteProjectsRef,
      sidebarDevicesRef,
    ]
  )
}

export function useSelectProject({
  projectSelectionStartedRef,
  ownershipKey,
  dispatch,
  user,
  state,
}: {
  projectSelectionStartedRef: RefObject<boolean>
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  user: User
  state: WorkbenchState
}) {
  const ordinaryDeviceId = ordinaryStandaloneDeviceId(state)
  return useCallback(
    (projectId: number | null, options?: WorkbenchSelectionOptions) => {
      projectSelectionStartedRef.current = true
      if (projectId === null) {
        writeLastProjectId(ownershipKey, null)
        dispatch({
          type: 'project_cleared',
          standaloneDeviceId: getRememberedStandaloneDeviceId(
            user,
            state.devices,
            ordinaryDeviceId
          ),
          standaloneWorkspacePath: null,
        })
        if (options?.navigate !== false) navigateTo('/')
        return
      }
      const project = findSelectableProject(state.projects, state.runtimeWork, projectId)
      if (project) {
        writeLastProjectId(ownershipKey, project.id)
        dispatch({ type: 'project_selected', project })
        if (options?.navigate !== false) navigateTo('/')
      }
    },
    [
      projectSelectionStartedRef,
      state.projects,
      state.runtimeWork,
      state.devices,
      ordinaryDeviceId,
      ownershipKey,
      dispatch,
      user,
    ]
  )
}

export function useSelectProjectWorkspace({
  projectSelectionStartedRef,
  state,
  ownershipKey,
  dispatch,
}: {
  projectSelectionStartedRef: RefObject<boolean>
  state: WorkbenchState
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
}) {
  return useCallback(
    (projectId: number, deviceWorkspaceId: number | null, options?: WorkbenchSelectionOptions) => {
      projectSelectionStartedRef.current = true
      const project = findSelectableProject(state.projects, state.runtimeWork, projectId)
      if (!project) return
      writeLastProjectId(ownershipKey, project.id)
      dispatch({
        type: 'project_workspace_selected',
        project,
        deviceWorkspaceId,
      })
      if (options?.navigate !== false) navigateTo('/')
    },
    [projectSelectionStartedRef, state.projects, state.runtimeWork, ownershipKey, dispatch]
  )
}

export function useSelectStandaloneDevice({
  projectSelectionStartedRef,
  ownershipKey,
  state,
  user,
  dispatch,
}: {
  projectSelectionStartedRef: RefObject<boolean>
  ownershipKey: string
  state: WorkbenchState
  user: User
  dispatch: ActionDispatch<[action: WorkbenchAction]>
}) {
  const ordinaryDeviceId = ordinaryStandaloneDeviceId(state)
  return useCallback(
    (deviceId: string | null, options?: WorkbenchSelectionOptions) => {
      projectSelectionStartedRef.current = true
      writeLastProjectId(ownershipKey, null)
      const standaloneDeviceId = getPreferredStandaloneDeviceId(
        state.devices,
        deviceId ?? user.preferences?.default_execution_target ?? ordinaryDeviceId
      )
      dispatch({
        type: 'project_cleared',
        standaloneDeviceId,
        standaloneWorkspacePath: null,
        startFreshChat: true,
      })
      if (options?.navigate !== false) navigateTo('/')
    },
    [
      projectSelectionStartedRef,
      ownershipKey,
      state.devices,
      ordinaryDeviceId,
      user.preferences?.default_execution_target,
      dispatch,
    ]
  )
}

export function useOpenStandaloneWorkspace({
  projectSelectionStartedRef,
  state,
  getSnapshot,
  draftStore,
  attachmentModel,
  workspaceTabId,
  executorClient,
  dispatch,
  clearRemoteProjectSyncRemoval,
  ownershipKey,
  refreshWorkLists,
}: {
  projectSelectionStartedRef: RefObject<boolean>
  state: WorkbenchState
  getSnapshot(): { state: WorkbenchState }
  draftStore: ScopedDraftStore
  attachmentModel: ReturnType<typeof useWorkbenchAttachments>['model']
  workspaceTabId?: string
  executorClient: ExecutorClient
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  clearRemoteProjectSyncRemoval: (target: RuntimeProjectSyncTarget) => void
  ownershipKey: string
  refreshWorkLists: RefreshWorkLists
}) {
  return useCallback(
    async (
      deviceId: string,
      workspacePath: string,
      label?: string,
      projectRoots?: string[],
      launchOptions?: WorkbenchWorkspaceLaunchOptions
    ) => {
      projectSelectionStartedRef.current = true
      const launchOwner = (targetDeviceId: string, options: WorkbenchWorkspaceLaunchOptions) => ({
        ownershipKey,
        workspaceTabId,
        paneKey: getWorkbenchPaneKey(
          options.taskId
            ? {
                currentRuntimeTask: { deviceId: targetDeviceId, taskId: options.taskId },
                currentProject: null,
              }
            : getSnapshot().state
        ),
      })
      // Read after the requests finish, so edits made while they run are kept too.
      const shouldStartFreshChat = () =>
        !hasBlankComposerContent(getSnapshot().state.standaloneChatKey, draftStore, attachmentModel)
      const requestDeviceId = deviceId.trim()
      const normalizedWorkspacePath = workspacePath.trim()
      if (!requestDeviceId || !normalizedWorkspacePath) return
      const normalizedLabel = label?.trim()
      const normalizedRoots = Array.from(
        new Set((projectRoots ?? []).map(root => root.trim()).filter(Boolean))
      )

      // CLI open uses the local-device alias. Resolve the real executor device id so
      // online checks, composer enablement, and new-chat buttons match listDevices.
      let devicesForResolution = state.devices
      const needsDeviceLookup =
        !devicesForResolution.some(device => device.device_id === requestDeviceId) &&
        resolveLocalWorkbenchDeviceId(devicesForResolution, requestDeviceId) === requestDeviceId
      if (needsDeviceLookup) {
        try {
          const listedDevices = await executorClient.commands.listDevices()
          if (listedDevices.length > 0) {
            devicesForResolution = listedDevices
            dispatch({
              type: 'devices_refreshed',
              devices: listedDevices,
              standaloneDeviceId: getPreferredStandaloneDeviceId(listedDevices, requestDeviceId),
            })
          }
        } catch (error) {
          console.warn('[Wework] Failed to load devices before opening workspace', error)
        }
      }

      if (projectRoots && normalizedRoots.length > 0) {
        const projectName =
          normalizedLabel ||
          normalizedWorkspacePath.split(/[\\/]/).filter(Boolean).at(-1) ||
          'Project'
        const response = await executorClient.runtime.upsertLocalRuntimeProject({
          deviceId: requestDeviceId,
          projectKey: crypto.randomUUID(),
          name: projectName,
          roots: normalizedRoots,
        })
        if (!response.accepted) {
          throw new Error(response.error || 'Failed to register local project')
        }
        clearRemoteProjectSyncRemoval({
          deviceId: response.deviceId,
          projectKey: response.projectKey,
        })
        writeLastProjectId(
          ownershipKey,
          runtimeProjectUiId({
            key: response.projectKey,
            stateDeviceId: response.deviceId,
            name: response.name,
          })
        )
        await refreshWorkLists()
        dispatch({
          type: 'project_workspace_selected',
          project: runtimeProjectToProject({
            project: {
              key: response.projectKey,
              stateDeviceId: response.deviceId,
              name: response.name,
            },
            deviceWorkspaces: [
              {
                deviceId: response.deviceId,
                workspacePath: response.roots[0],
                available: true,
                tasks: [],
              },
            ],
          }),
          startFreshChat: shouldStartFreshChat(),
        })
        if (launchOptions)
          queueWorkbenchWorkspaceLaunch(
            response.deviceId,
            response.roots[0],
            launchOptions,
            launchOwner(response.deviceId, launchOptions)
          )
        navigateTo('/')
        return
      }

      const response = await executorClient.runtime.openRuntimeWorkspace({
        deviceId: requestDeviceId,
        workspacePath: normalizedWorkspacePath,
        ...(normalizedLabel ? { label: normalizedLabel } : {}),
      })
      if (!response.accepted) {
        throw new Error(response.error || 'Failed to register runtime workspace')
      }
      const openedWorkspacePath = response.workspacePath || normalizedWorkspacePath
      clearRemoteProjectSyncRemoval({
        deviceId: response.deviceId?.trim() || requestDeviceId,
        projectKey: normalizeRuntimeWorkspacePath(openedWorkspacePath),
      })
      const openedDeviceId =
        resolveLocalWorkbenchDeviceId(
          devicesForResolution,
          response.deviceId?.trim() || requestDeviceId
        ) ||
        response.deviceId?.trim() ||
        requestDeviceId

      writeLastProjectId(ownershipKey, null)
      dispatch({
        type: 'runtime_workspace_opened',
        deviceId: openedDeviceId,
        workspacePath: openedWorkspacePath,
        label: normalizedLabel,
        startFreshChat: shouldStartFreshChat(),
      })
      if (launchOptions)
        queueWorkbenchWorkspaceLaunch(
          openedDeviceId,
          openedWorkspacePath,
          launchOptions,
          launchOwner(openedDeviceId, launchOptions)
        )
      navigateTo('/')
    },
    [
      projectSelectionStartedRef,
      state.devices,
      getSnapshot,
      draftStore,
      attachmentModel,
      workspaceTabId,
      executorClient.runtime,
      executorClient.commands,
      clearRemoteProjectSyncRemoval,
      ownershipKey,
      dispatch,
      refreshWorkLists,
    ]
  )
}

export function useStartNewChat({
  canNavigateWorkspaceTab,
  state,
  ownershipKey,
  dispatch,
  workspaceTabId,
  user,
  setDraftInputForScope,
  setModelForScope,
}: {
  canNavigateWorkspaceTab: () => boolean
  state: WorkbenchState
  ownershipKey: string
  dispatch: ActionDispatch<[action: WorkbenchAction]>
  workspaceTabId: string | undefined
  user: User
  setDraftInputForScope: (scopeKey: string, value: string) => void
  setModelForScope?: (scope: string, model: UnifiedModel, options: ModelOptions) => void
}) {
  const ordinaryDeviceId = ordinaryStandaloneDeviceId(state)
  return useCallback(
    (options?: NewWorkbenchChatOptions) => {
      if (!isPopoutWindowRuntime()) navigateTo('/')
      if (!canNavigateWorkspaceTab()) {
        requestWorkbenchNewChat(options)
        return
      }
      const initialInput = options?.initialInput
      if (initialInput) {
        setDraftInputForScope(
          getProjectChatScopeKey({
            currentRuntimeTask: null,
            standaloneChatKey: state.standaloneChatKey + 1,
          }),
          initialInput
        )
      }
      const workspace = options?.workspace
      const currentProjectWorkspace = workspace
        ? findProjectDeviceWorkspace(
            state.runtimeWork,
            state.currentProject?.id,
            state.selectedDeviceWorkspaceId
          )
        : null
      const sameProjectWorkspace = Boolean(
        workspace &&
        currentProjectWorkspace?.deviceId === workspace.deviceId &&
        normalizeRuntimeWorkspacePath(currentProjectWorkspace.workspacePath) ===
          normalizeRuntimeWorkspacePath(workspace.path)
      )
      const project =
        !options?.standalone &&
        !options?.localDeviceId &&
        state.currentProject &&
        (!workspace || sameProjectWorkspace)
          ? findFirstSelectableProject(state.projects, state.runtimeWork, [state.currentProject.id])
          : null
      const modelSelection = options?.modelSelection
      const startFreshChat = Boolean(initialInput || modelSelection || workspace)
      if (modelSelection) {
        setModelForScope?.(
          getModelSelectionScopeKey({
            userId: user.id,
            currentRuntimeTask: null,
            currentProjectId: project?.id ?? null,
            standaloneChatKey: state.standaloneChatKey + 1,
          }),
          modelSelection.model,
          modelSelection.options
        )
      }
      if (project) {
        writeLastProjectId(ownershipKey, project.id)
        dispatch({
          type: 'project_workspace_selected',
          project,
          deviceWorkspaceId: sameProjectWorkspace
            ? currentProjectWorkspace?.id
            : getDefaultProjectDeviceWorkspaceId(state.runtimeWork, project.id),
          startFreshChat,
        })
        requestNewChatComposerFocus(workspaceTabId)
        return
      }

      writeLastProjectId(ownershipKey, null)
      dispatch({
        type: 'project_cleared',
        standaloneDeviceId:
          workspace?.deviceId ??
          options?.localDeviceId ??
          (options?.standalone
            ? ordinaryDeviceId
            : getRememberedStandaloneDeviceId(user, state.devices, ordinaryDeviceId)),
        standaloneWorkspacePath: workspace?.path ?? null,
        startFreshChat,
      })
      requestNewChatComposerFocus(workspaceTabId)
    },
    [
      canNavigateWorkspaceTab,
      state.currentProject,
      state.projects,
      state.runtimeWork,
      state.devices,
      ordinaryDeviceId,
      state.standaloneChatKey,
      state.selectedDeviceWorkspaceId,
      setDraftInputForScope,
      setModelForScope,
      ownershipKey,
      dispatch,
      user,
      workspaceTabId,
    ]
  )
}
