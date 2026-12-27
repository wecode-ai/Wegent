import { canUseForRemoteProjectCreation, filterClaudeCodeDevices } from '@/lib/device-capabilities'
import { raceWithTimeout } from '@/lib/promise-timeout'
import { parseRuntimeRemoteProjectStateId } from '@/lib/runtime-project-identity'
import {
  getWorkbenchDeviceIds,
  mergeDeviceLists,
  readDeletedDeviceIds,
  readRegisteredDeviceNames,
} from '@/lib/workbench-device'
import { mergeRuntimeWorkLists } from './runtimeWorkMerge'
import type {
  DeviceInfo,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeWorkListResponse,
  Team,
} from '@/types/api'
import type {
  CloudRuntimeSnapshot,
  CloudRuntimeState,
  CloudSyncTrigger,
  CloudWorkCheckKey,
  CloudWorkCheckStatus,
  CloudWorkStatus,
  SyncCheckState,
} from '@/types/workbench'

const DEVICE_LIST_CACHE_KEY_PREFIX = 'wework.workbench.lastNonEmptyDevices.v2'
const DEVICE_LIST_CACHE_TTL_MS = 5 * 60 * 1000
const CLOUD_WORK_CHECK_KEYS: CloudWorkCheckKey[] = ['teams', 'devices', 'runtimeWork']

export const EMPTY_RUNTIME_WORK: RuntimeWorkListResponse = {
  projects: [],
  chats: [],
  totalTasks: 0,
}

export const EMPTY_CLOUD_WORK_STATUS: CloudWorkStatus = {
  availability: 'idle',
  deviceInventory: 'idle',
  checks: {
    teams: 'idle',
    devices: 'idle',
    runtimeWork: 'idle',
  },
  error: null,
  updatedAt: null,
}

const EMPTY_SYNC_CHECK: SyncCheckState = {
  status: 'idle',
  updatedAt: null,
  error: null,
}

const EMPTY_SYNC_CHECKS: Record<CloudWorkCheckKey, SyncCheckState> = {
  teams: EMPTY_SYNC_CHECK,
  devices: EMPTY_SYNC_CHECK,
  runtimeWork: EMPTY_SYNC_CHECK,
}

export const EMPTY_CLOUD_RUNTIME_STATE: CloudRuntimeState = {
  availability: 'idle',
  current: null,
  lastGood: null,
  inFlightRevision: null,
  lastTrigger: null,
  nextRevision: 1,
}

export interface CloudRuntimeSyncResult {
  devices?: PromiseSettledResult<DeviceInfo[]>
  runtimeWork?: PromiseSettledResult<RuntimeWorkListResponse>
  teams?: PromiseSettledResult<Team[]>
}

function cloneChecks(
  checks: Record<CloudWorkCheckKey, SyncCheckState>
): Record<CloudWorkCheckKey, SyncCheckState> {
  return {
    teams: { ...checks.teams },
    devices: { ...checks.devices },
    runtimeWork: { ...checks.runtimeWork },
  }
}

function resetSyncingChecks(
  checks: Record<CloudWorkCheckKey, SyncCheckState>,
  previous: CloudRuntimeSnapshot | null
): Record<CloudWorkCheckKey, SyncCheckState> {
  const next = cloneChecks(checks)
  ;(Object.keys(next) as CloudWorkCheckKey[]).forEach(key => {
    if (next[key].status === 'syncing') {
      next[key] = previous?.checks[key] ?? EMPTY_SYNC_CHECKS[key]
    }
  })
  return next
}

export function abandonCloudRuntimeSync(
  state: CloudRuntimeState,
  revision: number
): CloudRuntimeState {
  if (state.inFlightRevision !== revision) return state
  return {
    ...state,
    availability: state.lastGood ? 'stale' : 'idle',
    inFlightRevision: null,
    current: state.current
      ? { ...state.current, checks: resetSyncingChecks(state.current.checks, state.lastGood) }
      : state.current,
  }
}

export function clearCloudRuntimeSync(state: CloudRuntimeState): CloudRuntimeState {
  if (state.inFlightRevision == null) return state
  return {
    ...state,
    availability: state.lastGood ? 'stale' : 'idle',
    inFlightRevision: null,
    current: state.current
      ? { ...state.current, checks: resetSyncingChecks(state.current.checks, state.lastGood) }
      : state.current,
  }
}

function syncCheckResult<T>(
  result: PromiseSettledResult<T> | undefined,
  previous: SyncCheckState,
  label: string
): SyncCheckState {
  if (!result) return previous
  if (result.status === 'rejected') {
    return {
      status: 'failed',
      updatedAt: new Date().toISOString(),
      error: cloudWorkErrorMessage(label, result),
    }
  }
  const value = result.value
  return {
    status: Array.isArray(value) && value.length === 0 ? 'empty' : 'success',
    updatedAt: new Date().toISOString(),
    error: null,
  }
}

function createBaseCloudSnapshot(revision: number): CloudRuntimeSnapshot {
  return {
    revision,
    devices: [],
    runtimeWork: EMPTY_RUNTIME_WORK,
    teams: [],
    fetchedAt: null,
    checks: cloneChecks(EMPTY_SYNC_CHECKS),
  }
}

