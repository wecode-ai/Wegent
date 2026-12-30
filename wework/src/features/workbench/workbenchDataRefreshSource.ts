import {
  createTaskPublication,
  groupCreatedTasks,
  type CreatedRuntimeTask,
  type PendingInventoryTask,
} from './runtimeTaskCreation'
import { isRuntimeConversationArchived } from './runtimeConversationCache'
import {
  getLocalRuntimeSourceIdentity,
  qualifyLocalRuntimeSource,
} from '@/lib/local-runtime-sidebar-identity'
import { getDesktopE2ERuntimeConfig } from '@/e2e/runtime-config'
import { logRuntimeTaskCreateStage } from '@/lib/runtime-create-diagnostics'
import { updateRuntimeWorkProject, type RuntimeProjectUpdate } from '@/lib/runtime-project-update'
import { stripAppBasePath } from '@/config/runtime'
import { navigateTo, parseRuntimeTaskRoute } from '@/lib/navigation'
import { mergeRuntimeWorkLists } from '@/features/workbench/runtimeWorkMerge'
import { createModelLoadingTrace, logModelLoading } from '@/lib/model-loading-diagnostics'

import type {
  DeviceInfo,
  RuntimeSupervisorState,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import {
  findWorkbenchDevice,
  isWorkbenchDeviceOnline,
  readRegisteredDeviceNames,
} from '@/lib/workbench-device'
import { isRemoteTaskDevice } from '@/lib/device-capabilities'
import { normalizeRuntimeWorkspacePath } from '@/lib/runtime-project'
import type {
  CloudRuntimeState,
  CloudWorkCheckKey,
  CloudWorkCheckStatus,
  CloudWorkStatus,
} from '@/types/workbench'
import {
  EMPTY_CLOUD_RUNTIME_STATE,
  EMPTY_RUNTIME_WORK,
  type RemoteDeviceInventoryIndex,
  type RemoteHostRetentionPlan,
  abandonCloudRuntimeSync,
  applyCloudDeviceInventory,
  canPruneUnknownRemoteHosts,
  clearCloudRuntimeSync,
  filterDisconnectedRemoteRuntimeWork,
  filterForeignAccountRemoteRuntimeWork,
  filterUnknownCloudStateRuntimeWork,
  filterUnknownRemoteRuntimeWork,
  finishCloudRuntimeSync,
  getPrunableRemoteHostRetention,
  getRemoteDeviceInventoryIndex,
  getRuntimeWorkRemoteHostIndex,
  hasUnknownRemoteRuntimeWork,
  haveDevicesChangedForRuntimeWork,
  nowMs,
  readCachedDeviceList,
  resolveDeviceListWithCache,
  selectAuthoritativeCloudDevices,
  selectCloudRuntimeSnapshot,
  selectCloudWorkStatus,
  selectRuntimeWorkView,
  selectVisibleDevices,
  startCloudRuntimeSync,
  timedWorkbenchBootstrapRequest,
  updateCloudRuntimeDevices,
} from './workbenchCloudStatus'
import { isRuntimeProjectSelectionRemoved, type WorkbenchAction } from './workbenchReducer'
import {
  findRuntimeTask,
  findRuntimeTaskForPinRequest,
  getRememberedStandaloneDeviceId,
  ordinaryStandaloneDeviceId,
  getRuntimeTaskThreadId,
  isSameRuntimeTaskAddress,
  removeRuntimeTasks,
  runtimeTaskPinPatch,
  runtimeWorkContainsTask,
  updateRuntimeWorkTask,
  updateRuntimeWorkTaskPinned,
  updateRuntimeWorkTaskTitle,
} from './workbenchRuntimeHelpers'

import type { RuntimeTaskLifecycleSnapshot } from './runtimeTaskLifecycle'
import { getRuntimeTaskLifecycleKey } from './runtimeTaskLifecycle/RuntimeTaskMachine'
import { taskSnapshotReader } from './runtimeTaskLifecycle/projectTaskSnapshot'
import {
  normalizeRuntimeTaskSummary,
  shouldReplaceRuntimeTaskProjection,
} from './runtimeTaskLifecycle/projection'
import type { RefreshWorkLists } from './workbenchContextTypes'
import { RuntimeSupervisorSnapshots } from './runtimeSupervisorSnapshots'
import {
  readCachedRemoteRuntimeWork,
  reconcileCachedRemoteRuntimeWork,
  writeCachedRemoteRuntimeWork,
  workbenchCacheScope,
} from './remoteRuntimeWorkCache'
import {
  type CloudBackgroundRequest,
  type CloudBackgroundRefreshOptions,
  queueWorkRefreshAfterInventory,
  createCloudRuntimeStateWithCache,
  createRuntimeWorkRefreshQueue,
  createRuntimeProjectRemoval,
  localDeviceSnapshot,
  createArchivedTaskIndex,
  loadDevicesForRefresh,
  removeRuntimeProject,
  removeRuntimeProjectFromCloudState,
  removeRuntimeTasksFromCloudState,
  resolveStandaloneDeviceIdForRefresh,
} from './workbenchDataRefreshHelpers'

import type { WorkbenchDataRefreshOptions } from './workbenchDataRefreshTypes'
type CloudBackgroundApi = NonNullable<WorkbenchDataRefreshOptions['services']['cloudBackgroundApi']>
type ListCloudDevices = NonNullable<CloudBackgroundApi['listDevices']>

const CLOUD_BACKGROUND_REQUEST_TIMEOUT_MS = 30_000

/**
 * A point update changes only summaries already present in this source's inventory.
 * Keep its projection separate from cloud work and materialize it at list boundaries.
 */
function createLocalRuntimeWorkProjection() {
  type Projection = { workspace: RuntimeDeviceWorkspace; current: RuntimeTaskSummary }
  const byAddress = new Map<string, Projection[]>()
  const byWorkspace = new Map<RuntimeDeviceWorkspace, Projection[]>()
  const changedWorkspaces = new Set<RuntimeDeviceWorkspace>()
  let inventory: RuntimeWorkListResponse | null = null
  let projected: RuntimeWorkListResponse | null = null

  const replace = (work: RuntimeWorkListResponse | null) => {
    inventory = projected = work
    byAddress.clear()
    byWorkspace.clear()
    changedWorkspaces.clear()
    const index = (workspace: RuntimeDeviceWorkspace) => {
      if (byWorkspace.has(workspace)) return
      const deviceIds = new Set([workspace.deviceId, workspace.remoteHostId])
      const tasks = workspace.tasks.map(current => {
        const entry = { workspace, current }
        for (const deviceId of deviceIds) {
          if (deviceId == null) continue
          const key = getRuntimeTaskLifecycleKey({ deviceId, taskId: current.taskId })
          const entries = byAddress.get(key)
          if (entries) entries.push(entry)
          else byAddress.set(key, [entry])
        }
        return entry
      })
      byWorkspace.set(workspace, tasks)
    }
    if (!work) return
    for (const project of work.projects) {
      for (const workspace of project.deviceWorkspaces) index(workspace)
    }
    for (const workspace of work.chats) index(workspace)
  }

  const get = () => {
    if (projected || !inventory) return projected
    const projectWorkspace = (workspace: RuntimeDeviceWorkspace) => {
      if (!changedWorkspaces.has(workspace)) return workspace
      return { ...workspace, tasks: byWorkspace.get(workspace)!.map(({ current }) => current) }
    }
    projected = {
      ...inventory,
      projects: inventory.projects.map(project => {
        const deviceWorkspaces = project.deviceWorkspaces.map(projectWorkspace)
        return deviceWorkspaces.every(
          (workspace, index) => workspace === project.deviceWorkspaces[index]
        )
          ? project
          : { ...project, deviceWorkspaces }
      }),
      chats: inventory.chats.map(projectWorkspace),
    }
    return projected
  }

  const apply = (address: RuntimeTaskAddress, task: RuntimeTaskSummary) => {
    const entries = byAddress.get(getRuntimeTaskLifecycleKey(address))
    if (!entries) return
    for (const entry of entries) {
      entry.current = normalizeRuntimeTaskSummary({ ...entry.current, ...task })
      changedWorkspaces.add(entry.workspace)
    }
    projected = null
  }
  return {
    replace,
    get,
    getInventory: () => inventory,
    apply,
    hasInventory: () => inventory !== null,
  }
}

/** Local inventory and cloud synchronization share an owner, not a bootstrap dependency. */
export function createWorkbenchDataRefreshSource(
  initial: WorkbenchDataRefreshOptions,
  resetScope = false
) {
  const stateSource = initial.stateSource
  const cacheScope = workbenchCacheScope(initial.ownershipKey ?? '', initial.user.id)
  const listeners = new Set<() => void>()
  let observation = initial
  let transport = {
    executorClient: initial.executorClient,
    cloudBackgroundApi: initial.services.cloudBackgroundApi,
  }
  let ownerRevision = 0
  let started = false
  let projectionInitialized = false
  let needsReset = resetScope
  const isActive = () => started
  const captureOwner = () => {
    const revision = ownerRevision
    return () => isActive() && revision === ownerRevision
  }
  const readState = () => stateSource.getSnapshot().state
  const readUser = () => observation.user
  const resolveCurrentStandaloneDeviceId = (devices: DeviceInfo[]) => {
    const state = readState()
    return resolveStandaloneDeviceIdForRefresh(
      devices,
      ordinaryStandaloneDeviceId(state),
      state.standaloneWorkspacePath
    )
  }
  const dispatch = (action: WorkbenchAction) => {
    if (!isActive()) return
    if (action.type === 'runtime_work_refreshed' || action.type === 'lists_refreshed') {
      stateSource.dispatch({ ...action, removedHostIds: removedReceiptHosts })
    } else stateSource.dispatch(action)
  }
  let cachedRemoteRuntimeWork = {
    ownershipKey: cacheScope,
    runtimeWork: readCachedRemoteRuntimeWork(cacheScope),
  }
  let rawLocalDevices: DeviceInfo[] | null = null
  const updateRawLocalDevices = (devices: DeviceInfo[]) => {
    rawLocalDevices = localDeviceSnapshot(devices)
  }
  const currentLocalDevices = (fallbackDevices: DeviceInfo[]) =>
    rawLocalDevices ?? localDeviceSnapshot(fallbackDevices)
  const EMPTY_HOST_SET: ReadonlySet<string> = new Set()
  let latestCloudDeviceIndex = getRemoteDeviceInventoryIndex(readCachedDeviceList(cacheScope))
  let latestKnownCloudHostIds: ReadonlySet<string> = latestCloudDeviceIndex.knownDeviceIds
  let latestAuthoritativeDeviceSignature: string | null = null
  let latestAuthoritativeDeletedSignature: string | null = null
  let liveCloudWorkGeneration = 0
  let latestLiveCloudRuntimeWork: RuntimeWorkListResponse | null = null
  const confirmedRemovedCloudHostIds = new Set<string>()
  // Creation receipts can precede the first local listing of a remote host.
  // Keep device removals separate from the native project cleanup index.
  // This account-scoped source can resume while a create is still in flight.
  // Only a returning host can lift the removal, including for late broadcasts.
  const removedReceiptHosts = new Set<string>()
  let confirmedRemovedCloudHostIdsRevision = 0
  const checkedUnscopedBootstrapHostIds = new Set<string>()
  let localWorkLoadedAtLeastOnce = false
  let pendingBootstrapDeviceIndex: {
    deviceIndex: RemoteDeviceInventoryIndex
    liveCloudWorkGeneration: number
    checkedDeletedCandidateIds: ReadonlySet<string>
  } | null = null

  const collectScopedLocalRemoteHosts = (
    work: RuntimeWorkListResponse | null
  ): ReadonlySet<string> => {
    if (!work) return EMPTY_HOST_SET
    return (
      getRuntimeWorkRemoteHostIndex(work).remoteHostIdsByScope.get(cacheScope) ?? EMPTY_HOST_SET
    )
  }

  const collectCandidateDeletedDeviceIds = (work: RuntimeWorkListResponse | null): string[] => {
    if (!work) return []
    const unscopedHosts = getRuntimeWorkRemoteHostIndex(work).unscopedRemoteHostIds
    if (unscopedHosts.size === 0) return []
    const candidates: string[] = []
    for (const hostId of unscopedHosts) {
      if (!confirmedRemovedCloudHostIds.has(hostId)) {
        candidates.push(hostId)
      }
    }
    return candidates
  }

  const pruneConfirmedRemovedHostsToLocalWork = (work: RuntimeWorkListResponse | null) => {
    if (!work) return
    const presentLocalRemoteHosts = getRuntimeWorkRemoteHostIndex(work).allRemoteHostIds
    if (confirmedRemovedCloudHostIds.size > 0) {
      let changed = false
      for (const hostId of [...confirmedRemovedCloudHostIds]) {
        if (!presentLocalRemoteHosts.has(hostId)) {
          confirmedRemovedCloudHostIds.delete(hostId)
          changed = true
        }
      }
      if (changed) confirmedRemovedCloudHostIdsRevision++
    }
    if (checkedUnscopedBootstrapHostIds.size > 0) {
      for (const hostId of [...checkedUnscopedBootstrapHostIds]) {
        if (!presentLocalRemoteHosts.has(hostId)) {
          checkedUnscopedBootstrapHostIds.delete(hostId)
        }
      }
    }
  }

  const scheduleUncheckedUnscopedHostRefresh = (
    work: RuntimeWorkListResponse | null,
    authoritativeIds: ReadonlySet<string>,
    newerLiveCloudHosts: ReadonlySet<string>,
    checkedDeletedCandidateIds: ReadonlySet<string>
  ) => {
    const listCloudDevices = transport.cloudBackgroundApi?.listDevices
    if (!work || !listCloudDevices) return
    const unscopedHosts = getRuntimeWorkRemoteHostIndex(work).unscopedRemoteHostIds
    if (unscopedHosts.size === 0) return
    const unchecked: string[] = []
    for (const hostId of unscopedHosts) {
      if (
        !authoritativeIds.has(hostId) &&
        !newerLiveCloudHosts.has(hostId) &&
        !confirmedRemovedCloudHostIds.has(hostId) &&
        !checkedDeletedCandidateIds.has(hostId) &&
        !checkedUnscopedBootstrapHostIds.has(hostId)
      ) {
        unchecked.push(hostId)
      }
    }
    if (unchecked.length === 0) return
    for (const hostId of unchecked) {
      checkedUnscopedBootstrapHostIds.add(hostId)
    }
    const isCurrent = captureOwner()
    queueMicrotask(() => {
      if (!isCurrent()) return
      const currentList = transport.cloudBackgroundApi?.listDevices
      if (!currentList) return
      void refreshCloudDeviceInventory(currentList).catch(error =>
        console.error('[Wework] Follow-up deleted device check failed', error)
      )
    })
  }

  const captureDeviceFetchBaseline = (
    isBootstrap: boolean,
    checkedDeletedCandidateIds: readonly string[] = []
  ) => ({
    knownHosts: latestKnownCloudHostIds,
    scopedLocalHosts: collectScopedLocalRemoteHosts(localRuntimeWork.getInventory()),
    localWorkWasLoaded: localWorkLoadedAtLeastOnce,
    isBootstrap,
    liveCloudWorkGeneration,
    checkedDeletedCandidateIds: new Set(checkedDeletedCandidateIds),
  })

  const recordAuthoritativeCloudDevices = (
    cloudDevices: DeviceInfo[],
    baseline: ReturnType<typeof captureDeviceFetchBaseline>
  ) => {
    const nextDeviceIndex = getRemoteDeviceInventoryIndex(cloudDevices)
    const nextKnownIds = nextDeviceIndex.knownDeviceIds
    const newerLiveCloudHosts =
      liveCloudWorkGeneration > baseline.liveCloudWorkGeneration && latestLiveCloudRuntimeWork
        ? getRuntimeWorkRemoteHostIndex(latestLiveCloudRuntimeWork).allRemoteHostIds
        : EMPTY_HOST_SET
    const currentLocalInventory = localWorkLoadedAtLeastOnce
      ? localRuntimeWork.getInventory()
      : null
    const presentLocalRemoteHosts = currentLocalInventory
      ? getRuntimeWorkRemoteHostIndex(currentLocalInventory).allRemoteHostIds
      : null
    let removedChanged = false
    let newlyRemoved = false
    const checkCandidate = (id: string) => {
      if (nextKnownIds.has(id) || newerLiveCloudHosts.has(id)) return
      if (!removedReceiptHosts.has(id)) {
        removedReceiptHosts.add(id)
        newlyRemoved = true
      }
      if (
        (!presentLocalRemoteHosts || presentLocalRemoteHosts.has(id)) &&
        !confirmedRemovedCloudHostIds.has(id)
      ) {
        confirmedRemovedCloudHostIds.add(id)
        removedChanged = true
      }
    }
    for (const id of baseline.knownHosts) checkCandidate(id)
    for (const id of baseline.scopedLocalHosts) checkCandidate(id)
    if (!baseline.localWorkWasLoaded && currentLocalInventory) {
      for (const id of collectScopedLocalRemoteHosts(currentLocalInventory)) checkCandidate(id)
    }
    for (const id of nextDeviceIndex.deletedDeviceIds) checkCandidate(id)
    if (baseline.isBootstrap && !localWorkLoadedAtLeastOnce) {
      pendingBootstrapDeviceIndex = {
        deviceIndex: nextDeviceIndex,
        liveCloudWorkGeneration: baseline.liveCloudWorkGeneration,
        checkedDeletedCandidateIds: baseline.checkedDeletedCandidateIds,
      }
    } else {
      pendingBootstrapDeviceIndex = null
    }
    for (const id of nextKnownIds) {
      removedReceiptHosts.delete(id)
      if (confirmedRemovedCloudHostIds.delete(id)) removedChanged = true
    }
    for (const id of newerLiveCloudHosts) {
      removedReceiptHosts.delete(id)
      if (confirmedRemovedCloudHostIds.delete(id)) removedChanged = true
    }
    // Replace rather than accumulate so known host aliases remain bounded to current devices.
    latestCloudDeviceIndex = nextDeviceIndex
    latestKnownCloudHostIds = nextKnownIds
    latestAuthoritativeDeviceSignature = nextDeviceIndex.signature
    latestAuthoritativeDeletedSignature = nextDeviceIndex.deletedSignature
    if (removedChanged) confirmedRemovedCloudHostIdsRevision++
    if (currentLocalInventory) {
      pruneConfirmedRemovedHostsToLocalWork(currentLocalInventory)
      scheduleUncheckedUnscopedHostRefresh(
        currentLocalInventory,
        nextKnownIds,
        newerLiveCloudHosts,
        baseline.checkedDeletedCandidateIds
      )
    }
    if (newlyRemoved) {
      for (const [key, { workspace }] of pendingCreations) {
        if (removedReceiptHosts.has(workspace.remoteHostId || workspace.deviceId))
          pendingCreations.delete(key)
      }
    }
    return { nextDeviceIndex, removedChanged }
  }

  const reconcileLocalWorkWithPendingBootstrapDevices = (work: RuntimeWorkListResponse) => {
    localWorkLoadedAtLeastOnce = true
    if (pendingBootstrapDeviceIndex) {
      const {
        deviceIndex,
        liveCloudWorkGeneration: baselineGeneration,
        checkedDeletedCandidateIds,
      } = pendingBootstrapDeviceIndex
      pendingBootstrapDeviceIndex = null
      const authoritativeIds = deviceIndex.knownDeviceIds
      const newerLiveCloudHosts =
        liveCloudWorkGeneration > baselineGeneration && latestLiveCloudRuntimeWork
          ? getRuntimeWorkRemoteHostIndex(latestLiveCloudRuntimeWork).allRemoteHostIds
          : EMPTY_HOST_SET
      const presentLocalRemoteHosts = getRuntimeWorkRemoteHostIndex(work).allRemoteHostIds
      let removedChanged = false
      const checkCandidate = (id: string) => {
        if (
          !authoritativeIds.has(id) &&
          !newerLiveCloudHosts.has(id) &&
          presentLocalRemoteHosts.has(id) &&
          !confirmedRemovedCloudHostIds.has(id)
        ) {
          confirmedRemovedCloudHostIds.add(id)
          removedReceiptHosts.add(id)
          removedChanged = true
        }
      }
      for (const id of collectScopedLocalRemoteHosts(work)) checkCandidate(id)
      for (const id of deviceIndex.deletedDeviceIds) checkCandidate(id)
      if (removedChanged) confirmedRemovedCloudHostIdsRevision++
      scheduleUncheckedUnscopedHostRefresh(
        work,
        authoritativeIds,
        newerLiveCloudHosts,
        checkedDeletedCandidateIds
      )
    }
    pruneConfirmedRemovedHostsToLocalWork(work)
  }
  let cloudRuntimeState: CloudRuntimeState = transport.cloudBackgroundApi
    ? createCloudRuntimeStateWithCache(cachedRemoteRuntimeWork.runtimeWork)
    : EMPTY_CLOUD_RUNTIME_STATE
  let deviceInventory: CloudWorkCheckStatus = 'idle'
  let lastSettledDeviceInventory: CloudWorkCheckStatus = 'idle'
  let cloudWorkStatus = selectCloudWorkStatus(cloudRuntimeState, deviceInventory)
  const sameCloudWorkStatus = (left: CloudWorkStatus, right: CloudWorkStatus) =>
    left.availability === right.availability &&
    left.deviceInventory === right.deviceInventory &&
    left.error === right.error &&
    left.updatedAt === right.updatedAt &&
    left.checks.teams === right.checks.teams &&
    left.checks.devices === right.checks.devices &&
    left.checks.runtimeWork === right.checks.runtimeWork
  const publishCloudWorkStatus = () => {
    const next = selectCloudWorkStatus(cloudRuntimeState, deviceInventory)
    if (sameCloudWorkStatus(cloudWorkStatus, next)) return
    cloudWorkStatus = next
    listeners.forEach(listener => listener())
  }
  const updateCloudRuntimeState = (next: CloudRuntimeState) => {
    cloudRuntimeState = next
    publishCloudWorkStatus()
  }
  const setDeviceInventory = (status: CloudWorkCheckStatus, publish = true) => {
    if (deviceInventory === status) return
    deviceInventory = status
    if (status !== 'syncing') lastSettledDeviceInventory = status
    if (publish) publishCloudWorkStatus()
  }
  const startDeviceInventorySync = () => {
    if (deviceInventory === 'idle' || deviceInventory === 'unavailable') {
      setDeviceInventory('syncing')
    }
  }
  const settleDeviceInventory = (result: PromiseSettledResult<DeviceInfo[]>, publish = true) =>
    setDeviceInventory(
      result.status === 'rejected' ? 'unavailable' : result.value.length ? 'available' : 'empty',
      publish
    )
  let cloudBackgroundRequest: CloudBackgroundRequest | null = null
  let workListRefreshRevision = 0
  let deviceListRevision = 0
  let cloudDeviceRevision = 0
  let cloudDeviceRefresh: AbortController | null = null
  const cancelCloudBackground = () => {
    const request = cloudBackgroundRequest
    cloudBackgroundRequest = null
    request?.controller.abort()
    if (request?.coordinatesInventory && !cloudDeviceRefresh && deviceInventory === 'syncing') {
      setDeviceInventory(
        lastSettledDeviceInventory === 'idle' ? 'unavailable' : lastSettledDeviceInventory
      )
    }
  }
  let runtimeLoadGeneration = 0
  let invalidatedThrough = 0
  let lastProjectMutationRevision = 0
  const localRuntimeWork = createLocalRuntimeWorkProjection()
  const runtimeTaskTitleOverrides = new Map<
    string,
    { address: RuntimeTaskAddress; title: string }
  >()
  const runtimeTaskPinOverrides = new Map<
    string,
    { request: RuntimeTaskPinRequest; base: boolean; requestId: number }
  >()
  let runtimeTaskPinRequestId = 0
  const supervisorSnapshots = new RuntimeSupervisorSnapshots()
  const archivedTasks = createArchivedTaskIndex()
  // A list can confirm removal before a creation response reaches another client.
  // Only a restore event can make a late receipt valid again.
  const archivedReceiptKeys = new Set<string>()
  const restoreTask = (address: RuntimeTaskAddress) => {
    archivedReceiptKeys.delete(getRuntimeTaskLifecycleKey(address))
    archivedTasks.release(address)
  }
  // Hidden workbenches keep their last rendered inventory until activation.
  const pendingCreations = new Map<string, CreatedRuntimeTask>()
  const applyRuntimeTaskOverrides = (
    runtimeWork: RuntimeWorkListResponse,
    confirmExecutorState = false,
    supervisorRequestRevision = supervisorSnapshots.capture()
  ) => {
    let next = supervisorSnapshots.preserve(runtimeWork, supervisorRequestRevision)
    runtimeTaskTitleOverrides.forEach((override, key) => {
      const task = findRuntimeTask(runtimeWork, override.address)
      if (confirmExecutorState && task?.title === override.title) {
        runtimeTaskTitleOverrides.delete(key)
        return
      }
      next = updateRuntimeWorkTaskTitle(next, override.address, override.title) ?? next
    })
    runtimeTaskPinOverrides.forEach((override, key) => {
      const task = findRuntimeTaskForPinRequest(runtimeWork, override.request)
      if (confirmExecutorState && task && Boolean(task.pinned) === override.request.pinned) {
        runtimeTaskPinOverrides.delete(key)
        return
      }
      next = updateRuntimeWorkTaskPinned(next, override.request) ?? next
    })
    return next
  }

  const markRuntimeTasksArchived = (addresses: RuntimeTaskAddress[]) => {
    if (!isActive()) return

    if (cachedRemoteRuntimeWork.ownershipKey !== cacheScope || addresses.length === 0) return
    for (const address of addresses) pendingCreations.delete(getRuntimeTaskLifecycleKey(address))
    archivedTasks.add(addresses)
    const archivedAddresses = archivedTasks.items
    const runtimeWork = writeCachedRemoteRuntimeWork(
      cacheScope,
      removeRuntimeTasks(cachedRemoteRuntimeWork.runtimeWork, archivedAddresses),
      readState().devices
    )
    cachedRemoteRuntimeWork = { ownershipKey: cacheScope, runtimeWork }
    updateCloudRuntimeState(removeRuntimeTasksFromCloudState(cloudRuntimeState, archivedAddresses))
    dispatch({ type: 'runtime_tasks_archived', addresses: archivedAddresses })
  }

  const releaseConfirmedArchivedRuntimeTasks = (runtimeWork: RuntimeWorkListResponse) => {
    for (const address of archivedTasks.items)
      if (!runtimeWorkContainsTask(runtimeWork, address)) archivedTasks.release(address)
  }

  const pruneStaleCloudRuntimeWorkCache = (
    cloudDevices: DeviceInfo[],
    nextCloudState: CloudRuntimeState
  ): CloudRuntimeState => {
    const prunedCache = filterUnknownRemoteRuntimeWork(
      cachedRemoteRuntimeWork.runtimeWork,
      cloudDevices
    )
    if (prunedCache !== cachedRemoteRuntimeWork.runtimeWork) {
      cachedRemoteRuntimeWork = {
        ownershipKey: cacheScope,
        runtimeWork: writeCachedRemoteRuntimeWork(cacheScope, prunedCache, cloudDevices),
      }
    }
    return filterUnknownCloudStateRuntimeWork(nextCloudState, cloudDevices)
  }

  let visibleRuntimeWorkCache: {
    localRuntimeWork: RuntimeWorkListResponse
    cloudSnapshotWork: RuntimeWorkListResponse | null
    hasCloudApi: boolean
    canPrune: boolean
    authoritativeDeviceSignature: string
    devices: DeviceInfo[] | undefined
    archivedAddresses: RuntimeTaskAddress[]
    result: RuntimeWorkListResponse
  } | null = null

  const selectVisibleRuntimeWork = (
    localWork: RuntimeWorkListResponse,
    nextCloudState: CloudRuntimeState,
    devices?: DeviceInfo[]
  ) => {
    const cloudSnapshotWork = selectCloudRuntimeSnapshot(nextCloudState)?.runtimeWork ?? null
    const hasCloudApi = Boolean(transport.cloudBackgroundApi)
    const canPrune = hasCloudApi && canPruneUnknownRemoteHosts(nextCloudState)
    const authoritativeDevices = canPrune
      ? selectAuthoritativeCloudDevices(nextCloudState)
      : undefined
    const authoritativeDeviceSignature = authoritativeDevices
      ? getRemoteDeviceInventoryIndex(authoritativeDevices).signature
      : ''
    if (
      visibleRuntimeWorkCache &&
      visibleRuntimeWorkCache.localRuntimeWork === localWork &&
      visibleRuntimeWorkCache.cloudSnapshotWork === cloudSnapshotWork &&
      visibleRuntimeWorkCache.hasCloudApi === hasCloudApi &&
      visibleRuntimeWorkCache.canPrune === canPrune &&
      visibleRuntimeWorkCache.authoritativeDeviceSignature === authoritativeDeviceSignature &&
      visibleRuntimeWorkCache.archivedAddresses === archivedTasks.items &&
      (visibleRuntimeWorkCache.devices === devices ||
        (Boolean(visibleRuntimeWorkCache.devices) &&
          Boolean(devices) &&
          !haveDevicesChangedForRuntimeWork(visibleRuntimeWorkCache.devices!, devices!)))
    ) {
      return visibleRuntimeWorkCache.result
    }
    const scopedLocalWork = hasCloudApi
      ? filterForeignAccountRemoteRuntimeWork(localWork, cacheScope)
      : localWork
    const runtimeWork = selectRuntimeWorkView(scopedLocalWork, nextCloudState, devices)
    const visibleRuntimeWork = !hasCloudApi
      ? filterDisconnectedRemoteRuntimeWork(runtimeWork)
      : canPrune && authoritativeDevices
        ? filterUnknownRemoteRuntimeWork(runtimeWork, authoritativeDevices)
        : runtimeWork
    const result =
      archivedTasks.items.length > 0
        ? removeRuntimeTasks(visibleRuntimeWork, archivedTasks.items)
        : visibleRuntimeWork
    visibleRuntimeWorkCache = {
      localRuntimeWork: localWork,
      cloudSnapshotWork,
      hasCloudApi,
      canPrune,
      authoritativeDeviceSignature,
      devices,
      archivedAddresses: archivedTasks.items,
      result,
    }
    return result
  }

  const refreshCloudBackgroundData = async function refreshCloudBackgroundData(
    baseDevices: DeviceInfo[],
    baseRuntimeWork: RuntimeWorkListResponse,
    options: CloudBackgroundRefreshOptions
  ): Promise<void> {
    if (!isActive()) return
    const ownerIsCurrent = captureOwner()
    const backgroundApi = transport.cloudBackgroundApi
    if (!backgroundApi) return
    const previousRequest = cloudBackgroundRequest
    if (queueWorkRefreshAfterInventory(previousRequest, options.refreshDevices !== false)) return
    const supervisorRequestRevision = supervisorSnapshots.capture()
    const activeChecks: CloudWorkCheckKey[] = []
    const refreshTeams =
      options.refreshDevices !== false ||
      (options.recoveredInventory && cloudWorkStatus.checks.teams === 'unavailable')
    const refreshWork =
      options.trigger !== 'device-event' || cloudWorkStatus.checks.runtimeWork === 'unavailable'
    if (refreshTeams && backgroundApi.listTeams) activeChecks.push('teams')
    const listCloudDevices = options.refreshDevices !== false && backgroundApi.listDevices
    if (listCloudDevices) activeChecks.push('devices')
    if (refreshWork && backgroundApi.listRuntimeWork) activeChecks.push('runtimeWork')

    if (activeChecks.length === 0) return
    const inFlightRevision = cloudRuntimeState.inFlightRevision
    previousRequest?.controller.abort()
    if (inFlightRevision != null) {
      updateCloudRuntimeState(abandonCloudRuntimeSync(cloudRuntimeState, inFlightRevision))
    }
    // The hybrid API shares the device discovery result within this signal.
    const controller = options.recoveredInventory ?? new AbortController()
    const request: CloudBackgroundRequest = {
      controller,
      coordinatesInventory: options.refreshDevices !== false || !!options.recoveredInventory,
      workRefreshQueued: false,
      acceptsWork: activeChecks.includes('runtimeWork'),
    }
    cloudBackgroundRequest = request
    const isCurrentRefresh = () =>
      ownerIsCurrent() && cloudBackgroundRequest === request && !controller.signal.aborted

    try {
      const startedState = startCloudRuntimeSync(
        cloudRuntimeState,
        options?.trigger ?? 'manual-refresh',
        activeChecks
      )
      updateCloudRuntimeState(startedState)
      const revision = startedState.inFlightRevision

      const localWorkReady = options.localWorkReady ?? Promise.resolve()
      const teamsRequest = localWorkReady.then(() =>
        isCurrentRefresh() && activeChecks.includes('teams')
          ? timedWorkbenchBootstrapRequest(
              'cloudTeams',
              () => backgroundApi.listTeams?.({ signal: controller.signal }) ?? Promise.resolve([]),
              CLOUD_BACKGROUND_REQUEST_TIMEOUT_MS,
              controller.signal
            )
          : undefined
      )
      if (listCloudDevices) {
        cloudDeviceRefresh?.abort()
        cloudDeviceRefresh = null
        cloudDeviceRevision++
        startDeviceInventorySync()
      }
      const inventoryRevision = cloudDeviceRevision
      const candidateDeletedDeviceIds = listCloudDevices
        ? collectCandidateDeletedDeviceIds(localRuntimeWork.getInventory())
        : []
      const deviceFetchBaseline = listCloudDevices
        ? captureDeviceFetchBaseline(options?.trigger === 'bootstrap', candidateDeletedDeviceIds)
        : null
      const devicesRequest = listCloudDevices
        ? readCloudDevices(listCloudDevices, controller.signal, candidateDeletedDeviceIds)
        : Promise.resolve(undefined)
      const runtimeWorkRequest = localWorkReady.then(() =>
        isCurrentRefresh() && activeChecks.includes('runtimeWork')
          ? timedWorkbenchBootstrapRequest(
              'cloudRuntimeWork',
              () =>
                backgroundApi.listRuntimeWork?.({ signal: controller.signal }) ??
                Promise.resolve(EMPTY_RUNTIME_WORK),
              CLOUD_BACKGROUND_REQUEST_TIMEOUT_MS,
              controller.signal
            )
          : undefined
      )
      const loadedDevices = await devicesRequest
      const ownsDeviceResult = () => inventoryRevision === cloudDeviceRevision
      const canApplyLoadedDevices = Boolean(
        isCurrentRefresh() &&
        !options?.isCancelled?.() &&
        revision != null &&
        cloudRuntimeState.inFlightRevision === revision &&
        transport.cloudBackgroundApi === backgroundApi &&
        ownsDeviceResult() &&
        loadedDevices
      )
      if (loadedDevices && ownsDeviceResult() && isCurrentRefresh() && !options.isCancelled?.())
        settleDeviceInventory(loadedDevices, !canApplyLoadedDevices)

      if (canApplyLoadedDevices && loadedDevices && revision != null) {
        if (loadedDevices.status === 'rejected') {
          updateCloudRuntimeState(
            updateCloudRuntimeDevices(cloudRuntimeState, revision, loadedDevices)
          )
        } else {
          const previousHadAuthoritative = canPruneUnknownRemoteHosts(cloudRuntimeState)
          const previousSignature = latestAuthoritativeDeviceSignature
          const previousDeletedSignature = latestAuthoritativeDeletedSignature
          const { nextDeviceIndex, removedChanged } = recordAuthoritativeCloudDevices(
            loadedDevices.value,
            deviceFetchBaseline ?? captureDeviceFetchBaseline(options?.trigger === 'bootstrap')
          )
          const inventoryUnchanged =
            previousHadAuthoritative &&
            previousSignature === nextDeviceIndex.signature &&
            previousDeletedSignature === nextDeviceIndex.deletedSignature
          const needsUnknownPrune = !inventoryUnchanged || removedChanged
          let nextCloudState = updateCloudRuntimeDevices(cloudRuntimeState, revision, loadedDevices)
          if (needsUnknownPrune) {
            nextCloudState = pruneStaleCloudRuntimeWorkCache(loadedDevices.value, nextCloudState)
          }
          updateCloudRuntimeState(nextCloudState)
          const previousVisibleDevices = readState().devices
          const devices = resolveDeviceListWithCache(
            cacheScope,
            selectVisibleDevices(currentLocalDevices(baseDevices), nextCloudState),
            { useCacheFallback: false }
          )
          dispatch({
            type: 'devices_refreshed',
            authoritative: true,
            devices,
            registeredDeviceNames: readRegisteredDeviceNames(loadedDevices.value),
            standaloneDeviceId: resolveCurrentStandaloneDeviceId(devices),
          })
          const currentWork = readState().runtimeWork
          if (
            localRuntimeWork.hasInventory() &&
            currentWork &&
            ((needsUnknownPrune && hasUnknownRemoteRuntimeWork(currentWork, loadedDevices.value)) ||
              haveDevicesChangedForRuntimeWork(previousVisibleDevices, devices))
          ) {
            const localWork = localRuntimeWork.get()
            if (localWork) {
              dispatch({
                type: 'runtime_work_refreshed',
                projectionOnly: true,
                runtimeWork: selectVisibleRuntimeWork(localWork, nextCloudState, devices),
              })
            }
          }
        }
      }

      const [teamsResult, workResult] = await Promise.all([teamsRequest, runtimeWorkRequest])
      const runtimeWorkResult = request.acceptsWork ? workResult : undefined

      if (
        !isCurrentRefresh() ||
        options?.isCancelled?.() ||
        revision == null ||
        cloudRuntimeState.inFlightRevision !== revision ||
        transport.cloudBackgroundApi !== backgroundApi
      ) {
        if (isCurrentRefresh() && revision != null) {
          updateCloudRuntimeState(abandonCloudRuntimeSync(cloudRuntimeState, revision))
        }
        return
      }

      const devicesResult = ownsDeviceResult() ? loadedDevices : undefined
      const latestLocalRuntimeWork = applyRuntimeTaskOverrides(
        localRuntimeWork.get() ?? baseRuntimeWork
      )
      const filteredRuntimeWorkResult =
        runtimeWorkResult?.status === 'fulfilled'
          ? {
              status: 'fulfilled' as const,
              value: applyRuntimeTaskOverrides(
                runtimeWorkResult.value,
                false,
                supervisorRequestRevision
              ),
            }
          : runtimeWorkResult
      if (filteredRuntimeWorkResult?.status === 'fulfilled') {
        releaseConfirmedArchivedRuntimeTasks(
          mergeRuntimeWorkLists(latestLocalRuntimeWork, filteredRuntimeWorkResult.value, {
            devices:
              devicesResult?.status === 'fulfilled'
                ? [...localDeviceSnapshot(baseDevices), ...devicesResult.value]
                : baseDevices,
          })
        )
      }

      const authoritativeDevicesForCache =
        devicesResult?.status === 'fulfilled'
          ? devicesResult.value
          : canPruneUnknownRemoteHosts(cloudRuntimeState)
            ? selectAuthoritativeCloudDevices(cloudRuntimeState)
            : undefined
      const reconciledRuntimeWorkResult =
        filteredRuntimeWorkResult?.status === 'fulfilled'
          ? {
              status: 'fulfilled' as const,
              value: reconcileCachedRemoteRuntimeWork(
                cachedRemoteRuntimeWork.runtimeWork,
                removeRuntimeTasks(filteredRuntimeWorkResult.value, archivedTasks.items),
                authoritativeDevicesForCache
              ),
            }
          : runtimeWorkResult
      if (reconciledRuntimeWorkResult?.status === 'fulfilled') {
        liveCloudWorkGeneration++
        latestLiveCloudRuntimeWork = reconciledRuntimeWorkResult.value
        cachedRemoteRuntimeWork = {
          ownershipKey: cacheScope,
          runtimeWork: writeCachedRemoteRuntimeWork(
            cacheScope,
            reconciledRuntimeWorkResult.value,
            authoritativeDevicesForCache
          ),
        }
      }

      const nextCloudState = finishCloudRuntimeSync(cloudRuntimeState, revision, {
        teams: teamsResult,
        devices: devicesResult,
        runtimeWork: reconciledRuntimeWorkResult,
      })
      updateCloudRuntimeState(nextCloudState)

      const devices = resolveDeviceListWithCache(
        cacheScope,
        selectVisibleDevices(
          devicesResult?.status === 'fulfilled' || !ownsDeviceResult()
            ? currentLocalDevices(readState().devices)
            : baseDevices,
          nextCloudState
        ),
        { useCacheFallback: ownsDeviceResult() && devicesResult?.status !== 'fulfilled' }
      )
      const runtimeWork = selectVisibleRuntimeWork(latestLocalRuntimeWork, nextCloudState, devices)

      dispatch({
        type: 'lists_refreshed',
        projectionOnly: runtimeWorkResult?.status !== 'fulfilled',
        projects: options?.projects ?? [],
        devices,
        runtimeWork,
        standaloneDeviceId: resolveCurrentStandaloneDeviceId(devices),
      })
      if (
        !devicesResult &&
        reconciledRuntimeWorkResult?.status === 'fulfilled' &&
        backgroundApi?.listDevices &&
        hasUnknownRemoteRuntimeWork(reconciledRuntimeWorkResult.value, devices)
      ) {
        void refreshCloudDeviceInventory(backgroundApi.listDevices)
      }
    } finally {
      if (cloudBackgroundRequest === request) {
        const followUp = isCurrentRefresh() && !options.isCancelled?.()
        cloudBackgroundRequest = null
        controller.abort()
        if (followUp && (request.workRefreshQueued || request.pendingRecovery)) {
          await refreshCloudBackgroundData(
            readState().devices,
            localRuntimeWork.get() ?? baseRuntimeWork,
            {
              ...options,
              refreshDevices: false,
              recoveredInventory: request.pendingRecovery,
              trigger: request.workRefreshQueued ? 'manual-refresh' : 'device-event',
            }
          )
        }
      }
    }
  }

  const loadLocalRuntimeWork = async function loadLocalRuntimeWork(
    preferCached: boolean,
    isCurrent: () => boolean,
    onPublished?: () => void
  ): Promise<RuntimeWorkListResponse | undefined> {
    const executorClient = transport.executorClient
    const revision = ++workListRefreshRevision
    const generation = ++runtimeLoadGeneration
    const supervisorRevision = supervisorSnapshots.capture()
    dispatch({ type: 'runtime_work_load_started' })
    const result = await timedWorkbenchBootstrapRequest(
      'runtimeWork',
      executorClient.runtime.listRuntimeWork(preferCached ? { preferCached: true } : undefined)
    )
    const e2eConfig = getDesktopE2ERuntimeConfig()
    if (e2eConfig.controlUrl && !e2eConfig.disabled) {
      logRuntimeTaskCreateStage('local-work-snapshot-received', {
        preferCached,
        currentScope: isCurrent(),
        revision,
        currentRevision: workListRefreshRevision,
        generation,
        currentGeneration: runtimeLoadGeneration,
        status: result.status,
      })
    }
    if (!isCurrent() || generation <= invalidatedThrough) return
    const latest = revision === workListRefreshRevision
    // Publish the first usable inventory while a newer refresh is in flight.
    // A project mutation or a result already on screen still supersedes it.
    if (
      !latest &&
      (!preferCached ||
        result.status !== 'fulfilled' ||
        localRuntimeWork.hasInventory() ||
        lastProjectMutationRevision > revision)
    ) {
      if (generation === runtimeLoadGeneration)
        return loadLocalRuntimeWork(false, isCurrent, onPublished)
      return
    }
    if (result.status === 'rejected') {
      dispatch({
        type: 'runtime_work_load_failed',
        error: result.reason instanceof Error ? result.reason.message : String(result.reason),
      })
      return
    }
    const runtimeWork = applyRuntimeTaskOverrides(result.value, latest, supervisorRevision)
    localRuntimeWork.replace(runtimeWork)
    reconcileLocalWorkWithPendingBootstrapDevices(runtimeWork)
    if (latest && !transport.cloudBackgroundApi?.listRuntimeWork)
      releaseConfirmedArchivedRuntimeTasks(runtimeWork)
    const { devices, runtimeWorkLoad } = readState()
    dispatch({
      type: 'runtime_work_refreshed',
      runtimeWork: selectVisibleRuntimeWork(runtimeWork, cloudRuntimeState, devices),
      loadPhase: latest ? 'ready' : runtimeWorkLoad.phase === 'loading' ? 'refreshing' : undefined,
    })
    onPublished?.()
    return runtimeWork
  }

  const readCloudDevices = (
    list: ListCloudDevices,
    signal?: AbortSignal,
    deletedDeviceIds?: readonly string[]
  ) =>
    timedWorkbenchBootstrapRequest(
      'cloudDevices',
      () =>
        list({
          signal,
          ...(deletedDeviceIds && deletedDeviceIds.length > 0 ? { deletedDeviceIds } : {}),
        }),
      CLOUD_BACKGROUND_REQUEST_TIMEOUT_MS,
      signal
    )

  const startBootstrap = (transportChanged: boolean) => {
    const executorClient = transport.executorClient
    const isCurrent = captureOwner()
    const deviceRevision = ++deviceListRevision
    const traceId = createModelLoadingTrace()
    const startedAt = nowMs()
    logModelLoading(traceId, 'bootstrap.devices_started')
    logModelLoading(traceId, 'bootstrap.tasks_started', { transportChanged })
    const localWorkReady = loadLocalRuntimeWork(true, isCurrent)
      .then(runtimeWork => {
        logModelLoading(traceId, 'bootstrap.tasks_received', {
          elapsedMs: Math.round(nowMs() - startedAt),
          ok: Boolean(runtimeWork),
          cancelled: !isCurrent(),
        })
      })
      .catch(error => console.error('[Wework] Workbench task bootstrap failed', error))
    const devicesRequest = timedWorkbenchBootstrapRequest(
      'devices',
      executorClient.commands.listDevices()
    ).then(result => {
      if (!isCurrent() || deviceRevision !== deviceListRevision) return
      if (!transport.cloudBackgroundApi?.listDevices) settleDeviceInventory(result)
      if (result.status === 'fulfilled') updateRawLocalDevices(result.value)
      const devices = resolveDeviceListWithCache(
        cacheScope,
        result.status === 'fulfilled' ? result.value : [],
        {
          useCacheFallback: result.status !== 'fulfilled',
        }
      )

      dispatch({
        type: 'bootstrapped',
        user: readUser(),
        projects: [],
        devices,
        standaloneDeviceId: readState().standaloneDeviceId
          ? resolveCurrentStandaloneDeviceId(devices)
          : getRememberedStandaloneDeviceId(readUser(), devices),
      })
      const localWork = localRuntimeWork.get()
      if (localWork) {
        dispatch({
          type: 'runtime_work_refreshed',
          projectionOnly: true,
          runtimeWork: selectVisibleRuntimeWork(localWork, cloudRuntimeState, devices),
        })
      }
      logModelLoading(traceId, 'bootstrap.devices_finished', {
        elapsedMs: Math.round(nowMs() - startedAt),
        ok: result.status === 'fulfilled',
        cancelled: false,
      })
      return devices
    })
    // Cloud inventory can load while local task discovery is still pending.
    void devicesRequest
      .then(devices => {
        if (!isCurrent() || !devices || deviceRevision !== deviceListRevision) return
        return refreshCloudBackgroundData(devices, localRuntimeWork.get() ?? EMPTY_RUNTIME_WORK, {
          projects: [],
          trigger: 'bootstrap',
          localWorkReady,
          isCancelled: () => !isCurrent(),
        })
      })
      .catch(error => console.error('[Wework] Workbench background bootstrap failed', error))
  }

  const refreshWorkLists: RefreshWorkLists = async options => {
    if (!isActive()) return
    const executorClient = transport.executorClient
    const state = readState()
    const user = readUser()
    const isCurrent = captureOwner()
    options?.unarchivedTasks?.forEach(restoreTask)
    // A send may span device updates. Decide against the current inventory.
    const policy = options?.refreshDevices
    const refreshDeviceList =
      typeof policy === 'object'
        ? !isWorkbenchDeviceOnline(findWorkbenchDevice(state.devices, policy.unlessOnline))
        : policy !== false
    const deviceRevision = refreshDeviceList ? ++deviceListRevision : deviceListRevision
    const ownsDeviceRead = () => isCurrent() && deviceRevision === deviceListRevision
    const reportsDeviceInventory = !transport.cloudBackgroundApi?.listDevices
    const devicesRequest = !refreshDeviceList
      ? Promise.resolve(readState().devices)
      : loadDevicesForRefresh(executorClient, cacheScope)
          .then(rawDevices => {
            if (!ownsDeviceRead()) return
            if (reportsDeviceInventory)
              settleDeviceInventory({ status: 'fulfilled', value: rawDevices })
            updateRawLocalDevices(rawDevices)
            const devices = resolveDeviceListWithCache(cacheScope, rawDevices, {
              useCacheFallback: false,
            })
            const visibleDevices = selectVisibleDevices(devices, cloudRuntimeState)

            dispatch({
              type: 'devices_refreshed',
              devices: visibleDevices,
              user,
              standaloneDeviceId: resolveCurrentStandaloneDeviceId(visibleDevices),
            })
            return devices
          })
          .catch(error => {
            if (!ownsDeviceRead()) return
            if (reportsDeviceInventory) settleDeviceInventory({ status: 'rejected', reason: error })
            throw error
          })
    const runtimeRequest = loadLocalRuntimeWork(false, isCurrent, options?.onRuntimeWorkRefreshed)
    const refreshRevision = workListRefreshRevision
    const results = await Promise.allSettled([devicesRequest, runtimeRequest])
    if (!isCurrent() || refreshRevision !== workListRefreshRevision) return
    const devicesResult = results[0]
    if (
      options?.syncCloud !== false &&
      devicesResult.status === 'fulfilled' &&
      devicesResult.value
    ) {
      void refreshCloudBackgroundData(
        refreshDeviceList ? devicesResult.value : readState().devices,
        localRuntimeWork.get() ?? EMPTY_RUNTIME_WORK,
        {
          projects: state.projects,
          trigger: 'manual-refresh',
          refreshDevices: refreshDeviceList,
          isCancelled: () => !isCurrent(),
        }
      ).catch(error => console.error('[Wework] Workbench cloud refresh failed', error))
    }
    if (devicesResult.status === 'rejected') throw devicesResult.reason
  }

  // Hidden tabs retain accepted reads, but changes need only one fresh read on return.
  let viewActive = false
  let workInvalidated = false
  const refreshQueue = createRuntimeWorkRefreshQueue(async () => {
    if (!started) return
    if (!viewActive) {
      workInvalidated = true
      return
    }
    await refreshWorkLists({ refreshDevices: false })
  })
  const invalidateWork = (restored?: RuntimeTaskAddress, archived?: RuntimeTaskAddress) => {
    if (archived) {
      const key = getRuntimeTaskLifecycleKey(archived)
      pendingCreations.delete(key)
      archivedReceiptKeys.add(key)
      archivedTasks.add([archived])
      // Let the existing archive refresh remove this row, even before its first listing.
      const task: PendingInventoryTask | null = findRuntimeTask(readState().runtimeWork, archived)
      if (task?.awaitingInventory) {
        const released: PendingInventoryTask = {
          ...task,
          awaitingInventory: false,
          optimistic: false,
        }
        dispatch({ type: 'runtime_task_snapshot_updated', address: archived, task: released })
      }
    }
    if (restored) restoreTask(restored)
    if (viewActive) return refreshQueue.refresh()
    invalidatedThrough = runtimeLoadGeneration
    workListRefreshRevision++
    workInvalidated = true
    return Promise.resolve()
  }

  const markRuntimeProjectRemoved = (
    projectId: number,
    workspace?: { deviceId: string; workspacePath: string }
  ) => {
    if (!isActive()) return

    if (cachedRemoteRuntimeWork.ownershipKey !== cacheScope) return
    const normalizedWorkspace = workspace
      ? {
          deviceId: workspace.deviceId.trim(),
          workspacePath: normalizeRuntimeWorkspacePath(workspace.workspacePath),
        }
      : undefined
    const selection = readState()
    const removal = createRuntimeProjectRemoval(
      selection.runtimeWork,
      projectId,
      normalizedWorkspace,
      { devices: selection.devices }
    )
    const localWork = localRuntimeWork.get()
    const nextLocal = localWork ? removeRuntimeProject(localWork, removal) : null
    const cached = removeRuntimeProject(cachedRemoteRuntimeWork.runtimeWork, removal)
    const nextCloud = removeRuntimeProjectFromCloudState(cloudRuntimeState, removal)
    const visible = selection.runtimeWork
      ? removeRuntimeProject(selection.runtimeWork, removal)
      : null
    const removesSelection = isRuntimeProjectSelectionRemoved(selection, projectId, visible)
    cancelCloudBackground()
    lastProjectMutationRevision = ++workListRefreshRevision
    localRuntimeWork.replace(nextLocal)
    cachedRemoteRuntimeWork = {
      ...cachedRemoteRuntimeWork,
      runtimeWork: writeCachedRemoteRuntimeWork(cacheScope, cached, removal.devices),
    }
    updateCloudRuntimeState(nextCloud)
    dispatch({ type: 'runtime_project_removed', removal })
    const activeRoute = parseRuntimeTaskRoute(
      stripAppBasePath(window.location.pathname),
      window.location.search
    )
    if (
      removesSelection &&
      (observation.canNavigate?.() ?? true) &&
      activeRoute &&
      isSameRuntimeTaskAddress(selection.currentRuntimeTask, activeRoute)
    )
      navigateTo('/')
  }

  const refreshCloudDeviceInventory = async (list: ListCloudDevices) => {
    const isCurrent = captureOwner()
    const revision = ++cloudDeviceRevision
    cloudDeviceRefresh?.abort()
    const controller = new AbortController()
    cloudDeviceRefresh = controller
    startDeviceInventorySync()
    const candidateDeletedDeviceIds = collectCandidateDeletedDeviceIds(
      localRuntimeWork.getInventory()
    )
    const deviceFetchBaseline = captureDeviceFetchBaseline(false, candidateDeletedDeviceIds)
    const result = await readCloudDevices(list, controller.signal, candidateDeletedDeviceIds)
    if (cloudDeviceRefresh === controller) cloudDeviceRefresh = null
    if (!isCurrent() || revision !== cloudDeviceRevision) return
    const recovering = lastSettledDeviceInventory === 'unavailable'
    // A pre-outage read may finish after several device retries. Only recover
    // its failures with the latest successful inventory, never a superseded one.
    if (cloudBackgroundRequest && (recovering || cloudBackgroundRequest.pendingRecovery)) {
      cloudBackgroundRequest.pendingRecovery =
        result.status === 'fulfilled' ? controller : undefined
    }
    settleDeviceInventory(result, false)
    const previousHadAuthoritative = canPruneUnknownRemoteHosts(cloudRuntimeState)
    const previousSignature = latestAuthoritativeDeviceSignature
    const previousDeletedSignature = latestAuthoritativeDeletedSignature
    const previousVisibleDevices = readState().devices
    let nextCloudState = applyCloudDeviceInventory(cloudRuntimeState, result)
    let needsUnknownPrune = false
    if (result.status === 'fulfilled') {
      const { nextDeviceIndex, removedChanged } = recordAuthoritativeCloudDevices(
        result.value,
        deviceFetchBaseline
      )
      const inventoryUnchanged =
        previousHadAuthoritative &&
        previousSignature === nextDeviceIndex.signature &&
        previousDeletedSignature === nextDeviceIndex.deletedSignature
      needsUnknownPrune = !inventoryUnchanged || removedChanged
      if (needsUnknownPrune) {
        nextCloudState = pruneStaleCloudRuntimeWorkCache(result.value, nextCloudState)
      }
    }
    updateCloudRuntimeState(nextCloudState)
    if (result.status === 'rejected') return
    const devices = resolveDeviceListWithCache(
      cacheScope,
      selectVisibleDevices(currentLocalDevices(previousVisibleDevices), nextCloudState),
      { useCacheFallback: false }
    )
    dispatch({
      type: 'devices_refreshed',
      authoritative: true,
      devices,
      registeredDeviceNames: readRegisteredDeviceNames(result.value),
      standaloneDeviceId: resolveCurrentStandaloneDeviceId(devices),
    })
    if (
      localRuntimeWork.hasInventory() &&
      (needsUnknownPrune || haveDevicesChangedForRuntimeWork(previousVisibleDevices, devices))
    ) {
      const localWork = localRuntimeWork.get()
      if (localWork) {
        dispatch({
          type: 'runtime_work_refreshed',
          projectionOnly: true,
          runtimeWork: selectVisibleRuntimeWork(localWork, nextCloudState, devices),
        })
      }
    }
    // A successful device-only retry is the first sign the gateway is back.
    // Publish devices immediately and recover failed reads without reloading local work.
    if (recovering && !cloudBackgroundRequest && isCurrent() && revision === cloudDeviceRevision) {
      void refreshCloudBackgroundData(devices, localRuntimeWork.get() ?? EMPTY_RUNTIME_WORK, {
        projects: readState().projects,
        trigger: 'device-event',
        refreshDevices: false,
        recoveredInventory: controller,
      }).catch(error => console.error('[Wework] Workbench cloud recovery failed', error))
    }
  }

  const refreshDevices = async (options?: {
    useCacheFallback?: boolean
    cloudOnly?: boolean
    devicesOnly?: boolean
  }) => {
    if (!isActive()) return
    const listCloudDevices = transport.cloudBackgroundApi?.listDevices
    if (options?.cloudOnly && listCloudDevices) return refreshCloudDeviceInventory(listCloudDevices)
    const executorClient = transport.executorClient
    const state = readState()
    const user = readUser()
    const isCurrent = captureOwner()
    const revision = ++deviceListRevision
    if (!listCloudDevices) startDeviceInventorySync()
    let devices: DeviceInfo[]
    try {
      devices = await loadDevicesForRefresh(
        executorClient,
        cacheScope,
        options?.cloudOnly ? { useCacheFallback: false } : options
      )
    } catch (error) {
      if (!isCurrent() || revision !== deviceListRevision) return
      if (!listCloudDevices) settleDeviceInventory({ status: 'rejected', reason: error })
      if (options?.cloudOnly) return
      throw error
    }
    if (!isCurrent() || revision !== deviceListRevision) return
    if (!listCloudDevices) settleDeviceInventory({ status: 'fulfilled', value: devices })
    updateRawLocalDevices(devices)
    const visibleDevices = resolveDeviceListWithCache(
      cacheScope,
      selectVisibleDevices(devices, cloudRuntimeState),
      { useCacheFallback: false }
    )

    dispatch({
      type: 'devices_refreshed',
      authoritative: options?.cloudOnly,
      devices: visibleDevices,
      user,
      standaloneDeviceId: resolveCurrentStandaloneDeviceId(visibleDevices),
    })
    if (options?.devicesOnly) return
    void refreshCloudBackgroundData(devices, state.runtimeWork ?? EMPTY_RUNTIME_WORK, {
      projects: state.projects,
      trigger: 'manual-refresh',
    }).catch(() => undefined)
  }

  const updateLocalRuntimeTaskTitle = (address: RuntimeTaskAddress, title: string) => {
    if (!isActive()) return

    runtimeTaskTitleOverrides.set(getRuntimeTaskLifecycleKey(address), {
      address,
      title,
    })
    localRuntimeWork.replace(updateRuntimeWorkTaskTitle(localRuntimeWork.get(), address, title))
  }

  const updateLocalRuntimeTaskPinned = (request: RuntimeTaskPinRequest): number | null => {
    if (!isActive()) return null

    const currentRuntimeWork = localRuntimeWork.get() ?? readState().runtimeWork
    const task = findRuntimeTaskForPinRequest(currentRuntimeWork, request)
    if (!task) return null

    const requestId = ++runtimeTaskPinRequestId
    const key = `${request.deviceId}\0${request.threadId}`
    runtimeTaskPinOverrides.set(key, {
      request,
      base: Boolean(task.pinned),
      requestId,
    })
    localRuntimeWork.replace(updateRuntimeWorkTaskPinned(localRuntimeWork.get(), request))

    dispatch({ type: 'runtime_task_pin_changed', ...request })
    return requestId
  }

  const rollbackLocalRuntimeTaskPinned = (
    request: RuntimeTaskPinRequest,
    requestId: number | null
  ) => {
    if (!isActive()) return

    if (requestId === null) return

    const key = `${request.deviceId}\0${request.threadId}`
    const override = runtimeTaskPinOverrides.get(key)
    if (!override || override.requestId !== requestId) return

    runtimeTaskPinOverrides.delete(key)
    const rollbackRequest = { ...request, pinned: override.base }
    localRuntimeWork.replace(updateRuntimeWorkTaskPinned(localRuntimeWork.get(), rollbackRequest))

    dispatch({ type: 'runtime_task_pin_changed', ...rollbackRequest })
  }

  const updateLocalRuntimeTaskSupervisor = (
    address: RuntimeTaskAddress,
    supervisor: RuntimeSupervisorState | null
  ) => {
    if (!isActive()) return

    supervisorSnapshots.update(address, supervisor)
    localRuntimeWork.replace(updateRuntimeWorkTask(localRuntimeWork.get(), address, { supervisor }))
    dispatch({
      type: 'runtime_task_supervisor_updated',
      address,
      supervisor,
    })
  }

  const applyPointTaskOverrides = (
    address: RuntimeTaskAddress,
    task: RuntimeTaskSummary,
    supervisorRequestRevision: number
  ): RuntimeTaskSummary => {
    const identity = { deviceId: address.deviceId, taskId: task.taskId }
    const taskKey = getRuntimeTaskLifecycleKey(identity)
    const supervisor = supervisorSnapshots.getNewerUpdate(identity, supervisorRequestRevision)
    const title = runtimeTaskTitleOverrides.get(taskKey)
    const threadId = getRuntimeTaskThreadId(task)
    const pinKey = threadId
      ? getRuntimeTaskLifecycleKey({ deviceId: address.deviceId, taskId: threadId })
      : null
    const pin = pinKey ? runtimeTaskPinOverrides.get(pinKey) : undefined
    const updates: Partial<RuntimeTaskSummary> = {}
    if (supervisor) updates.supervisor = supervisor.supervisor
    if (title?.title === task.title) runtimeTaskTitleOverrides.delete(taskKey)
    else if (title) updates.title = title.title
    if (pinKey && pin) {
      if (Boolean(task.pinned) === pin.request.pinned) runtimeTaskPinOverrides.delete(pinKey)
      else Object.assign(updates, runtimeTaskPinPatch(pin.request.pinned))
    }
    const next = Object.keys(updates).length
      ? normalizeRuntimeTaskSummary({ ...task, ...updates })
      : task
    return { ...next, optimistic: false }
  }

  const refreshRuntimeTask = async (address: RuntimeTaskAddress, settledTurnId?: string) => {
    if (!isActive()) return null
    const isCurrent = captureOwner()
    const executorClient = transport.executorClient
    const backgroundApi = transport.cloudBackgroundApi
    try {
      const supervisorRequestRevision = supervisorSnapshots.capture()
      // A native completion already carries the owning executor's snapshot.
      // Goal refreshes and project sessions must use their own authority.
      if (settledTurnId && !address.projectSession) {
        const current = stateSource.lifecycleStore.getTask(address)
        const task = current?.task
        if (
          current?.execution.phase === 'idle' &&
          task?.executionState?.phase === 'idle' &&
          task.executionState.latestTurnId === settledTurnId &&
          !task.optimistic &&
          !task.cachedProjection &&
          // Supervisor events update inventory independently of the native turn.
          !supervisorSnapshots.getNewerUpdate(address, 0)
        ) {
          return applyPointTaskOverrides(address, task, supervisorRequestRevision)
        }
      }
      const readTask = taskSnapshotReader(
        address,
        stateSource.lifecycleStore,
        executorClient.runtime.getRuntimeTask,
        observation.services.readProjectRuntimeTaskSnapshot
      )
      if (readTask) {
        const task = await readTask()
        if (!isCurrent() || !task) return null
        return address.projectSession
          ? task
          : applyPointTaskOverrides(address, task, supervisorRequestRevision)
      }
      if (address.projectSession) return null
      const device = readState().devices.find(item => item.device_id === address.deviceId)
      const listCloudRuntimeWork =
        device && isRemoteTaskDevice(device) ? backgroundApi?.listRuntimeWork : undefined
      const result = listCloudRuntimeWork
        ? await listCloudRuntimeWork()
        : await executorClient.runtime.listRuntimeWork()
      if (!isCurrent()) return null
      const runtimeWork = applyRuntimeTaskOverrides(result, true, supervisorRequestRevision)
      const task = findRuntimeTask(runtimeWork, address)
      if (!isCurrent() || !task) return null
      return {
        ...task,
        optimistic: false,
      }
    } catch (error) {
      if (!isCurrent()) return null
      throw error
    }
  }

  const updateLocalRuntimeTaskSnapshot = (
    address: RuntimeTaskAddress,
    task: RuntimeTaskSummary,
    expectedLifecycle: RuntimeTaskLifecycleSnapshot | null
  ) => {
    if (!isActive() || !stateSource.applyRuntimeTaskSnapshot(address, task, expectedLifecycle))
      return

    localRuntimeWork.apply(address, task)
  }

  const updateRuntimeProject = (update: RuntimeProjectUpdate) => {
    if (!isActive()) return

    if (cachedRemoteRuntimeWork.ownershipKey !== cacheScope) return
    lastProjectMutationRevision = ++workListRefreshRevision
    cancelCloudBackground()
    const projectUpdate = (work: RuntimeWorkListResponse) =>
      updateRuntimeWorkProject(work, update, readState().devices)
    const localWork = localRuntimeWork.get()
    if (localWork) localRuntimeWork.replace(projectUpdate(localWork))

    cachedRemoteRuntimeWork = {
      ownershipKey: cacheScope,
      runtimeWork: writeCachedRemoteRuntimeWork(
        cacheScope,
        projectUpdate(cachedRemoteRuntimeWork.runtimeWork)
      ),
    }
    const cloud = clearCloudRuntimeSync(cloudRuntimeState)
    updateCloudRuntimeState({
      ...cloud,
      current: cloud.current
        ? { ...cloud.current, runtimeWork: projectUpdate(cloud.current.runtimeWork) }
        : null,
      lastGood: cloud.lastGood
        ? { ...cloud.lastGood, runtimeWork: projectUpdate(cloud.lastGood.runtimeWork) }
        : null,
    })
    dispatch({ type: 'runtime_local_project_updated', ...update })
  }

  const getRuntimeWorkSnapshot = () => (isActive() ? readState().runtimeWork : null)
  let remoteHostRetentionCache: {
    localRuntimeWork: RuntimeWorkListResponse | null
    deviceSignature: string
    canPrune: boolean
    removedRevision: number
    result: RemoteHostRetentionPlan | undefined
  } | null = null
  const getRemoteHostRetention = (): RemoteHostRetentionPlan | undefined => {
    const canPrune =
      isActive() &&
      Boolean(transport.cloudBackgroundApi) &&
      canPruneUnknownRemoteHosts(cloudRuntimeState)
    const localWorkInventory = localRuntimeWork.getInventory()
    if (!canPrune || !localWorkInventory) {
      return undefined
    }
    const cloudDevices = selectAuthoritativeCloudDevices(cloudRuntimeState)
    const deviceSignature = getRemoteDeviceInventoryIndex(cloudDevices).signature
    if (
      remoteHostRetentionCache &&
      remoteHostRetentionCache.canPrune === canPrune &&
      remoteHostRetentionCache.localRuntimeWork === localWorkInventory &&
      remoteHostRetentionCache.deviceSignature === deviceSignature &&
      remoteHostRetentionCache.removedRevision === confirmedRemovedCloudHostIdsRevision
    ) {
      return remoteHostRetentionCache.result
    }
    const result = getPrunableRemoteHostRetention(localWorkInventory, cloudDevices, {
      accountScope: cacheScope,
      confirmedRemovedHostIds: confirmedRemovedCloudHostIds,
    })
    remoteHostRetentionCache = {
      localRuntimeWork: localWorkInventory,
      deviceSignature,
      canPrune,
      removedRevision: confirmedRemovedCloudHostIdsRevision,
      result,
    }
    return result
  }
  const getRemoteAccountScope = (): string | undefined =>
    transport.cloudBackgroundApi ? cacheScope : undefined
  const getAuthorizedRemoteHostIds = (): ReadonlySet<string> | undefined =>
    isActive() &&
    Boolean(transport.cloudBackgroundApi) &&
    canPruneUnknownRemoteHosts(cloudRuntimeState)
      ? latestKnownCloudHostIds
      : undefined
  const deviceDiscovery = new Map<boolean, Promise<void>>()
  const rejectsCreation = ({ workspace, task }: CreatedRuntimeTask) => {
    const address = { deviceId: workspace.deviceId, taskId: task.taskId }
    return (
      isRuntimeConversationArchived(address) ||
      archivedReceiptKeys.has(getRuntimeTaskLifecycleKey(address)) ||
      removedReceiptHosts.has(workspace.remoteHostId || workspace.deviceId) ||
      archivedTasks.has(address) ||
      archivedTasks.has({ ...address, workspacePath: workspace.workspacePath })
    )
  }
  const resolveCreation = (created: CreatedRuntimeTask): CreatedRuntimeTask | undefined => {
    if (!isActive() || rejectsCreation(created)) return
    const { identity, project, workspace, task } = created
    const address = { deviceId: workspace.deviceId, taskId: task.taskId }
    const device = findWorkbenchDevice(readState().devices, address.deviceId)
    const activeIdentity = device && getLocalRuntimeSourceIdentity(device)
    if (
      identity &&
      activeIdentity &&
      identity.runtimeInstanceId !== activeIdentity.runtimeInstanceId
    )
      return
    const current = stateSource.lifecycleStore.getTask(address)?.task
    const summary =
      current && !current.optimistic && !shouldReplaceRuntimeTaskProjection(current, task)
        ? current
        : task
    const resolved = {
      project,
      workspace:
        identity &&
        activeIdentity &&
        identity.deviceId === address.deviceId &&
        !workspace.remoteHostId &&
        workspace.workspaceSource !== 'remote'
          ? qualifyLocalRuntimeSource(workspace, identity)
          : workspace,
      task: summary,
    }
    const cloudOnly = Boolean(
      transport.cloudBackgroundApi?.listDevices &&
      !identity &&
      (!device || isRemoteTaskDevice(device))
    )
    if (!isWorkbenchDeviceOnline(device) && !deviceDiscovery.has(cloudOnly)) {
      const discovery = refreshDevices({ devicesOnly: true, cloudOnly })
        .catch(error => console.warn('[Wework] Failed to update devices after creation', error))
        .finally(() => {
          if (deviceDiscovery.get(cloudOnly) === discovery) deviceDiscovery.delete(cloudOnly)
        })
      deviceDiscovery.set(cloudOnly, discovery)
    }
    return resolved
  }
  const creations = createTaskPublication(cacheScope, (created, local) => {
    if (!isActive()) return
    if (local || viewActive) {
      const resolved = resolveCreation(created)
      if (resolved) dispatch({ type: 'runtime_task_created', ...resolved })
      return
    }
    const address = { deviceId: created.workspace.deviceId, taskId: created.task.taskId }
    pendingCreations.set(getRuntimeTaskLifecycleKey(address), created)
  })
  const commands = {
    publishCreatedTask(created: CreatedRuntimeTask) {
      if (!rejectsCreation(created)) creations.publish(created)
    },
    getRuntimeWorkSnapshot,
    getRemoteHostRetention,
    getRemoteAccountScope,
    getAuthorizedRemoteHostIds,
    updateRuntimeProject,
    markRuntimeTasksArchived,
    markRuntimeProjectRemoved,
    refreshWorkLists,
    refreshRuntimeTask,
    refreshDevices,
    updateLocalRuntimeTaskSupervisor,
    updateLocalRuntimeTaskSnapshot,
    updateLocalRuntimeTaskPinned,
    rollbackLocalRuntimeTaskPinned,
    updateLocalRuntimeTaskTitle,
  }
  const invalidateRequests = () => {
    pendingCreations.clear()
    deviceDiscovery.clear()
    ownerRevision++
    workListRefreshRevision++
    deviceListRevision++
    cloudDeviceRevision++
    cloudDeviceRefresh?.abort()
    cloudDeviceRefresh = null
    deviceInventory = 'idle'
    lastSettledDeviceInventory = 'idle'
    cancelCloudBackground()
    updateCloudRuntimeState(clearCloudRuntimeSync(cloudRuntimeState))
  }
  return {
    cacheScope,
    stateSource,
    commands,
    invalidateWork,
    getSnapshot: () => cloudWorkStatus,
    get cloudReadPending() {
      return cloudBackgroundRequest?.acceptsWork === true
    },
    setViewActive(active: boolean, staleInventory: boolean) {
      if (active === viewActive && !staleInventory) return
      // A request issued by the previous owner may settle after this activation.
      if (staleInventory) {
        invalidatedThrough = runtimeLoadGeneration
        // Keep device discovery and recovery alive while replacing only the stale work.
        if (cloudBackgroundRequest) cloudBackgroundRequest.acceptsWork = false
      }
      viewActive = active
      if (active && pendingCreations.size) {
        const inventory = readState().runtimeWork
        const additions: CreatedRuntimeTask[] = []
        for (const created of pendingCreations.values()) {
          const address = { deviceId: created.workspace.deviceId, taskId: created.task.taskId }
          if (findRuntimeTask(inventory, address)) continue
          const resolved = resolveCreation(created)
          if (resolved) additions.push(resolved)
        }
        pendingCreations.clear()
        if (additions.length)
          dispatch({ type: 'runtime_tasks_discovered', additions: groupCreatedTasks(additions) })
      }
      if (
        active &&
        started &&
        (staleInventory || workInvalidated || readState().runtimeWorkLoad.phase === 'error')
      ) {
        workInvalidated = false
        void refreshQueue
          .refresh()
          .catch(error => console.warn('[Wework] Failed to refresh changed runtime work', error))
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    stop() {
      if (!started) return
      started = false
      creations.stop()
      workInvalidated = false
      invalidateRequests()
    },
    observe(next: WorkbenchDataRefreshOptions) {
      const previousHasCloud = Boolean(transport.cloudBackgroundApi)
      const changed =
        transport.executorClient !== next.executorClient ||
        transport.cloudBackgroundApi !== next.services.cloudBackgroundApi
      observation = next
      transport = {
        executorClient: next.executorClient,
        cloudBackgroundApi: next.services.cloudBackgroundApi,
      }
      if (changed) invalidateRequests()
      if (!started || changed) {
        started = true
        creations.start()
        if (needsReset) {
          needsReset = false
          dispatch({ type: 'runtime_work_scope_reset' })
        }
        if (!projectionInitialized || previousHasCloud !== Boolean(transport.cloudBackgroundApi)) {
          projectionInitialized = true
          const cloud = transport.cloudBackgroundApi
            ? createCloudRuntimeStateWithCache(cachedRemoteRuntimeWork.runtimeWork)
            : EMPTY_CLOUD_RUNTIME_STATE
          updateCloudRuntimeState(cloud)
          const work = readState().runtimeWork
          if (work)
            dispatch({
              type: 'runtime_work_refreshed',
              runtimeWork: transport.cloudBackgroundApi
                ? selectRuntimeWorkView(
                    filterForeignAccountRemoteRuntimeWork(work, cacheScope),
                    cloud,
                    readState().devices
                  )
                : filterDisconnectedRemoteRuntimeWork(work),
            })
        }
        workInvalidated = false
        startBootstrap(changed)
      }
    },
  }
}
