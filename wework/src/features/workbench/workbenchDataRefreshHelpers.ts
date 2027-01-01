import type { CloudRuntimeState } from '@/types/workbench'
import type {
  DeviceInfo,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/api'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { isRemoteTaskDevice } from '@/lib/device-capabilities'
import { normalizeRuntimeWorkspacePath, runtimeProjectUiId } from '@/lib/runtime-project'
import {
  getRuntimeProjectLocalOwnerIdentity,
  getRuntimeProjectSyncTarget,
  isRuntimeDirectoryProject,
  runtimeProjectSyncTargetKey,
  runtimeWorkspaceLocationKey,
  type RuntimeProjectSyncTarget,
} from '@/lib/runtime-project-identity'
import {
  getLocalRuntimeSourceIdentity,
  qualifyLocalRuntimeSource,
  type LocalRuntimeSidebarIdentity,
} from '@/lib/local-runtime-sidebar-identity'
import {
  AmbiguousExecutorIdentityError,
  createWorkbenchDeviceResolver,
} from '@/lib/workbench-device'
import {
  EMPTY_CLOUD_RUNTIME_STATE,
  clearCloudRuntimeSync,
  readCachedDeviceList,
} from './workbenchCloudStatus'
import { getRuntimeTaskRouteKey, removeRuntimeTasks } from './workbenchRuntimeHelpers'

export interface CloudBackgroundRequest {
  controller: AbortController
  coordinatesInventory: boolean
  pendingRecovery?: AbortController
  workRefreshQueued: boolean
  acceptsWork: boolean
}

export interface CloudBackgroundRefreshOptions {
  projects: ProjectWithTasks[]
  trigger?: 'bootstrap' | 'manual-refresh' | 'device-event'
  refreshDevices?: boolean
  recoveredInventory?: AbortController
  localWorkReady?: Promise<void>
  isCancelled?: () => boolean
  /** Read only cloud device inventory; skip teams and runtime work. */
  devicesOnly?: boolean
}

export interface RuntimeProjectRemovalContext {
  devices?: DeviceInfo[]
  target?: RuntimeProjectSyncTarget
  localOwnerIdentity?: LocalRuntimeSidebarIdentity
}

export interface RuntimeProjectRemoval {
  projectId: number
  targetKey: string | null
  workspaceKey: string | null
  devices: DeviceInfo[]
}

export function getRuntimeProjectRemovalContext(
  runtimeWork: RuntimeWorkListResponse | null,
  projectId: number,
  workspace?: { deviceId: string; workspacePath: string }
): RuntimeProjectRemovalContext {
  const project = runtimeWork?.projects.find(item => runtimeProjectUiId(item.project) === projectId)
  const target = project ? getRuntimeProjectSyncTarget(project) : undefined
  if (!workspace) return { target }
  if (project) {
    return {
      target,
      localOwnerIdentity: getRuntimeProjectLocalOwnerIdentity(project, workspace.deviceId),
    }
  }
  const standaloneWorkspace = runtimeWork?.chats.find(
    item =>
      item.deviceId === workspace.deviceId &&
      normalizeRuntimeWorkspacePath(item.workspacePath) ===
        normalizeRuntimeWorkspacePath(workspace.workspacePath) &&
      getLocalRuntimeSourceIdentity(item)?.deviceId === workspace.deviceId &&
      !item.remoteHostId &&
      item.workspaceSource !== 'remote'
  )
  return {
    localOwnerIdentity: standaloneWorkspace
      ? getLocalRuntimeSourceIdentity(standaloneWorkspace)
      : undefined,
  }
}

export function queueWorkRefreshAfterInventory(
  request: CloudBackgroundRequest | null,
  refreshDevices: boolean
): boolean {
  if (refreshDevices || !request || request.controller.signal.aborted) return false
  if (!request.coordinatesInventory && !request.pendingRecovery) return false
  // Finish inventory discovery, then coalesce work events into one fresh read.
  request.workRefreshQueued = true
  return true
}

// A read can confirm every change requested before it starts. Later callers
// share one successor, without making the first caller wait for that read.
export function createRuntimeWorkReader<T>(read: (generation: number) => Promise<T>) {
  let idle = Promise.resolve()
  let queued: Promise<T> | undefined
  let latestGeneration = 0
  return (generation: number) => {
    latestGeneration = Math.max(latestGeneration, generation)
    if (queued) return queued
    queued = idle.then(() => {
      queued = undefined
      return read(latestGeneration)
    })
    // Report failure to this batch while allowing the next batch to run.
    idle = queued.then(
      () => undefined,
      () => undefined
    )
    return queued
  }
}

export function createRuntimeWorkRefreshQueue(refresh: () => Promise<void>) {
  let pending: Promise<void> | null = null
  let queued = false
  let disposed = false
  return {
    refresh(): Promise<void> {
      if (disposed) return Promise.resolve()
      queued = true
      if (pending) return pending
      pending = (async () => {
        try {
          do {
            queued = false
            await Promise.resolve().then(refresh)
          } while (queued && !disposed)
        } finally {
          pending = null
        }
      })()
      return pending
    },
    dispose() {
      disposed = true
      queued = false
    },
  }
}

export async function loadDevicesForRefresh(
  listDevices: () => Promise<DeviceInfo[]>,
  cacheScope: string,
  options?: { useCacheFallback?: boolean }
): Promise<DeviceInfo[]> {
  let devices: DeviceInfo[]
  try {
    devices = await listDevices()
  } catch (error) {
    if (options?.useCacheFallback === false) throw error
    const cachedDevices = readCachedDeviceList(cacheScope)
    if (cachedDevices.length === 0) throw error
    devices = cachedDevices
  }
  return devices
}

/**
 * Resolve the standalone device after a device or runtime-work refresh.
 *
 * While a standalone workspace is open its device must be preserved verbatim:
 * the workspace may belong to a cloud or remote device that the standalone-task
 * preference intentionally excludes. Re-picking a local device here would
 * render a phantom local project row next to the real remote workspace.
 */
export function resolveStandaloneDeviceIdForRefresh(
  devices: DeviceInfo[],
  standaloneDeviceId: string | null | undefined,
  standaloneWorkspacePath: string | null | undefined
): string | null {
  if (standaloneWorkspacePath && standaloneDeviceId) {
    return standaloneDeviceId
  }
  return getPreferredStandaloneDeviceId(devices, standaloneDeviceId)
}

export function localDeviceSnapshot(devices: DeviceInfo[]): DeviceInfo[] {
  const local: DeviceInfo[] = []
  for (const device of devices) {
    if (isRemoteTaskDevice(device)) continue
    if (device.device_type !== 'local' || device.id !== 0 || !device.runtime_routes?.length) {
      local.push(device)
      continue
    }
    // The native executor has no registration. Rebuild routes and relay aliases
    // from the incoming inventory so a removed App record cannot survive a refresh.
    const native = { ...device }
    delete native.runtime_routes
    delete native.app_device_id
    delete native.socket_device_id
    delete native.execution_target_id
    local.push(native)
  }
  return local
}

export function createCloudRuntimeStateWithCache(
  runtimeWork: RuntimeWorkListResponse
): CloudRuntimeState {
  if (runtimeWork.projects.length === 0 && runtimeWork.chats.length === 0) {
    return EMPTY_CLOUD_RUNTIME_STATE
  }
  return {
    availability: 'stale',
    current: null,
    lastGood: {
      revision: 0,
      devices: [],
      runtimeWork,
      teams: [],
      fetchedAt: null,
      checks: {
        teams: { status: 'idle', updatedAt: null, error: null },
        devices: { status: 'idle', updatedAt: null, error: null },
        runtimeWork: { status: 'stale', updatedAt: null, error: null },
      },
    },
    inFlightRevision: null,
    lastTrigger: null,
    nextRevision: 1,
  }
}

export function removeRuntimeTasksFromCloudState(
  state: CloudRuntimeState,
  addresses: RuntimeTaskAddress[]
): CloudRuntimeState {
  const removeFromSnapshot = (snapshot: CloudRuntimeState['current']) =>
    snapshot
      ? {
          ...snapshot,
          runtimeWork: removeRuntimeTasks(snapshot.runtimeWork, addresses),
        }
      : null
  return clearCloudRuntimeSync({
    ...state,
    current: removeFromSnapshot(state.current),
    lastGood: removeFromSnapshot(state.lastGood),
  })
}

export function removeRuntimeProjectFromCloudState(
  state: CloudRuntimeState,
  removal: RuntimeProjectRemoval
): CloudRuntimeState {
  const removeFromSnapshot = (snapshot: CloudRuntimeState['current']) =>
    snapshot
      ? {
          ...snapshot,
          runtimeWork: removeRuntimeProject(snapshot.runtimeWork, removal),
        }
      : null
  return clearCloudRuntimeSync({
    ...state,
    current: removeFromSnapshot(state.current),
    lastGood: removeFromSnapshot(state.lastGood),
  })
}

export function createArchivedTaskIndex() {
  const addresses = new Map<string, RuntimeTaskAddress>()
  let snapshot: RuntimeTaskAddress[] | undefined
  return {
    get items() {
      return (snapshot ??= [...addresses.values()])
    },
    add(incoming: RuntimeTaskAddress[]) {
      for (const address of incoming) addresses.set(getRuntimeTaskRouteKey(address), address)
      snapshot = undefined
    },
    release(address: RuntimeTaskAddress) {
      if (addresses.delete(getRuntimeTaskRouteKey(address))) snapshot = undefined
    },
  }
}

function matchesRemovalIdentity(candidateKey: () => string, removedKey: string | null): boolean {
  if (removedKey == null) return false
  try {
    return candidateKey() === removedKey
  } catch (error) {
    // An ambiguous cached address cannot prove that this projection was removed.
    if (error instanceof AmbiguousExecutorIdentityError) return false
    throw error
  }
}

export function createRuntimeProjectRemoval(
  runtimeWork: RuntimeWorkListResponse | null,
  projectId: number,
  workspace?: { deviceId: string; workspacePath: string },
  context: RuntimeProjectRemovalContext = {}
): RuntimeProjectRemoval {
  const deviceSnapshot = [...(context.devices ?? [])]
  const devices = createWorkbenchDeviceResolver(deviceSnapshot)
  const selected = context.target
    ? context
    : getRuntimeProjectRemovalContext(runtimeWork, projectId, workspace)
  const target = selected.target
  const targetKey = target ? runtimeProjectSyncTargetKey(target, devices) : null
  const localOwnerIdentity = context.localOwnerIdentity ?? selected.localOwnerIdentity
  const removedWorkspace =
    workspace && localOwnerIdentity
      ? qualifyLocalRuntimeSource(workspace, localOwnerIdentity)
      : workspace
  const workspaceKey = removedWorkspace
    ? runtimeWorkspaceLocationKey(removedWorkspace, devices)
    : null
  return { projectId, targetKey, workspaceKey, devices: deviceSnapshot }
}

export function removeRuntimeProject(
  runtimeWork: RuntimeWorkListResponse,
  removal: RuntimeProjectRemoval
): RuntimeWorkListResponse {
  const { projectId, targetKey, workspaceKey } = removal
  const devices = createWorkbenchDeviceResolver(removal.devices)
  const matchesRemovedWorkspace = (candidate: RuntimeDeviceWorkspace) =>
    matchesRemovalIdentity(() => runtimeWorkspaceLocationKey(candidate, devices), workspaceKey)
  const projects = runtimeWork.projects.filter(project => {
    if (runtimeProjectUiId(project.project) === projectId) return false
    if (
      matchesRemovalIdentity(
        () => runtimeProjectSyncTargetKey(getRuntimeProjectSyncTarget(project), devices),
        targetKey
      )
    )
      return false
    return (
      !isRuntimeDirectoryProject(project) || !project.deviceWorkspaces.some(matchesRemovedWorkspace)
    )
  })
  const chats = runtimeWork.chats.filter(chat => !matchesRemovedWorkspace(chat))
  const totalTasks =
    projects.reduce(
      (projectTotal, project) =>
        projectTotal +
        project.deviceWorkspaces.reduce(
          (workspaceTotal, workspace) => workspaceTotal + workspace.tasks.length,
          0
        ),
      0
    ) + chats.reduce((workspaceTotal, workspace) => workspaceTotal + workspace.tasks.length, 0)
  return { ...runtimeWork, projects, chats, totalTasks }
}
