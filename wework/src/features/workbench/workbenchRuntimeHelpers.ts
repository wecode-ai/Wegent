import { replacePinnedWorkspace } from '@/components/layout/runtimeTaskSidebarHelpers'
import { replacePinRow } from './pinSnapshot'
import { reuseChangeRequestObservations } from './changeRequestObservations'
import { BTreeEx } from 'sorted-btree/extended/index.js'
import type { WorkbenchState } from '@/types/workbench'
import { isDeviceRuntimeProject } from '@/lib/runtime-project-state'
import { hasSameTrayTaskEntry, reuseTrayTaskIndex } from '@/desktop/trayMenuState'
import { reuseRuntimeSidebarWorkspaceInventory } from '@/components/layout/runtimeSidebarWorkspaceInventory'
import { normalizeProjectPluginNames } from '@wegent/chat-core/composer-plugin-scope'
import {
  findRuntimeTask,
  findRuntimeTaskProjectWork,
  findRuntimeTaskWorkspace,
  replaceRuntimeTaskSummaries,
  reuseRuntimeTaskLocations,
} from '@wegent/chat-core/runtime-task-lookup'
export {
  findRuntimeTask,
  findRuntimeTaskProjectWork,
  findRuntimeTaskWorkspace,
} from '@wegent/chat-core/runtime-task-lookup'
import { getPreferredStandaloneDeviceId } from '@/lib/device-selection'
import { getWorkbenchDeviceAliasIndex } from '@/lib/workbench-device'
import { normalizeRuntimeWorkspacePath, runtimeProjectToProject } from '@/lib/runtime-project'
import {
  getRuntimeWorkProjectPositionIndex,
  reuseRuntimeWorkProjectIndex,
} from '@/lib/workspace-target'
import { findRuntimeProvider, taskAddressRuntimeField } from '@/providers'
import type {
  DeviceInfo,
  RuntimeTaskSummary,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskPinRequest,
  RuntimeWorkListResponse,
  User,
} from '@/types/api'
import type { RuntimeTaskRoute } from '@/lib/navigation'
import {
  hasDetachedThread,
  mergeRuntimeTaskPointSnapshot,
  normalizeRuntimeTaskSummary,
} from './runtimeTaskLifecycle/projection'
import { reuseListedIssueIndex } from '@/features/notifications/projectIssueMembership'
import { getRuntimeTaskLifecycleKey } from './runtimeTaskLifecycle/RuntimeTaskMachine'

export const STANDALONE_PROJECT_ID = 0
export const EMPTY_MESSAGE_TASK_TITLE = '新对话'
import { truncateRuntimeTaskTitle } from '@wegent/chat-core/runtime-task-title'
export {
  truncateRuntimeTaskTitle,
  MAX_RUNTIME_TASK_TITLE_LENGTH,
} from '@wegent/chat-core/runtime-task-title'

export function getRuntimeTaskRouteKey(route: RuntimeTaskRoute): string {
  return `${route.deviceId}:${route.taskId}:${route.workspacePath ?? ''}`
}

function matchesRequestedWorkspacePath(
  currentPath?: string | null,
  requestedPath?: string | null
): boolean {
  const normalizedRequestedPath = requestedPath?.trim()
  if (!normalizedRequestedPath) return true
  return currentPath?.trim() === normalizedRequestedPath
}

export function isSameRuntimeTaskIdentity(
  address: RuntimeTaskAddress | null,
  route: RuntimeTaskRoute
): boolean {
  return Boolean(
    address &&
    address.deviceId === route.deviceId &&
    address.taskId === route.taskId &&
    matchesRequestedWorkspacePath(address.workspacePath, route.workspacePath)
  )
}

export function isSameRuntimeTaskAddress(
  left: RuntimeTaskAddress | null | undefined,
  right: RuntimeTaskAddress
): boolean {
  if (
    !left ||
    left.deviceId !== right.deviceId ||
    left.taskId !== right.taskId ||
    !matchesRequestedWorkspacePath(left.workspacePath, right.workspacePath)
  ) {
    return false
  }
  if (
    right.issueExecution &&
    (left.issueExecution?.projectId !== right.issueExecution.projectId ||
      left.issueExecution?.issueId !== right.issueExecution.issueId)
  ) {
    return false
  }
  if (
    right.projectSession &&
    (left.projectSession?.projectId !== right.projectSession.projectId ||
      left.projectSession?.issueId !== right.projectSession.issueId)
  ) {
    return false
  }
  return true
}