function cloudRuntimeAvailability(
  checks: Record<CloudWorkCheckKey, SyncCheckState>,
  inFlightRevision: number | null,
  lastGood: CloudRuntimeSnapshot | null
): CloudRuntimeState['availability'] {
  if (inFlightRevision != null) return 'syncing'
  const statuses = CLOUD_WORK_CHECK_KEYS.map(key => checks[key].status)
  if (statuses.every(status => status === 'idle')) return 'idle'
  if (statuses.every(status => status === 'failed')) return lastGood ? 'stale' : 'unavailable'
  if (statuses.includes('failed')) return lastGood ? 'partial' : 'unavailable'
  return 'ready'
}

function cloudRuntimeCheckToLegacyStatus(status: SyncCheckState['status']): CloudWorkCheckStatus {
  if (status === 'success') return 'available'
  if (status === 'failed' || status === 'stale') return 'unavailable'
  return status
}

function cloudWorkAvailability(
  checks: Record<CloudWorkCheckKey, CloudWorkCheckStatus>
): CloudWorkStatus['availability'] {
  const activeStatuses = CLOUD_WORK_CHECK_KEYS.map(key => checks[key]).filter(
    status => status !== 'idle'
  )
  if (activeStatuses.length === 0) return 'idle'
  if (activeStatuses.includes('syncing')) return 'syncing'
  if (activeStatuses.includes('unavailable')) return 'unavailable'
  if (checks.devices === 'empty') return 'empty'
  return 'available'
}

function cloudWorkErrorMessage(
  label: string,
  result: PromiseSettledResult<unknown>
): string | null {
  if (result.status === 'fulfilled') return null
  if (result.reason instanceof Error) return `${label}: ${result.reason.message}`
  return `${label}: ${String(result.reason || 'failed')}`
}

function hasCompletedCloudRuntimeSync(snapshot: CloudRuntimeSnapshot | null): boolean {
  return snapshot?.fetchedAt != null
}

export function startCloudRuntimeSync(
  state: CloudRuntimeState,
  trigger: CloudSyncTrigger,
  keys: CloudWorkCheckKey[]
): CloudRuntimeState {
  const revision = state.nextRevision
  const current = state.current ?? state.lastGood ?? createBaseCloudSnapshot(revision)
  const isInitialSync = !hasCompletedCloudRuntimeSync(state.current)
  const checks = isInitialSync ? cloneChecks(current.checks) : current.checks
  if (isInitialSync) {
    keys.forEach(key => {
      checks[key] = {
        status: 'syncing',
        updatedAt: new Date().toISOString(),
        error: null,
      }
    })
  }
  return {
    ...state,
    availability: 'syncing',
    current: isInitialSync ? { ...current, revision, checks } : current,
    inFlightRevision: revision,
    lastTrigger: trigger,
    nextRevision: revision + 1,
  }
}

export interface RemoteHostRetentionPlan {
  accountScope?: string
  retainedHostIds: string[]
  removedHostIds?: string[]
}

export function updateCloudRuntimeDevices(
  state: CloudRuntimeState,
  revision: number,
  result: PromiseSettledResult<DeviceInfo[]> | DeviceInfo[]
): CloudRuntimeState {
  if (state.inFlightRevision !== revision || !state.current) return state
  if (!Array.isArray(result) && result.status === 'rejected') {
    const checks = {
      ...state.current.checks,
      devices: syncCheckResult(result, state.current.checks.devices, '云端设备'),
    }
    return {
      ...state,
      current: { ...state.current, checks },
    }
  }
  const devices = Array.isArray(result) ? result : result.value
  const checks =
    state.current.checks.devices.status === 'failed'
      ? {
          ...state.current.checks,
          devices: syncCheckResult(
            { status: 'fulfilled', value: devices },
            state.current.checks.devices,
            '云端设备'
          ),
        }
      : state.current.checks
  const lastGood = state.lastGood ?? createBaseCloudSnapshot(revision)
  return {
    ...state,
    devicesAuthoritative: true,
    current: { ...state.current, devices, checks },
    lastGood: { ...lastGood, devices },
  }
}

export function selectAuthoritativeCloudDevices(state: CloudRuntimeState): DeviceInfo[] {
  return state.lastGood?.devices ?? state.current?.devices ?? []
}

export function hasAuthoritativeCloudDevices(state: CloudRuntimeState): boolean {
  return Boolean(state.devicesAuthoritative)
}

export function canPruneUnknownRemoteHosts(state: CloudRuntimeState): boolean {
  return hasAuthoritativeCloudDevices(state) && state.current?.checks.devices.status !== 'failed'
}

export function getRetainedRemoteHostIds(devices: DeviceInfo[]): string[] {
  return [...getRemoteDeviceInventoryIndex(devices).sortedKnownDeviceIds]
}

export function diffRemovedRemoteHostIds(
  previousIds: ReadonlySet<string>,
  nextIds: ReadonlySet<string>
): string[] {
  const removed: string[] = []
  for (const id of previousIds) {
    if (!nextIds.has(id)) removed.push(id)
  }
  return removed
}

function sameRuntimeRoutes(
  left: DeviceInfo['runtime_routes'],
  right: DeviceInfo['runtime_routes']
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (
      a[index].kind !== b[index].kind ||
      a[index].device_id !== b[index].device_id ||
      a[index].runtime_device_id !== b[index].runtime_device_id ||
      a[index].status !== b[index].status ||
      a[index].name !== b[index].name
    ) {
      return false
    }
  }
  return true
}

export function haveDevicesChangedForRuntimeWork(
  previous: DeviceInfo[],
  next: DeviceInfo[]
): boolean {
  if (previous.length !== next.length) return true
  for (let index = 0; index < previous.length; index++) {
    const left = previous[index]
    const right = next[index]
    if (
      left.id !== right.id ||
      left.device_id !== right.device_id ||
      left.name !== right.name ||
      left.status !== right.status ||
      left.device_type !== right.device_type ||
      left.runtime_instance_id !== right.runtime_instance_id ||
      left.app_device_id !== right.app_device_id ||
      left.socket_device_id !== right.socket_device_id ||
      left.execution_target_id !== right.execution_target_id ||
      left.client_ip !== right.client_ip ||
      left.runtime_transfer_host !== right.runtime_transfer_host ||
      !sameRuntimeRoutes(left.runtime_routes, right.runtime_routes)
    ) {
      return true
    }
  }
  return false
}

export function getPrunableRemoteHostRetention(
  runtimeWork: RuntimeWorkListResponse,
  devices: DeviceInfo[],
  options?: {
    accountScope?: string
    confirmedRemovedHostIds?: ReadonlySet<string>
  }
): RemoteHostRetentionPlan | undefined {
  const deviceIndex = getRemoteDeviceInventoryIndex(devices)
  const knownDeviceIds = deviceIndex.knownDeviceIds
  const workIndex = getRuntimeWorkRemoteHostIndex(runtimeWork)
  const accountScope = options?.accountScope?.trim() || undefined
  const confirmedRemovedHostIds = options?.confirmedRemovedHostIds
  const matchingRemovedHostIds = new Set<string>()
  let actionable = false

  const recordConfirmedRemoval = (
    primaryHostId: string | undefined,
    secondaryHostId: string | undefined
  ) => {
    if (!confirmedRemovedHostIds) return
    if (primaryHostId && confirmedRemovedHostIds.has(primaryHostId)) {
      matchingRemovedHostIds.add(primaryHostId)
      actionable = true
    }
    if (secondaryHostId && confirmedRemovedHostIds.has(secondaryHostId)) {
      matchingRemovedHostIds.add(secondaryHostId)
      actionable = true
    }
  }

  for (const entry of workIndex.entries) {
    if (entry.isWorkspace && !entry.hasAnyHostId) continue
    if (
      (entry.primaryHostId && knownDeviceIds.has(entry.primaryHostId)) ||
      (entry.secondaryHostId && knownDeviceIds.has(entry.secondaryHostId))
    ) {
      continue
    }
    if (!accountScope) {
      actionable = true
      continue
    }
    if (entry.accountScope && entry.accountScope !== accountScope) {
      continue
    }
    recordConfirmedRemoval(entry.primaryHostId, entry.secondaryHostId)
  }

  if (!actionable) return undefined
  return {
    ...(accountScope ? { accountScope } : {}),
    retainedHostIds: [...deviceIndex.sortedKnownDeviceIds],
    ...(matchingRemovedHostIds.size > 0
      ? { removedHostIds: sortStringsAscii([...matchingRemovedHostIds]) }
      : {}),
  }
}

export function getPrunableRetainedRemoteHostIds(
  runtimeWork: RuntimeWorkListResponse,
  devices: DeviceInfo[]
): string[] | undefined {
  return getPrunableRemoteHostRetention(runtimeWork, devices)?.retainedHostIds
}

function sortStringsAscii(values: string[]): string[] {
  return values.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
}

export function applyCloudDeviceInventory(
  state: CloudRuntimeState,
  result: PromiseSettledResult<DeviceInfo[]>
): CloudRuntimeState {
  const current = state.current ?? createBaseCloudSnapshot(state.nextRevision)
  const checks = {
    ...current.checks,
    devices: syncCheckResult(result, current.checks.devices, '云端设备'),
  }
  const devices = result.status === 'fulfilled' ? result.value : current.devices
  let lastGood = state.lastGood
  if (result.status === 'fulfilled') {
    const previous = lastGood ?? createBaseCloudSnapshot(current.revision)
    lastGood = { ...previous, devices, checks: { ...previous.checks, devices: checks.devices } }
  }
  return {
    ...state,
    devicesAuthoritative: result.status === 'fulfilled' ? true : state.devicesAuthoritative,
    availability: cloudRuntimeAvailability(checks, state.inFlightRevision, lastGood),
    current: { ...current, devices, checks },
    lastGood,
  }
}