export function mergeRuntimeTaskHandles(
  base?: Record<string, unknown> | null,
  override?: Record<string, unknown> | null
): Record<string, unknown> | undefined {
  if (!base && !override) return undefined
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  }
}

export function mergeRuntimeTaskAddresses(
  base: RuntimeTaskAddress | null | undefined,
  override: RuntimeTaskAddress
): RuntimeTaskAddress {
  if (
    !base ||
    (!base.issueExecution && !base.projectSession) ||
    base.deviceId !== override.deviceId ||
    base.taskId !== override.taskId
  ) {
    return override
  }
  const runtimeHandle = mergeRuntimeTaskHandles(base.runtimeHandle, override.runtimeHandle)
  return {
    ...base,
    ...override,
    ...(runtimeHandle ? { runtimeHandle } : {}),
  }
}

export function workspaceTaskAddresses(workspaces: RuntimeDeviceWorkspace[]): RuntimeTaskAddress[] {
  return workspaces.flatMap(workspace =>
    workspace.tasks.map(task => runtimeTaskAddressFromWorkspace(workspace, task))
  )
}

export function getRuntimeTaskWorkspacePath(
  workspace: RuntimeDeviceWorkspace,
  task: { workspacePath?: string | null }
): string {
  return task.workspacePath || workspace.workspacePath
}

/** Workspace bindings and host aliases belong only to their original runtime. */
export function workspaceOnDevice(
  workspace: RuntimeDeviceWorkspace | null | undefined,
  deviceId: string,
  devices: DeviceInfo[]
) {
  if (!workspace || workspace.deviceId === deviceId || workspace.remoteHostId === deviceId)
    return workspace
  const aliases = getWorkbenchDeviceAliasIndex(devices)
  const owner = aliases.get(workspace.deviceId)
  return owner != null && aliases.get(deviceId) === owner ? workspace : null
}

export function runtimeTaskAddressFromWorkspace(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    ...taskAddressRuntimeField(task.runtime),
    workspacePath: getRuntimeTaskWorkspacePath(workspace, task),
    ...(task.threadId ? { threadId: task.threadId } : {}),
    ...(task.runtimeHandle ? { runtimeHandle: task.runtimeHandle } : {}),
  }
}

export function projectTaskAddresses(
  runtimeWork: RuntimeWorkListResponse | null,
  runtimeProjectKeys: string[]
): RuntimeTaskAddress[] {
  if (!runtimeWork || runtimeProjectKeys.length === 0) return []

  const keySet = new Set(runtimeProjectKeys)
  return runtimeWork.projects.flatMap(projectWork =>
    keySet.has(projectWork.project.key) ? workspaceTaskAddresses(projectWork.deviceWorkspaces) : []
  )
}

export function removeRuntimeTasks(
  runtimeWork: RuntimeWorkListResponse,
  addresses: RuntimeTaskAddress[]
): RuntimeWorkListResponse {
  if (addresses.length === 0) return runtimeWork

  const removeFromWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => ({
    ...workspace,
    tasks: workspace.tasks.filter(task => {
      const taskAddress = runtimeTaskAddressFromWorkspace(workspace, task)
      return !addresses.some(address => runtimeTaskMatchesArchivedAddress(taskAddress, address))
    }),
  })
  const projects = runtimeWork.projects.map(project => {
    const deviceWorkspaces = project.deviceWorkspaces.map(removeFromWorkspace)
    return {
      ...project,
      deviceWorkspaces,
      totalTasks: deviceWorkspaces.reduce((total, workspace) => total + workspace.tasks.length, 0),
    }
  })
  const chats = runtimeWork.chats.map(removeFromWorkspace)

  const next = {
    ...runtimeWork,
    projects,
    chats,
    totalTasks:
      projects.reduce((total, project) => total + (project.totalTasks ?? 0), 0) +
      chats.reduce((total, workspace) => total + workspace.tasks.length, 0),
  }
  reuseListedIssueIndex(runtimeWork, next, addresses.map(getRuntimeTaskLifecycleKey))
  reuseRuntimeWorkProjectIndex(runtimeWork, next)
  return next
}