export function finishCloudRuntimeSync(
  state: CloudRuntimeState,
  revision: number,
  result: CloudRuntimeSyncResult
): CloudRuntimeState {
  if (state.inFlightRevision !== revision) {
    return state
  }

  const previousSnapshot = state.current ?? state.lastGood ?? createBaseCloudSnapshot(revision)
  const checks = {
    teams: syncCheckResult(result.teams, previousSnapshot.checks.teams, '云端团队'),
    devices: syncCheckResult(result.devices, previousSnapshot.checks.devices, '云端设备'),
    runtimeWork: syncCheckResult(
      result.runtimeWork,
      previousSnapshot.checks.runtimeWork,
      '云端任务列表'
    ),
  }
  const current: CloudRuntimeSnapshot = {
    revision,
    teams: result.teams?.status === 'fulfilled' ? result.teams.value : previousSnapshot.teams,
    devices:
      result.devices?.status === 'fulfilled' ? result.devices.value : previousSnapshot.devices,
    runtimeWork:
      result.runtimeWork?.status === 'fulfilled'
        ? result.runtimeWork.value
        : previousSnapshot.runtimeWork,
    fetchedAt: new Date().toISOString(),
    checks,
  }
  const hasSuccessfulSection =
    result.teams?.status === 'fulfilled' ||
    result.devices?.status === 'fulfilled' ||
    result.runtimeWork?.status === 'fulfilled'
  const lastGood = hasSuccessfulSection
    ? {
        revision,
        teams:
          result.teams?.status === 'fulfilled' ? result.teams.value : (state.lastGood?.teams ?? []),
        devices:
          result.devices?.status === 'fulfilled'
            ? result.devices.value
            : (state.lastGood?.devices ?? []),
        runtimeWork:
          result.runtimeWork?.status === 'fulfilled'
            ? result.runtimeWork.value
            : (state.lastGood?.runtimeWork ?? EMPTY_RUNTIME_WORK),
        fetchedAt: current.fetchedAt,
        checks,
      }
    : state.lastGood

  return {
    ...state,
    devicesAuthoritative:
      result.devices?.status === 'fulfilled' ? true : state.devicesAuthoritative,
    availability: cloudRuntimeAvailability(checks, null, lastGood),
    current,
    lastGood,
    inFlightRevision: null,
  }
}

export function selectCloudRuntimeSnapshot(state: CloudRuntimeState): CloudRuntimeSnapshot | null {
  return state.lastGood ?? state.current
}

export function selectCloudWorkStatus(
  state: CloudRuntimeState,
  deviceInventory?: CloudWorkCheckStatus
): CloudWorkStatus {
  const snapshot = state.current
  if (!snapshot) {
    return deviceInventory && deviceInventory !== 'idle'
      ? { ...EMPTY_CLOUD_WORK_STATUS, deviceInventory }
      : EMPTY_CLOUD_WORK_STATUS
  }
  const checks = {
    teams: cloudRuntimeCheckToLegacyStatus(snapshot.checks.teams.status),
    devices: cloudRuntimeCheckToLegacyStatus(snapshot.checks.devices.status),
    runtimeWork: cloudRuntimeCheckToLegacyStatus(snapshot.checks.runtimeWork.status),
  }
  return {
    availability: cloudWorkAvailability(checks),
    deviceInventory: deviceInventory ?? checks.devices,
    checks,
    error:
      snapshot.checks.teams.error ??
      snapshot.checks.devices.error ??
      snapshot.checks.runtimeWork.error,
    updatedAt: snapshot.fetchedAt,
  }
}

export function selectVisibleDevices(
  localDevices: DeviceInfo[],
  cloudState: CloudRuntimeState
): DeviceInfo[] {
  const snapshot = selectCloudRuntimeSnapshot(cloudState)
  return mergeDeviceLists(localDevices, snapshot?.devices ?? [])
}

export function selectProjectCreatableDevices(
  localDevices: DeviceInfo[],
  cloudState: CloudRuntimeState
): DeviceInfo[] {
  return selectVisibleDevices(localDevices, cloudState).filter(canUseForRemoteProjectCreation)
}

export function selectRuntimeWorkView(
  localRuntimeWork: RuntimeWorkListResponse,
  cloudState: CloudRuntimeState,
  visibleDevices?: DeviceInfo[]
): RuntimeWorkListResponse {
  const snapshot = selectCloudRuntimeSnapshot(cloudState)
  return snapshot
    ? mergeRuntimeWorkLists(localRuntimeWork, snapshot.runtimeWork, { devices: visibleDevices })
    : localRuntimeWork
}

export function isRemoteRuntimeWorkspace(workspace: RuntimeDeviceWorkspace): boolean {
  return workspace.workspaceSource === 'remote' || Boolean(workspace.remoteHostId)
}

function isRemoteRuntimeProject(project: RuntimeProjectWork): boolean {
  return (
    project.project.kind === 'remote' ||
    project.project.source === 'remote_project' ||
    (project.deviceWorkspaces.length > 0 &&
      project.deviceWorkspaces.every(isRemoteRuntimeWorkspace))
  )
}