export function updateRuntimeWorkTask(
  runtimeWork: RuntimeWorkListResponse,
  address: RuntimeTaskAddress,
  updates: Partial<RuntimeTaskSummary>
): RuntimeWorkListResponse
export function updateRuntimeWorkTask(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress,
  updates: Partial<RuntimeTaskSummary>
): RuntimeWorkListResponse | null
export function updateRuntimeWorkTask(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress,
  updates: Partial<RuntimeTaskSummary>
): RuntimeWorkListResponse | null {
  if (!runtimeWork) return null

  let observationsUnchanged = true
  let trayEntriesUnchanged = true
  const changed = new Set<string>()
  const pins = trackPinLocations(runtimeWork)
  const next = replaceRuntimeTaskSummaries(
    runtimeWork,
    address,
    (task, workspace) => {
      const updated = normalizeRuntimeTaskSummary(mergeRuntimeTaskPointSnapshot(task, updates))
      changed.add(getRuntimeTaskLifecycleKey({ deviceId: workspace.deviceId, taskId: task.taskId }))
      if (updated.taskId !== task.taskId)
        changed.add(
          getRuntimeTaskLifecycleKey({ deviceId: workspace.deviceId, taskId: updated.taskId })
        )
      observationsUnchanged &&=
        updated.taskId === task.taskId &&
        updated.runtimeHandle?.connectionEventSubscriptions ===
          task.runtimeHandle?.connectionEventSubscriptions
      trayEntriesUnchanged &&= hasSameTrayTaskEntry(task, updated)
      return updated
    },
    pins.changed
  )
  pins.publish(next)
  reuseListedIssueIndex(runtimeWork, next, changed)
  reuseRuntimeWorkProjectIndex(runtimeWork, next)
  if (observationsUnchanged) reuseChangeRequestObservations(runtimeWork, next)
  if (trayEntriesUnchanged) reuseTrayTaskIndex(runtimeWork, next)
  return next
}

export function getRuntimeTaskThreadId(task: RuntimeTaskSummary): string | null {
  if (hasDetachedThread(task)) return null
  const explicitThreadId = task.threadId?.trim()
  if (explicitThreadId) return explicitThreadId

  const runtimeHandleThreadId = [task.runtimeHandle?.threadId, task.runtimeHandle?.thread_id].find(
    value => typeof value === 'string' && value.trim()
  )
  if (typeof runtimeHandleThreadId === 'string') return runtimeHandleThreadId.trim()

  return findRuntimeProvider(task.runtime)?.conversationPolicy.resolveImplicitThreadId(task) ?? null
}

interface PinLocation {
  projectIndex: number | null
  workspaceIndex: number
  taskIndex: number
}

interface PinIndex {
  base: ReadonlyMap<string, readonly PinLocation[]>
  edits?: BTreeEx<string, readonly PinLocation[]>
}

const pinIndexes = new WeakMap<RuntimeWorkListResponse, PinIndex>()

function locations(index: PinIndex, id: string) {
  return index.edits?.get(id) ?? index.base.get(id) ?? []
}

function pinIndex(work: RuntimeWorkListResponse): PinIndex {
  const cached = pinIndexes.get(work)
  if (cached) return cached
  const base = new Map<string, PinLocation[]>()
  const add = (
    workspace: RuntimeDeviceWorkspace,
    projectIndex: number | null,
    workspaceIndex: number
  ) => {
    workspace.tasks.forEach((task, taskIndex) => {
      const id = getRuntimeTaskThreadId(task)
      if (id === null) return
      const location = { projectIndex, workspaceIndex, taskIndex }
      const matches = base.get(id)
      if (matches) matches.push(location)
      else base.set(id, [location])
    })
  }
  work.projects.forEach((project, p) => project.deviceWorkspaces.forEach((ws, w) => add(ws, p, w)))
  work.chats.forEach((ws, w) => add(ws, null, w))
  const index = { base }
  pinIndexes.set(work, index)
  return index
}

function compareLocation(a: PinLocation, b: PinLocation) {
  return (
    (a.projectIndex ?? Infinity) - (b.projectIndex ?? Infinity) ||
    a.workspaceIndex - b.workspaceIndex ||
    a.taskIndex - b.taskIndex
  )
}