export interface RemoteDeviceInventoryIndex {
  readonly knownDeviceIds: ReadonlySet<string>
  readonly sortedKnownDeviceIds: readonly string[]
  readonly signature: string
  readonly deletedDeviceIds: ReadonlySet<string>
  readonly sortedDeletedDeviceIds: readonly string[]
  readonly deletedSignature: string
}

export interface IndexedRemoteWorkEntry {
  readonly isWorkspace: boolean
  readonly primaryHostId?: string
  readonly secondaryHostId?: string
  readonly hasAnyHostId: boolean
  readonly accountScope?: string
}

export interface RuntimeWorkRemoteHostIndex {
  readonly entries: readonly IndexedRemoteWorkEntry[]
  readonly allRemoteHostIds: ReadonlySet<string>
  readonly remoteHostIdsByScope: ReadonlyMap<string, ReadonlySet<string>>
  readonly unscopedRemoteHostIds: ReadonlySet<string>
  readonly accountScopes: ReadonlySet<string>
}

const remoteDeviceInventoryIndexCache = new WeakMap<
  readonly DeviceInfo[],
  RemoteDeviceInventoryIndex
>()
const runtimeWorkRemoteHostIndexCache = new WeakMap<
  RuntimeWorkListResponse,
  RuntimeWorkRemoteHostIndex
>()

function buildKnownRemoteDeviceIds(devices: readonly DeviceInfo[]): Set<string> {
  const knownIds = new Set<string>()
  const addId = (id: string | null | undefined) => {
    const normalized = id?.trim()
    if (normalized) knownIds.add(normalized)
  }
  for (const device of devices) {
    if (device.device_type === 'local') {
      const remoteRoutes = (device.runtime_routes ?? []).filter(route => route.kind !== 'local-ipc')
      const hasMergedRemoteAlias = Boolean(
        device.app_device_id?.trim() || device.socket_device_id?.trim() || remoteRoutes.length > 0
      )
      if (!hasMergedRemoteAlias) continue
      addId(device.app_device_id)
      addId(device.socket_device_id)
      addId(device.runtime_instance_id)
      for (const route of remoteRoutes) {
        addId(route.device_id)
        addId(route.runtime_device_id)
      }
      continue
    }
    for (const id of getWorkbenchDeviceIds(device)) {
      addId(id)
    }
  }
  for (const id of readRegisteredDeviceNames(devices).keys()) {
    addId(id)
  }
  return knownIds
}

export function getRemoteDeviceInventoryIndex(
  devices: readonly DeviceInfo[]
): RemoteDeviceInventoryIndex {
  const cached = remoteDeviceInventoryIndexCache.get(devices)
  if (cached) return cached

  const knownDeviceIds = buildKnownRemoteDeviceIds(devices)
  const sortedKnownDeviceIds = sortStringsAscii([...knownDeviceIds])
  const deletedDeviceIds = new Set<string>()
  for (const rawId of readDeletedDeviceIds(devices)) {
    const trimmed = rawId?.trim()
    if (trimmed && !knownDeviceIds.has(trimmed)) {
      deletedDeviceIds.add(trimmed)
    }
  }
  const sortedDeletedDeviceIds = sortStringsAscii([...deletedDeviceIds])
  const index: RemoteDeviceInventoryIndex = {
    knownDeviceIds,
    sortedKnownDeviceIds,
    signature: sortedKnownDeviceIds.join('\0'),
    deletedDeviceIds,
    sortedDeletedDeviceIds,
    deletedSignature: sortedDeletedDeviceIds.join('\0'),
  }
  remoteDeviceInventoryIndexCache.set(devices, index)
  return index
}

export function collectKnownRemoteDeviceIds(devices: DeviceInfo[]): Set<string> {
  return new Set(getRemoteDeviceInventoryIndex(devices).knownDeviceIds)
}