// Carry an existing index through point updates, including detach and rebind.
// Full inventory replacement deliberately gets a new index on first use.
export function trackPinLocations(work: RuntimeWorkListResponse) {
  const previous = pinIndexes.get(work)
  let edits: PinIndex['edits']
  const changed = (
    before: RuntimeDeviceWorkspace,
    after: RuntimeDeviceWorkspace,
    indexes: readonly number[],
    projectIndex: number | null,
    workspaceIndex: number
  ) => {
    reuseRuntimeSidebarWorkspaceInventory(before, after, indexes)
    if (!previous) return
    for (const taskIndex of indexes) {
      const oldId = getRuntimeTaskThreadId(before.tasks[taskIndex])
      const newId = getRuntimeTaskThreadId(after.tasks[taskIndex])
      if (oldId === newId) continue
      edits ??= previous.edits?.clone() ?? new BTreeEx<string, readonly PinLocation[]>()
      const index = { base: previous.base, edits }
      const position = { projectIndex, workspaceIndex, taskIndex }
      if (oldId !== null) {
        const rest = locations(index, oldId).filter(item => compareLocation(item, position) !== 0)
        if (rest.length || previous.base.has(oldId)) edits.set(oldId, rest)
        else edits.delete(oldId)
      }
      if (newId !== null)
        edits.set(newId, [...locations(index, newId), position].sort(compareLocation))
    }
  }
  return {
    changed,
    publish(next: RuntimeWorkListResponse) {
      if (previous) pinIndexes.set(next, edits ? { base: previous.base, edits } : previous)
    },
  }
}

type PinIdentity = Pick<RuntimeTaskPinRequest, 'deviceId' | 'threadId'>
function* pinTargets(
  work: RuntimeWorkListResponse,
  request: PinIdentity,
  scope: 'runtime' | 'sidebar'
) {
  for (const { projectIndex, workspaceIndex, taskIndex } of locations(
    pinIndex(work),
    request.threadId
  )) {
    const project = projectIndex === null ? undefined : work.projects[projectIndex]
    const workspace = (project ? project.deviceWorkspaces : work.chats)[workspaceIndex]
    const device = request.deviceId
    const owner = project?.project.stateDeviceId ?? workspace.deviceId
    if (
      device === owner ||
      (scope === 'runtime' && (device === workspace.deviceId || device === workspace.remoteHostId))
    )
      yield { projectIndex, workspaceIndex, workspace, taskIndex }
  }
}

export function findRuntimeTaskForPinRequest(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  request: RuntimeTaskPinRequest
): RuntimeTaskSummary | null {
  if (!runtimeWork) return null
  const first = pinTargets(runtimeWork, request, 'runtime').next().value
  return first ? first.workspace.tasks[first.taskIndex] : null
}

export function runtimeTaskPinPatch(pinned: boolean): Partial<RuntimeTaskSummary> {
  return { pinned, ...(!pinned ? { pinnedOrder: undefined } : {}) }
}

export function mapChanged<T>(items: T[], update: (item: T, index: number) => T): T[] {
  let result = items
  items.forEach((item, index) => {
    const updated = update(item, index)
    if (item === updated) return
    if (result === items) result = items.slice()
    result[index] = updated
  })
  return result
}

export function updateRuntimeWorkTaskPinned(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  request: RuntimeTaskPinRequest,
  restoredOrder?: RuntimeTaskSummary['pinnedOrder'],
  onChanged?: (
    previous: RuntimeDeviceWorkspace,
    next: RuntimeDeviceWorkspace,
    positions: readonly number[]
  ) => void
): RuntimeWorkListResponse | null {
  if (!runtimeWork) return null

  return patchPinTargets(
    runtimeWork,
    request,
    'runtime',
    task =>
      normalizeRuntimeTaskSummary({
        ...task,
        ...runtimeTaskPinPatch(request.pinned),
        ...(request.pinned && restoredOrder !== undefined ? { pinnedOrder: restoredOrder } : {}),
      }),
    onChanged
  )
}

// Sidebar presentation uses only the owner identity. Transport aliases must
// neither acknowledge a pending write nor override a different owner's pin.
export function hasSidebarPinTarget(
  work: RuntimeWorkListResponse | null | undefined,
  request: PinIdentity,
  visible: (workspace: RuntimeDeviceWorkspace, task: RuntimeTaskSummary, isChat: boolean) => boolean
) {
  if (!work) return false
  for (const { workspace, taskIndex, projectIndex } of pinTargets(work, request, 'sidebar')) {
    if (visible(workspace, workspace.tasks[taskIndex], projectIndex === null)) return true
  }
  return false
}

export function readSidebarPins(
  work: RuntimeWorkListResponse | null | undefined,
  pending: ReadonlyMap<string, PinIdentity>
) {
  const states = new Map<string, boolean>()
  if (work)
    for (const [key, request] of pending) {
      for (const { workspace, taskIndex } of pinTargets(work, request, 'sidebar'))
        states.set(key, Boolean(workspace.tasks[taskIndex].pinned))
    }
  return states
}

export function projectSidebarPin(
  work: RuntimeWorkListResponse,
  request: PinIdentity,
  pinned: boolean
) {
  return patchPinTargets(work, request, 'sidebar', task =>
    Boolean(task.pinned) === pinned ? task : { ...task, pinned }
  )
}

function patchPinTargets(
  runtimeWork: RuntimeWorkListResponse,
  request: PinIdentity,
  scope: 'runtime' | 'sidebar',
  patch: (task: RuntimeTaskSummary) => RuntimeTaskSummary,
  onChanged?: Parameters<typeof updateRuntimeWorkTaskPinned>[3]
) {
  let { projects, chats } = runtimeWork
  // Equal thread ids can occur in multiple workspaces and on multiple rows.
  // Positions follow inventory order, so each changed workspace is published once.
  const targets = pinTargets(runtimeWork, request, scope)
  let cursor = targets.next()
  if (cursor.done) return runtimeWork
  while (!cursor.done) {
    const { workspace, projectIndex, workspaceIndex } = cursor.value
    let { tasks } = workspace
    const changed: number[] = []
    do {
      const { taskIndex } = cursor.value
      const current = tasks[taskIndex]
      const value = patch(current)
      if (value !== current) {
        changed.push(taskIndex)
        tasks = replacePinRow(tasks, taskIndex, value)
      }
      cursor = targets.next()
    } while (
      !cursor.done &&
      cursor.value.projectIndex === projectIndex &&
      cursor.value.workspaceIndex === workspaceIndex
    )
    if (!changed.length) continue
    const updated = { ...workspace, tasks }
    reuseRuntimeSidebarWorkspaceInventory(workspace, updated, changed)
    onChanged?.(workspace, updated, changed)
    if (projectIndex === null)
      chats = replacePinnedWorkspace(chats, workspaceIndex, updated, changed)
    else {
      const project = projects[projectIndex]
      projects = replacePinRow(projects, projectIndex, {
        ...project,
        deviceWorkspaces: replacePinnedWorkspace(
          project.deviceWorkspaces,
          workspaceIndex,
          updated,
          changed
        ),
      })
    }
  }
  if (projects === runtimeWork.projects && chats === runtimeWork.chats) return runtimeWork
  const next = { ...runtimeWork, projects, chats }
  pinIndexes.set(next, pinIndex(runtimeWork))
  reuseRuntimeTaskLocations(runtimeWork, next)
  reuseListedIssueIndex(runtimeWork, next)
  reuseRuntimeWorkProjectIndex(runtimeWork, next)
  reuseChangeRequestObservations(runtimeWork, next)
  return next
}

export function updateRuntimeWorkTaskTitle(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress,
  title: string
): RuntimeWorkListResponse | null {
  return updateRuntimeWorkTask(runtimeWork, address, { title })
}

export function runtimeWorkContainsTask(
  runtimeWork: RuntimeWorkListResponse,
  address: RuntimeTaskAddress
): boolean {
  const workspaces = [
    ...runtimeWork.projects.flatMap(project => project.deviceWorkspaces),
    ...runtimeWork.chats,
  ]
  return workspaces.some(workspace =>
    workspace.tasks.some(task =>
      runtimeTaskMatchesArchivedAddress(runtimeTaskAddressFromWorkspace(workspace, task), address)
    )
  )
}