export function getRuntimeWorkRemoteHostIndex(
  runtimeWork: RuntimeWorkListResponse
): RuntimeWorkRemoteHostIndex {
  const cached = runtimeWorkRemoteHostIndexCache.get(runtimeWork)
  if (cached) return cached

  const entries: IndexedRemoteWorkEntry[] = []
  const seenKeys = new Set<string>()
  const allRemoteHostIds = new Set<string>()
  const remoteHostIdsByScope = new Map<string, Set<string>>()
  const unscopedRemoteHostIds = new Set<string>()
  const accountScopes = new Set<string>()

  const recordHostIds = (
    primaryHostId: string | undefined,
    secondaryHostId: string | undefined,
    accountScope: string | undefined
  ) => {
    if (primaryHostId) allRemoteHostIds.add(primaryHostId)
    if (secondaryHostId) allRemoteHostIds.add(secondaryHostId)
    if (accountScope) {
      accountScopes.add(accountScope)
      if (primaryHostId || secondaryHostId) {
        let scopedSet = remoteHostIdsByScope.get(accountScope)
        if (!scopedSet) {
          scopedSet = new Set<string>()
          remoteHostIdsByScope.set(accountScope, scopedSet)
        }
        if (primaryHostId) scopedSet.add(primaryHostId)
        if (secondaryHostId) scopedSet.add(secondaryHostId)
      }
      return
    }
    if (primaryHostId) unscopedRemoteHostIds.add(primaryHostId)
    if (secondaryHostId) unscopedRemoteHostIds.add(secondaryHostId)
  }

  const pushEntry = (
    isWorkspace: boolean,
    primaryHostId: string | undefined,
    secondaryHostId: string | undefined,
    accountScope: string | undefined
  ) => {
    recordHostIds(primaryHostId, secondaryHostId, accountScope)
    const dedupeKey = `${isWorkspace ? 'w' : 'p'}\0${primaryHostId ?? ''}\0${secondaryHostId ?? ''}\0${accountScope ?? ''}`
    if (seenKeys.has(dedupeKey)) return
    seenKeys.add(dedupeKey)
    entries.push({
      isWorkspace,
      primaryHostId,
      secondaryHostId,
      hasAnyHostId: Boolean(primaryHostId || secondaryHostId),
      accountScope,
    })
  }

  const indexWorkspace = (workspace: RuntimeDeviceWorkspace) => {
    if (!isRemoteRuntimeWorkspace(workspace)) return
    pushEntry(
      true,
      workspace.remoteHostId?.trim() || undefined,
      workspace.deviceId?.trim() || undefined,
      workspace.remoteAccountScope?.trim() || undefined
    )
  }

  for (const project of runtimeWork.projects) {
    if (project.deviceWorkspaces.length === 0) {
      if (!isRemoteRuntimeProject(project)) continue
      const ownerDeviceId = project.project.ownerDeviceId?.trim() || undefined
      const sidebarHostId =
        parseRuntimeRemoteProjectStateId(
          project.project.sidebarStateKey || project.project.key || ''
        )?.hostId?.trim() || undefined
      pushEntry(false, sidebarHostId, ownerDeviceId, undefined)
      continue
    }
    for (const workspace of project.deviceWorkspaces) {
      indexWorkspace(workspace)
    }
  }
  for (const chat of runtimeWork.chats) {
    indexWorkspace(chat)
  }

  const index: RuntimeWorkRemoteHostIndex = {
    entries,
    allRemoteHostIds,
    remoteHostIdsByScope,
    unscopedRemoteHostIds,
    accountScopes,
  }
  runtimeWorkRemoteHostIndexCache.set(runtimeWork, index)
  return index
}

function isForeignAccountRemoteWorkspace(
  workspace: RuntimeDeviceWorkspace,
  accountScope: string
): boolean {
  if (!isRemoteRuntimeWorkspace(workspace)) return false
  const workspaceScope = workspace.remoteAccountScope?.trim()
  return Boolean(workspaceScope && workspaceScope !== accountScope)
}

export function hasForeignAccountRemoteRuntimeWork(
  runtimeWork: RuntimeWorkListResponse,
  accountScope: string | undefined
): boolean {
  const normalizedScope = accountScope?.trim()
  if (!normalizedScope) return false
  const { accountScopes } = getRuntimeWorkRemoteHostIndex(runtimeWork)
  for (const scope of accountScopes) {
    if (scope !== normalizedScope) return true
  }
  return false
}

export function filterForeignAccountRemoteRuntimeWork(
  runtimeWork: RuntimeWorkListResponse,
  accountScope: string | undefined
): RuntimeWorkListResponse {
  const normalizedScope = accountScope?.trim()
  if (!normalizedScope || !hasForeignAccountRemoteRuntimeWork(runtimeWork, normalizedScope)) {
    return runtimeWork
  }
  let changed = false
  const projects = runtimeWork.projects.flatMap(project => {
    if (project.deviceWorkspaces.length === 0) return [project]
    const deviceWorkspaces = project.deviceWorkspaces.filter(
      workspace => !isForeignAccountRemoteWorkspace(workspace, normalizedScope)
    )
    if (deviceWorkspaces.length === project.deviceWorkspaces.length) {
      return [project]
    }
    changed = true
    if (deviceWorkspaces.length === 0) return []
    return [
      {
        ...project,
        deviceWorkspaces,
        totalTasks: countWorkspaceTasks(deviceWorkspaces),
      },
    ]
  })
  const chats = runtimeWork.chats.filter(
    workspace => !isForeignAccountRemoteWorkspace(workspace, normalizedScope)
  )
  if (chats.length !== runtimeWork.chats.length) {
    changed = true
  }
  if (!changed) return runtimeWork
  return {
    ...runtimeWork,
    projects,
    chats,
    totalTasks:
      projects.reduce(
        (total, project) => total + countWorkspaceTasks(project.deviceWorkspaces),
        0
      ) + countWorkspaceTasks(chats),
  }
}

function isKnownRemoteRuntimeWorkspace(
  workspace: RuntimeDeviceWorkspace,
  knownDeviceIds: ReadonlySet<string>
): boolean {
  if (!isRemoteRuntimeWorkspace(workspace)) return true
  const remoteHostId = workspace.remoteHostId?.trim()
  const deviceId = workspace.deviceId?.trim()
  return Boolean(
    (remoteHostId && knownDeviceIds.has(remoteHostId)) || (deviceId && knownDeviceIds.has(deviceId))
  )
}