function runtimeTaskMatchesArchivedAddress(
  taskAddress: RuntimeTaskAddress,
  archivedAddress: RuntimeTaskAddress
): boolean {
  if (taskAddress.taskId !== archivedAddress.taskId) return false
  return taskAddress.deviceId === archivedAddress.deviceId
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isDeviceStatus(value: unknown): value is DeviceInfo['status'] {
  return value === 'online' || value === 'offline' || value === 'busy'
}

export function getDeviceEventId(payload: unknown): string | null {
  if (!isRecord(payload) || typeof payload.device_id !== 'string') return null
  const deviceId = payload.device_id.trim()
  return deviceId || null
}

export function getDeviceEventName(payload: unknown): string | null {
  if (!isRecord(payload) || typeof payload.name !== 'string') return null
  const name = payload.name.trim()
  return name || null
}

export function getCommandStdoutObject(stdout: unknown): Record<string, unknown> | null {
  return isRecord(stdout) ? stdout : null
}

function getLastProjectStorageKey(ownershipKey: string) {
  return `wework.lastProjectId.${ownershipKey}`
}

export function writeLastProjectId(ownershipKey: string, projectId: number | null) {
  try {
    window.localStorage.setItem(
      getLastProjectStorageKey(ownershipKey),
      projectId === null ? 'none' : String(projectId)
    )
  } catch {
    // Ignore storage failures; project selection still works for the current session.
  }
}

export function readLastProjectId(ownershipKey: string): number | null | undefined {
  try {
    const storedValue = window.localStorage.getItem(getLastProjectStorageKey(ownershipKey))
    if (storedValue === null) return undefined
    if (storedValue === 'none') return null
    const value = Number(storedValue)
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  } catch {
    return undefined
  }
}

export function resolveComposerProjectPluginNames(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  currentProjectId: number | null | undefined,
  currentRuntimeTask: RuntimeTaskAddress | null | undefined
): string[] | null {
  const task = findRuntimeTask(runtimeWork, currentRuntimeTask)
  if (task?.projectPluginIds !== undefined) {
    return normalizeProjectPluginNames(task.projectPluginIds)
  }

  if (!runtimeWork) return null
  const taskProject = findRuntimeTaskProjectWork(runtimeWork, currentRuntimeTask)
  const indexedProject =
    taskProject || currentProjectId == null
      ? null
      : getRuntimeWorkProjectPositionIndex(runtimeWork, currentProjectId)
  const project =
    taskProject ?? (indexedProject ? runtimeWork.projects[indexedProject.projectIndex] : null)
  if (!project || !isDeviceRuntimeProject(project.project)) return null
  return normalizeProjectPluginNames(
    (project.project.aiSettings?.plugins ?? []).map(plugin => plugin.pluginName)
  )
}

export function hydrateRuntimeTaskAddress(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress
): RuntimeTaskAddress {
  const workspace = findRuntimeTaskWorkspace(runtimeWork, address)
  const task = findRuntimeTask(runtimeWork, address)
  if (!workspace || !task) return address
  return {
    ...address,
    runtime: task.runtime,
    workspacePath: getRuntimeTaskWorkspacePath(workspace, task),
    ...(task.threadId ? { threadId: task.threadId } : {}),
    ...(task.runtimeHandle ? { runtimeHandle: task.runtimeHandle } : {}),
  }
}

export function ordinaryStandaloneDeviceId(
  state: Pick<WorkbenchState, 'standaloneDeviceId' | 'standaloneDevicePin'>
) {
  return state.standaloneDevicePin
    ? state.standaloneDevicePin.restoreDeviceId
    : state.standaloneDeviceId
}

export function getRememberedStandaloneDeviceId(
  user: User,
  devices: DeviceInfo[],
  fallbackDeviceId?: string | null
) {
  return getPreferredStandaloneDeviceId(
    devices,
    user.preferences?.default_execution_target ?? fallbackDeviceId
  )
}

export function getDefaultProjectDeviceWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): RuntimeDeviceWorkspace | null {
  if (!runtimeWork) return null
  const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
  if (!indexed) return null
  const projectWork = runtimeWork.projects[indexed.projectIndex]
  if (!projectWork) return null
  const workspaces = indexed.availableWorkspaceIndexes.map(
    workspaceIndex => projectWork.deviceWorkspaces[workspaceIndex]
  )
  if (workspaces.length === 1) return workspaces[0]

  if (!isDeviceRuntimeProject(projectWork.project)) return null

  const primaryRoot = projectWork.project.roots?.[0]?.path
  if (primaryRoot) {
    const normalizedPrimaryRoot = normalizeRuntimeWorkspacePath(primaryRoot)
    const primaryWorkspace = workspaces.find(
      workspace => normalizeRuntimeWorkspacePath(workspace.workspacePath) === normalizedPrimaryRoot
    )
    if (primaryWorkspace) return primaryWorkspace
  }
  return new Set(workspaces.map(workspace => workspace.remoteHostId || workspace.deviceId)).size <=
    1
    ? (workspaces[0] ?? null)
    : null
}

export function getDefaultProjectDeviceWorkspaceId(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined
): number | null {
  return getDefaultProjectDeviceWorkspace(runtimeWork, projectId)?.id ?? null
}

export function findSelectableProject(
  projects: ProjectWithTasks[],
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number
): ProjectWithTasks | null {
  const project = projects.find(item => item.id === projectId)
  if (project) return project
  if (!runtimeWork) return null
  const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
  const runtimeProject = indexed ? runtimeWork.projects[indexed.projectIndex] : undefined
  return runtimeProject ? runtimeProjectToProject(runtimeProject) : null
}

export function findProjectDeviceWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined,
  deviceWorkspaceId: number | null | undefined
): RuntimeDeviceWorkspace | null {
  if (deviceWorkspaceId) {
    if (!runtimeWork) return null
    const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
    if (!indexed) return null
    const workspaceIndex = indexed.availableWorkspaceIndexById.get(deviceWorkspaceId)
    return workspaceIndex === undefined
      ? null
      : (runtimeWork.projects[indexed.projectIndex]?.deviceWorkspaces[workspaceIndex] ?? null)
  }
  return getDefaultProjectDeviceWorkspace(runtimeWork, projectId)
}

export function findProjectMetadataDeviceWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projectId: number | null | undefined,
  deviceWorkspaceId: number | null | undefined
): RuntimeDeviceWorkspace | null {
  if (!runtimeWork) return null
  const indexed = getRuntimeWorkProjectPositionIndex(runtimeWork, projectId)
  if (!indexed) return null
  const projectWork = runtimeWork.projects[indexed.projectIndex]
  if (!projectWork) return null
  if (deviceWorkspaceId) {
    const workspaceIndex = indexed.workspaceIndexById.get(deviceWorkspaceId)
    return workspaceIndex === undefined
      ? null
      : (projectWork.deviceWorkspaces[workspaceIndex] ?? null)
  }
  const workspaces = projectWork.deviceWorkspaces
  if (workspaces.length === 1) return workspaces[0]

  if (!isDeviceRuntimeProject(projectWork.project)) return null

  const primaryRoot = projectWork.project.roots?.[0]?.path
  if (primaryRoot) {
    const normalizedPrimaryRoot = normalizeRuntimeWorkspacePath(primaryRoot)
    const primaryWorkspace = workspaces.find(
      workspace => normalizeRuntimeWorkspacePath(workspace.workspacePath) === normalizedPrimaryRoot
    )
    if (primaryWorkspace) return primaryWorkspace
  }
  return new Set(workspaces.map(workspace => workspace.remoteHostId || workspace.deviceId)).size <=
    1
    ? (workspaces[0] ?? null)
    : null
}

const MARKDOWN_MENTION_PATTERN = /\[([^\]]+)]\(([^)]+)\)/g
const LEADING_TOOL_MENTION_PATTERN =
  /^(?:\[(?:\$|@)[^\]]+]\((?:(?:skill|app|plugin):\/\/[^)\n]+|\/[^)\n]*SKILL\.md)\)\s*)+/

function runtimeTitleText(value: string): string {
  const normalizedValue = value.trim()
  const withoutLeadingToolMentions = normalizedValue
    .replace(LEADING_TOOL_MENTION_PATTERN, '')
    .trim()

  return (withoutLeadingToolMentions || normalizedValue)
    .replace(MARKDOWN_MENTION_PATTERN, (_match, label: string) => label)
    .replace(/\s+/g, ' ')
    .trim()
}

export function buildRuntimeTaskTitle(message: string, fallback?: string): string {
  const title = runtimeTitleText(fallback || message)
  return truncateRuntimeTaskTitle(title) ?? EMPTY_MESSAGE_TASK_TITLE
}

export {
  createRuntimeTaskId,
  createRuntimeTaskIdFromSeed,
} from '@wegent/chat-core/runtime-task-identity'