function isKnownRemoteRuntimeProjectWithoutWorkspaces(
  project: RuntimeProjectWork,
  knownDeviceIds: ReadonlySet<string>
): boolean {
  if (!isRemoteRuntimeProject(project)) return true
  const ownerDeviceId = project.project.ownerDeviceId?.trim()
  const sidebarHostId = parseRuntimeRemoteProjectStateId(
    project.project.sidebarStateKey || project.project.key || ''
  )?.hostId
  return Boolean(
    (ownerDeviceId && knownDeviceIds.has(ownerDeviceId)) ||
    (sidebarHostId && knownDeviceIds.has(sidebarHostId))
  )
}

function hasUnknownRemoteRuntimeWorkWithKnownIds(
  runtimeWork: RuntimeWorkListResponse,
  knownDeviceIds: ReadonlySet<string>
): boolean {
  const workIndex = getRuntimeWorkRemoteHostIndex(runtimeWork)
  for (const entry of workIndex.entries) {
    if (
      !(
        (entry.primaryHostId && knownDeviceIds.has(entry.primaryHostId)) ||
        (entry.secondaryHostId && knownDeviceIds.has(entry.secondaryHostId))
      )
    ) {
      return true
    }
  }
  return false
}

export function hasUnknownRemoteRuntimeWork(
  runtimeWork: RuntimeWorkListResponse,
  devices: DeviceInfo[]
): boolean {
  return hasUnknownRemoteRuntimeWorkWithKnownIds(
    runtimeWork,
    getRemoteDeviceInventoryIndex(devices).knownDeviceIds
  )
}

function filterUnknownRemoteRuntimeWorkWithKnownIds(
  runtimeWork: RuntimeWorkListResponse,
  knownDeviceIds: ReadonlySet<string>
): RuntimeWorkListResponse {
  if (!hasUnknownRemoteRuntimeWorkWithKnownIds(runtimeWork, knownDeviceIds)) {
    return runtimeWork
  }
  const projects = runtimeWork.projects.flatMap(project => {
    if (project.deviceWorkspaces.length === 0) {
      return isKnownRemoteRuntimeProjectWithoutWorkspaces(project, knownDeviceIds) ? [project] : []
    }

    const deviceWorkspaces = project.deviceWorkspaces.filter(workspace =>
      isKnownRemoteRuntimeWorkspace(workspace, knownDeviceIds)
    )
    if (deviceWorkspaces.length === project.deviceWorkspaces.length) {
      return [project]
    }
    if (deviceWorkspaces.length === 0) return []
    return [
      {
        ...project,
        deviceWorkspaces,
        totalTasks: countWorkspaceTasks(deviceWorkspaces),
      },
    ]
  })
  const chats = runtimeWork.chats.filter(workspace =>
    isKnownRemoteRuntimeWorkspace(workspace, knownDeviceIds)
  )

  return {
    ...runtimeWork,
    projects,
    chats,
    totalTasks:
      projects.reduce(
        (total, project) => total + countWorkspaceTasks(project.deviceWorkspaces),
        0
      ) + countWorkspaceTasks(chats),
  }
}

export function filterUnknownRemoteRuntimeWork(
  runtimeWork: RuntimeWorkListResponse,
  devices: DeviceInfo[]
): RuntimeWorkListResponse {
  return filterUnknownRemoteRuntimeWorkWithKnownIds(
    runtimeWork,
    getRemoteDeviceInventoryIndex(devices).knownDeviceIds
  )
}

export function filterUnknownCloudStateRuntimeWork(
  state: CloudRuntimeState,
  devices: DeviceInfo[]
): CloudRuntimeState {
  if (!state.current && !state.lastGood) return state
  const knownDeviceIds = getRemoteDeviceInventoryIndex(devices).knownDeviceIds
  const currentWork = state.current
    ? filterUnknownRemoteRuntimeWorkWithKnownIds(state.current.runtimeWork, knownDeviceIds)
    : null
  const lastGoodWork = state.lastGood
    ? state.lastGood.runtimeWork === state.current?.runtimeWork
      ? currentWork
      : filterUnknownRemoteRuntimeWorkWithKnownIds(state.lastGood.runtimeWork, knownDeviceIds)
    : null
  if (
    (!state.current || currentWork === state.current.runtimeWork) &&
    (!state.lastGood || lastGoodWork === state.lastGood.runtimeWork)
  ) {
    return state
  }
  return {
    ...state,
    current:
      state.current && currentWork ? { ...state.current, runtimeWork: currentWork } : state.current,
    lastGood:
      state.lastGood && lastGoodWork
        ? { ...state.lastGood, runtimeWork: lastGoodWork }
        : state.lastGood,
  }
}

export function filterDisconnectedRemoteRuntimeWork(
  runtimeWork: RuntimeWorkListResponse
): RuntimeWorkListResponse {
  let changed = false
  const projects = runtimeWork.projects.flatMap(project => {
    if (isRemoteRuntimeProject(project)) {
      changed = true
      return []
    }

    const deviceWorkspaces = project.deviceWorkspaces.filter(
      workspace => !isRemoteRuntimeWorkspace(workspace)
    )
    if (deviceWorkspaces.length === project.deviceWorkspaces.length) {
      return [project]
    }

    changed = true
    if (deviceWorkspaces.length === 0) return []
    return [
      {
        ...project,
        deviceWorkspaces,
        totalTasks: countWorkspaceTasks(deviceWorkspaces),
      },
    ]
  })
  const chats = runtimeWork.chats.filter(workspace => !isRemoteRuntimeWorkspace(workspace))
  if (chats.length !== runtimeWork.chats.length) changed = true
  if (!changed) return runtimeWork

  return {
    ...runtimeWork,
    projects,
    chats,
    totalTasks:
      projects.reduce(
        (total, project) => total + countWorkspaceTasks(project.deviceWorkspaces),
        0
      ) + countWorkspaceTasks(chats),
  }
}

function deviceListCacheKey(ownershipKey: string): string {
  return `${DEVICE_LIST_CACHE_KEY_PREFIX}.${encodeURIComponent(ownershipKey)}`
}

export function readCachedDeviceList(ownershipKey: string): DeviceInfo[] {
  try {
    const value = window.sessionStorage.getItem(deviceListCacheKey(ownershipKey))
    if (!value) return []
    const parsed = JSON.parse(value)
    if (!parsed || !Array.isArray(parsed.devices) || typeof parsed.updatedAt !== 'number') {
      return []
    }
    if (Date.now() - parsed.updatedAt > DEVICE_LIST_CACHE_TTL_MS) return []
    return filterClaudeCodeDevices(parsed.devices as DeviceInfo[])
  } catch {
    return []
  }
}

function writeCachedDeviceList(ownershipKey: string, devices: DeviceInfo[]) {
  const claudeCodeDevices = filterClaudeCodeDevices(devices)
  if (claudeCodeDevices.length === 0) return
  try {
    window.sessionStorage.setItem(
      deviceListCacheKey(ownershipKey),
      JSON.stringify({ devices: claudeCodeDevices, updatedAt: Date.now() })
    )
  } catch {
    // The live state remains authoritative when browser storage is unavailable.
  }
}

export function resolveDeviceListWithCache(
  ownershipKey: string,
  devices: DeviceInfo[],
  options: { useCacheFallback?: boolean } = {}
): DeviceInfo[] {
  const claudeCodeDevices = filterClaudeCodeDevices(devices)
  if (claudeCodeDevices.length > 0) {
    writeCachedDeviceList(ownershipKey, claudeCodeDevices)
    return claudeCodeDevices
  }

  if (options.useCacheFallback === false) {
    try {
      window.sessionStorage.removeItem(deviceListCacheKey(ownershipKey))
    } catch {
      // The authoritative empty result still applies when storage is unavailable.
    }
    return devices
  }

  const cachedDevices = readCachedDeviceList(ownershipKey)
  if (cachedDevices.length > 0) {
    return cachedDevices
  }

  return devices
}

export function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

export async function timedWorkbenchBootstrapRequest<T>(
  label: string,
  request: Promise<T> | (() => Promise<T>),
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<PromiseSettledResult<T>> {
  const startedAt = nowMs()
  try {
    if (signal?.aborted) {
      throw signal.reason ?? new Error(`${label} request was aborted`)
    }
    const value = await raceWithTimeout(
      typeof request === 'function' ? request() : request,
      timeoutMs,
      timeout => {
        return new Error(`${label} timed out after ${timeout}ms`)
      }
    )
    const elapsedMs = Math.round(nowMs() - startedAt)
    if (elapsedMs > 5000) {
      console.info(`[Wework] Workbench bootstrap ${label} completed slowly in ${elapsedMs}ms.`)
    }
    return { status: 'fulfilled', value }
  } catch (reason) {
    if (signal?.aborted) {
      return { status: 'rejected', reason }
    }
    const elapsedMs = Math.round(nowMs() - startedAt)
    const error =
      reason instanceof Error
        ? { name: reason.name, message: reason.message }
        : reason && typeof reason === 'object'
          ? (() => {
              const record = reason as Record<string, unknown>
              return {
                ...(typeof record.name === 'string' ? { name: record.name } : {}),
                ...(typeof record.message === 'string' ? { message: record.message } : {}),
                ...(typeof record.name !== 'string' && typeof record.message !== 'string'
                  ? { message: String(reason) }
                  : {}),
              }
            })()
          : { message: String(reason) }
    console.warn(`[Wework] Workbench bootstrap ${label} failed after ${elapsedMs}ms.`, error)
    return { status: 'rejected', reason }
  }
}

function countWorkspaceTasks(workspaces: RuntimeDeviceWorkspace[]): number {
  return workspaces.reduce((total, workspace) => total + workspace.tasks.length, 0)
}
