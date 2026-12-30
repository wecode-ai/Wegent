import {
  findRuntimeProjectWorkByUiId,
  findRuntimeTask,
  findRuntimeTaskWorkspace,
} from '@wegent/chat-core/runtime-task-lookup'
import { getDefaultRuntimeProvider, taskAddressRuntimeField } from '@/providers'
import { dequal } from 'dequal'
import type {
  DeviceWorkspaceResponse,
  DeviceInfo,
  RuntimeTaskSummary,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeProjectWork,
  RuntimeWorkListResponse,
} from '@/types/api'
import type { WorkbenchState } from '@/types/workbench'
import { getLocalRuntimeSourceIdentity } from '@/lib/local-runtime-sidebar-identity'
import {
  normalizeRuntimeWorkspacePath,
  runtimeProjectToProject,
  runtimeProjectUiId,
  standaloneRuntimeProjectKey,
} from '@/lib/runtime-project'
import { findWorkbenchDevice, workbenchDeviceMatchesId } from '@/lib/workbench-device'
import type { PendingInventoryTask } from './runtimeTaskCreation'
import { runtimeWorkspaceMatches, workspaceLookup } from './runtimeWorkspaceIndex'
import {
  findRuntimeTaskProjectWork,
  getDefaultProjectDeviceWorkspaceId,
  mergeRuntimeTaskHandles,
  updateRuntimeWorkTask,
} from './workbenchRuntimeHelpers'
import {
  normalizeRuntimeTaskSummary,
  mergeRuntimeTaskSnapshotMetadata,
  shouldReplaceRuntimeTaskProjection,
  isNewerRuntimeTaskSnapshotRevision,
} from './runtimeTaskLifecycle/projection'

type WorkbenchDeviceStatus = DeviceInfo['status']

const OPTIMISTIC_TASK_PRESERVE_MS = 2 * 60 * 1000

export function keepDevicesOnTransientEmpty(
  currentDevices: DeviceInfo[],
  nextDevices: DeviceInfo[]
): DeviceInfo[] {
  if (nextDevices.length > 0) return reuseSnapshot(currentDevices, nextDevices)
  if (currentDevices.length > 0) return currentDevices
  return nextDevices
}

export function reuseSnapshot<T>(previous: T, next: T): T {
  return dequal(previous, next) ? previous : next
}

// The local runtime identity is stored on a symbol, outside dequal's keys.
// Check it at the leaves and preserve changed references up to the store.
function sameRuntimeSource(previous: object, next: object) {
  return dequal(getLocalRuntimeSourceIdentity(previous), getLocalRuntimeSourceIdentity(next))
}

export function updateRuntimeWorkDeviceStatus(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  deviceId: string,
  status: WorkbenchDeviceStatus,
  device?: DeviceInfo
): RuntimeWorkListResponse | null {
  if (!runtimeWork) return null

  const updateWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => {
    const matchesDevice =
      workspace.deviceId === deviceId ||
      workspace.remoteHostId === deviceId ||
      Boolean(
        device &&
        (workbenchDeviceMatchesId(device, workspace.deviceId) ||
          (workspace.remoteHostId && workbenchDeviceMatchesId(device, workspace.remoteHostId)))
      )
    if (!matchesDevice) return workspace
    return {
      ...workspace,
      deviceStatus: status,
      available: status !== 'offline',
    }
  }

  return {
    ...runtimeWork,
    projects: runtimeWork.projects.map(project => ({
      ...project,
      deviceWorkspaces: project.deviceWorkspaces.map(updateWorkspace),
    })),
    chats: runtimeWork.chats.map(updateWorkspace),
  }
}

export function mergeRuntimeWorkPreservingTaskOrder(
  current: RuntimeWorkListResponse | null | undefined,
  next: RuntimeWorkListResponse | null,
  removedHostIds?: ReadonlySet<string>
): RuntimeWorkListResponse | null {
  const normalizedCurrent = current ? normalizeRuntimeWorkTasks(current) : null
  const normalizedNext = next ? normalizeRuntimeWorkTasks(next) : null
  if (!normalizedCurrent || !normalizedNext) return normalizedNext

  const merge = new WorkspaceMerge()
  // An executor can resolve a chat into a project or a prepared worktree.
  const pending: PendingTaskFilter = (task, workspace) =>
    isFreshOptimisticRuntimeTask(task) &&
    !(
      task.awaitingInventory && removedHostIds?.has(workspace.remoteHostId || workspace.deviceId)
    ) &&
    !findRuntimeTask(normalizedNext, { deviceId: workspace.deviceId, taskId: task.taskId })
  const projects = mergeProjects(merge, normalizedCurrent, normalizedNext.projects, pending)
  const chats = merge.workspaces(normalizedCurrent.chats, normalizedNext.chats, pending)
  merge.preserveOptimistic(normalizedCurrent.chats, chats, pending)
  const chatSummary = summarizeMergedWorkspaces(normalizedCurrent.chats, chats)
  let totalTasks = chatSummary.totalTasks
  let sameProjects = projects.length === normalizedCurrent.projects.length
  for (const [index, project] of projects.entries()) {
    const previous = normalizedCurrent.projects[index]
    const summary = summarizeMergedWorkspaces(previous?.deviceWorkspaces, project.deviceWorkspaces)
    project.deviceWorkspaces = summary.workspaces
    project.totalTasks = summary.totalTasks
    totalTasks += summary.totalTasks
    if (
      previous?.deviceWorkspaces === project.deviceWorkspaces &&
      sameRuntimeSource(previous.project, project.project)
    )
      projects[index] = reuseSnapshot(previous, project)
    sameProjects &&= projects[index] === previous
  }
  const merged = {
    ...normalizedNext,
    projects: sameProjects ? normalizedCurrent.projects : projects,
    chats: chatSummary.workspaces,
    totalTasks,
  }
  return sameProjects && merged.chats === normalizedCurrent.chats
    ? reuseSnapshot(normalizedCurrent, merged)
    : merged
}

// Only share the array after optimistic workspaces have been appended. The
// sidebar caches task order and project status by this immutable snapshot.
function summarizeMergedWorkspaces(
  current: RuntimeDeviceWorkspace[] | undefined,
  merged: RuntimeDeviceWorkspace[]
) {
  let totalTasks = 0
  let unchanged = current?.length === merged.length
  for (const [index, workspace] of merged.entries()) {
    totalTasks += workspace.tasks.length
    unchanged &&= current?.[index] === workspace
  }
  return { totalTasks, workspaces: unchanged && current ? current : merged }
}

function mergeProjects(
  merge: WorkspaceMerge,
  current: RuntimeWorkListResponse,
  next: RuntimeProjectWork[],
  pending: PendingTaskFilter
) {
  const byId = new Map<number, RuntimeProjectWork>()
  const projects = next.map(work => {
    const id = runtimeProjectUiId(work.project)
    const previous = findRuntimeProjectWorkByUiId(current, id)
    const merged = {
      ...work,
      deviceWorkspaces: merge.workspaces(
        previous?.deviceWorkspaces,
        work.deviceWorkspaces,
        pending
      ),
    }
    if (!byId.has(id)) byId.set(id, merged)
    return merged
  })
  for (const work of current.projects) {
    const id = runtimeProjectUiId(work.project)
    const target = byId.get(id)
    if (target) {
      merge.preserveOptimistic(work.deviceWorkspaces, target.deviceWorkspaces, pending)
      continue
    }
    const deviceWorkspaces = work.deviceWorkspaces
      .map(workspace => optimisticWorkspaceOnly(workspace, pending))
      .filter((workspace): workspace is RuntimeDeviceWorkspace => Boolean(workspace))
    if (deviceWorkspaces.length) {
      const retained = { ...work, deviceWorkspaces }
      projects.push(retained)
      byId.set(id, retained)
    }
  }
  return projects
}

// Keep lookup state local to a refresh. Only output arrays grow, by appending
// optimistic workspaces that have not appeared in the executor snapshot yet.
class WorkspaceMerge {
  private readonly lookups = new Map<RuntimeDeviceWorkspace[], ReturnType<typeof workspaceLookup>>()
  private readonly tasks = new Map<RuntimeDeviceWorkspace, ReturnType<typeof indexTasks>>()

  private find(workspaces: RuntimeDeviceWorkspace[], workspace: RuntimeDeviceWorkspace) {
    if (workspaces.length <= 1) {
      const first = workspaces[0]
      return first && runtimeWorkspaceMatches(first, workspace) ? first : undefined
    }
    let lookup = this.lookups.get(workspaces)
    if (!lookup) {
      lookup = workspaceLookup(workspaces)
      this.lookups.set(workspaces, lookup)
    }
    return lookup(workspace)
  }

  workspaces(
    current: RuntimeDeviceWorkspace[] | undefined,
    next: RuntimeDeviceWorkspace[],
    isPending: PendingTaskFilter
  ): RuntimeDeviceWorkspace[] {
    if (!current?.length) return next.slice()
    return next.map(workspace => {
      const previous = this.find(current, workspace)
      if (!previous) return workspace
      const merged = {
        ...workspace,
        tasks: this.mergeTasks(previous, workspace.tasks, isPending),
      }
      return sameRuntimeSource(previous, workspace) ? reuseSnapshot(previous, merged) : merged
    })
  }

  private mergeTasks(
    previous: RuntimeDeviceWorkspace,
    next: RuntimeTaskSummary[],
    isPending: PendingTaskFilter
  ) {
    const current = previous.tasks
    const nextById = new Map<string, RuntimeTaskSummary>()
    let aligned = current.length === next.length
    next.forEach((task, index) => {
      if (aligned && current[index].taskId !== task.taskId) aligned = false
      nextById.set(task.taskId, task)
    })
    // Duplicate ids require the list merge's last-write and ordering semantics.
    if (aligned && nextById.size === next.length) {
      return mapChanged(current, (task, index) => mergeTask(task, next[index]))
    }
    let index = this.tasks.get(previous)
    if (index?.isPending !== isPending) {
      index = indexTasks(previous, isPending)
      this.tasks.set(previous, index)
    }
    return mergeRuntimeTasks(current, nextById, index)
  }

  preserveOptimistic(
    current: RuntimeDeviceWorkspace[],
    merged: RuntimeDeviceWorkspace[],
    isPending: PendingTaskFilter
  ) {
    for (const workspace of current) {
      if (!workspace.tasks.some(isFreshOptimisticRuntimeTask) || this.find(merged, workspace))
        continue
      const pending = optimisticWorkspaceOnly(workspace, isPending)
      if (pending) merged.push(pending)
    }
  }
}

function mapChanged<T>(items: T[], update: (item: T, index: number) => T): T[] {
  let result = items
  items.forEach((item, index) => {
    const updated = update(item, index)
    if (item === updated) return
    if (result === items) result = items.slice()
    result[index] = updated
  })
  return result
}

function normalizeRuntimeWorkTasks(work: RuntimeWorkListResponse): RuntimeWorkListResponse {
  const normalizeWorkspace = (workspace: RuntimeDeviceWorkspace) => {
    const tasks = mapChanged(workspace.tasks, normalizeRuntimeTaskSummary)
    return workspace.tasks === tasks ? workspace : { ...workspace, tasks }
  }
  const projects = mapChanged(work.projects, project => {
    const deviceWorkspaces = mapChanged(project.deviceWorkspaces, normalizeWorkspace)
    return project.deviceWorkspaces === deviceWorkspaces
      ? project
      : { ...project, deviceWorkspaces }
  })
  const chats = mapChanged(work.chats, normalizeWorkspace)
  return projects === work.projects && chats === work.chats ? work : { ...work, projects, chats }
}

// A workspace without worktree metadata may match multiple incoming
// workspaces. Only visit the tasks each one will actually display.
function indexTasks(workspace: RuntimeDeviceWorkspace, isPending: PendingTaskFilter) {
  const byId = new Map<string, number[]>()
  const pending: number[] = []
  workspace.tasks.forEach((task, index) => {
    const positions = byId.get(task.taskId)
    if (positions) positions.push(index)
    else byId.set(task.taskId, [index])
    if (isPending(task, workspace)) pending.push(index)
  })
  return { byId, pending, isPending }
}

function mergeRuntimeTasks(
  current: RuntimeTaskSummary[],
  nextById: Map<string, RuntimeTaskSummary>,
  { byId, pending }: ReturnType<typeof indexTasks>
) {
  const retained = pending.filter(index => !nextById.has(current[index].taskId))
  const appended: RuntimeTaskSummary[] = []
  for (const [id, task] of nextById) {
    const positions = byId.get(id)
    if (!positions) appended.push(task)
    else for (const position of positions) retained.push(position)
  }

  const ordered = retained
    .sort((a, b) => a - b)
    .map(index => {
      const task = current[index]
      const nextTask = nextById.get(task.taskId)
      return nextTask ? mergeTask(task, nextTask) : task
    })
  return ordered.concat(appended)
}

function mergeTask(task: PendingInventoryTask, nextTask: RuntimeTaskSummary) {
  if (task.awaitingInventory) {
    task = { ...task }
    delete task.awaitingInventory
  }
  return reuseSnapshot(
    task,
    shouldReplaceRuntimeTaskProjection(task, nextTask)
      ? mergeRuntimeTaskSnapshotMetadata(nextTask, task)
      : mergeRuntimeTaskListState(task, nextTask)
  )
}

function mergeRuntimeTaskListState(
  current: RuntimeTaskSummary,
  next: RuntimeTaskSummary
): RuntimeTaskSummary {
  const merged = mergeRuntimeTaskSnapshotMetadata(current, next)
  // An older list can still carry the native thread from before the handoff.
  const sameSegment = !merged.activeSegmentId || merged.activeSegmentId === next.activeSegmentId
  const threadId = sameSegment && next.threadId
  if (
    (!threadId || threadId === merged.threadId) &&
    (next.pinned === undefined || next.pinned === merged.pinned) &&
    (next.pinnedOrder === undefined || next.pinnedOrder === merged.pinnedOrder) &&
    (next.sidebarOrder === undefined || next.sidebarOrder === merged.sidebarOrder)
  ) {
    return merged
  }
  return {
    ...merged,
    ...(threadId ? { threadId } : {}),
    ...(next.pinned === undefined ? {} : { pinned: next.pinned }),
    ...(next.pinnedOrder === undefined ? {} : { pinnedOrder: next.pinnedOrder }),
    ...(next.sidebarOrder === undefined ? {} : { sidebarOrder: next.sidebarOrder }),
  }
}

// Older in-flight inventories may arrive after the executor has acknowledged creation.
// Retain membership until the owner lists the task or explicitly removes it.

export function applyCreatedRuntimeTask(
  current: RuntimeWorkListResponse | null | undefined,
  project: ProjectWithTasks | null,
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): RuntimeWorkListResponse {
  const address = { deviceId: workspace.deviceId, taskId: task.taskId }
  const previous: PendingInventoryTask | null = findRuntimeTask(current, address)
  const existing = findRuntimeTaskWorkspace(current, address)
  const receipt: PendingInventoryTask = { ...task, awaitingInventory: true }
  if (current && previous && existing) {
    if (
      isNewerRuntimeTaskSnapshotRevision(previous.snapshotRevision, task.snapshotRevision) ||
      (!previous.optimistic && !shouldReplaceRuntimeTaskProjection(previous, task))
    ) {
      if (previous.awaitingInventory) return current
      const pending: PendingInventoryTask = { ...previous, awaitingInventory: true }
      return updateRuntimeWorkTask(current, address, pending)
    }
    if (
      runtimeWorkspaceMatches(existing, workspace) &&
      existing.worktreeId === workspace.worktreeId &&
      existing.workspaceKind === workspace.workspaceKind
    ) {
      return updateRuntimeWorkTask(current, address, receipt)
    }
  }
  return upsertOptimisticRuntimeTask(current, project, workspace, receipt, !previous)
}

function isOptimisticRuntimeTask(task: RuntimeTaskSummary): boolean {
  return task.status === 'creating' || task.optimistic === true
}

function isFreshOptimisticRuntimeTask(task: PendingInventoryTask): boolean {
  if (task.awaitingInventory) return true
  if (!isOptimisticRuntimeTask(task)) return false
  const rawTimestamp = task.updatedAt ?? task.createdAt
  const timestamp = typeof rawTimestamp === 'number' ? rawTimestamp : Date.parse(rawTimestamp ?? '')
  return Number.isNaN(timestamp) || Date.now() - timestamp < OPTIMISTIC_TASK_PRESERVE_MS
}

type PendingTaskFilter = (task: PendingInventoryTask, workspace: RuntimeDeviceWorkspace) => boolean

function optimisticWorkspaceOnly(
  workspace: RuntimeDeviceWorkspace,
  isPending: PendingTaskFilter
): RuntimeDeviceWorkspace | null {
  const tasks = workspace.tasks.filter(task => isPending(task, workspace))
  return tasks.length > 0 ? { ...workspace, tasks } : null
}

function upsertRuntimeWorkspace(
  workspaces: RuntimeDeviceWorkspace[],
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary,
  knownNew: boolean
): RuntimeDeviceWorkspace[] {
  if (knownNew) {
    const index = workspaces.findIndex(
      item => item.deviceId === workspace.deviceId && runtimeWorkspaceMatches(item, workspace)
    )
    if (index < 0) return [{ ...workspace, tasks: [task] }, ...workspaces]
    const next = workspaces.slice()
    const item = workspaces[index]
    next[index] = { ...item, ...workspace, tasks: [task, ...item.tasks] }
    return next
  }
  // A task may move to a prepared worktree. Keep all other workspaces intact.
  const next = workspaces.slice()
  let placed = false
  for (const [index, item] of workspaces.entries()) {
    if (item.deviceId !== workspace.deviceId) continue
    let found = false
    for (const current of item.tasks) {
      if (current.taskId !== task.taskId) continue
      // A newer executor snapshot owns both task state and grouping.
      if (!shouldReplaceRuntimeTaskProjection(current, task)) return workspaces
      found = true
    }
    const tasks = found ? item.tasks.filter(row => row.taskId !== task.taskId) : item.tasks
    if (!placed && runtimeWorkspaceMatches(item, workspace)) {
      next[index] = { ...item, ...workspace, tasks: [task, ...tasks] }
      placed = true
    } else if (found) {
      next[index] = { ...item, tasks }
    }
  }
  if (!placed) next.unshift({ ...workspace, tasks: [task] })
  return next
}

function countRuntimeTasks(workspaces: RuntimeDeviceWorkspace[]): number {
  return workspaces.reduce((total, workspace) => total + workspace.tasks.length, 0)
}

function countRuntimeWorkTasks(runtimeWork: RuntimeWorkListResponse): number {
  return (
    runtimeWork.projects.reduce(
      (total, project) => total + countRuntimeTasks(project.deviceWorkspaces),
      0
    ) + countRuntimeTasks(runtimeWork.chats)
  )
}

export function upsertOptimisticRuntimeTask(
  current: RuntimeWorkListResponse | null | undefined,
  project: ProjectWithTasks | null,
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary,
  knownNew = false
): RuntimeWorkListResponse {
  const currentRuntimeWork = current ?? {
    projects: [],
    chats: [],
    totalTasks: 0,
  }
  if (!project) {
    const chats = upsertRuntimeWorkspace(currentRuntimeWork.chats, workspace, task, knownNew)
    if (chats === currentRuntimeWork.chats) return currentRuntimeWork
    const nextRuntimeWork = { ...currentRuntimeWork, chats }
    return {
      ...nextRuntimeWork,
      totalTasks: knownNew
        ? currentRuntimeWork.totalTasks + 1
        : countRuntimeWorkTasks(nextRuntimeWork),
    }
  }

  let matchedProject = false
  let projects = currentRuntimeWork.projects
  for (const [index, projectWork] of currentRuntimeWork.projects.entries()) {
    if (runtimeProjectUiId(projectWork.project) !== project.id) continue
    matchedProject = true
    const deviceWorkspaces = upsertRuntimeWorkspace(
      projectWork.deviceWorkspaces,
      workspace,
      task,
      knownNew
    )
    if (deviceWorkspaces === projectWork.deviceWorkspaces) continue
    if (projects === currentRuntimeWork.projects) projects = projects.slice()
    projects[index] = {
      ...projectWork,
      deviceWorkspaces,
      totalTasks:
        knownNew && projectWork.totalTasks != null
          ? projectWork.totalTasks + 1
          : countRuntimeTasks(deviceWorkspaces),
    }
  }
  if (matchedProject && projects === currentRuntimeWork.projects) return currentRuntimeWork
  if (!matchedProject) {
    projects = projects.slice()
    projects.unshift({
      project: {
        key: `project:${project.id}`,
        id: project.id,
        name: project.name,
        description: project.description,
        color: project.color,
      },
      deviceWorkspaces: [{ ...workspace, tasks: [task] }],
      totalTasks: 1,
    })
  }

  const nextRuntimeWork = {
    ...currentRuntimeWork,
    projects,
  }
  return {
    ...nextRuntimeWork,
    totalTasks: knownNew
      ? currentRuntimeWork.totalTasks + 1
      : countRuntimeWorkTasks(nextRuntimeWork),
  }
}

export function removeOptimisticRuntimeTask(
  current: RuntimeWorkListResponse | null | undefined,
  address: RuntimeTaskAddress
): RuntimeWorkListResponse | null {
  if (!current) return null

  const removeFromWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace => ({
    ...workspace,
    tasks: workspace.tasks.filter(
      task =>
        task.taskId !== address.taskId ||
        !isOptimisticRuntimeTask(task) ||
        workspace.deviceId !== address.deviceId
    ),
  })
  const projects = current.projects.map(project => {
    const deviceWorkspaces = project.deviceWorkspaces.map(removeFromWorkspace)
    return {
      ...project,
      deviceWorkspaces,
      totalTasks: countRuntimeTasks(deviceWorkspaces),
    }
  })
  const chats = current.chats.map(removeFromWorkspace)
  const nextRuntimeWork = {
    ...current,
    projects,
    chats,
  }
  return {
    ...nextRuntimeWork,
    totalTasks: countRuntimeWorkTasks(nextRuntimeWork),
  }
}

export function reconcileCurrentRuntimeTaskAddress(
  currentRuntimeTask: RuntimeTaskAddress | null,
  devices: DeviceInfo[],
  runtimeWork: RuntimeWorkListResponse | null | undefined
): RuntimeTaskAddress | null {
  if (!currentRuntimeTask) return null
  const deviceId =
    findWorkbenchDevice(devices, currentRuntimeTask.deviceId)?.device_id ??
    currentRuntimeTask.deviceId
  const hydratedTask = findRuntimeTask(runtimeWork, { deviceId, taskId: currentRuntimeTask.taskId })
  if (!hydratedTask) return currentRuntimeTask
  return reconcileRuntimeTaskAddress(currentRuntimeTask, hydratedTask, {
    deviceId,
    ...taskAddressRuntimeField(hydratedTask.runtime),
  })
}

// Inventory may omit the default runtime. A live pane needs it explicitly so
// command capabilities cannot fall back to the outgoing runtime in a stale list.
export function reconcileRuntimeTaskAddress(
  currentRuntimeTask: RuntimeTaskAddress,
  hydratedTask: RuntimeTaskSummary,
  destination: Pick<RuntimeTaskAddress, 'deviceId' | 'runtime'> = {
    deviceId: currentRuntimeTask.deviceId,
    runtime: hydratedTask.runtime,
  }
): RuntimeTaskAddress {
  const currentRuntime =
    currentRuntimeTask.runtime ??
    currentRuntimeTask.runtimeHandle?.runtime ??
    getDefaultRuntimeProvider().id
  const runtimeSwitched = Boolean(hydratedTask.runtime && hydratedTask.runtime !== currentRuntime)
  const currentProviderInstance =
    typeof currentRuntimeTask.runtimeHandle?.providerInstanceId === 'string'
      ? currentRuntimeTask.runtimeHandle.providerInstanceId
      : null
  const hydratedProviderInstance =
    typeof hydratedTask.runtimeHandle?.providerInstanceId === 'string'
      ? hydratedTask.runtimeHandle.providerInstanceId
      : null
  const instanceSwitched = Boolean(
    currentProviderInstance &&
    hydratedProviderInstance &&
    currentProviderInstance !== hydratedProviderInstance
  )
  const segmentSwitched = Boolean(
    (hydratedTask.handoffCount ?? 0) > 0 && !hydratedTask.threadId && currentRuntimeTask.threadId
  )
  const handoffSwitched = runtimeSwitched || instanceSwitched || segmentSwitched
  const runtimeHandle = mergeRuntimeTaskHandles(
    currentRuntimeTask.runtimeHandle,
    hydratedTask.runtimeHandle
  )
  if (handoffSwitched && runtimeHandle) {
    for (const staleKey of [
      'runtime',
      'executionRequest',
      'execution_request',
      'threadId',
      'thread_id',
      'sessionId',
      'session_id',
      'conversationId',
      'conversation_id',
      'threadPath',
      'modelProviderRouting',
      'providerInstanceId',
      'providerRevision',
      'executorSession',
      'runtimePermissionProfile',
      'claudePermissionMode',
      'modelSelection',
      'model_selection',
    ]) {
      if (!Object.hasOwn(hydratedTask.runtimeHandle ?? {}, staleKey)) {
        delete runtimeHandle[staleKey]
      }
    }
  }
  const nextAddress: RuntimeTaskAddress = {
    ...currentRuntimeTask,
    ...destination,
    workspacePath: hydratedTask.workspacePath || undefined,
    ...(hydratedTask.threadId ? { threadId: hydratedTask.threadId } : {}),
    ...(runtimeHandle ? { runtimeHandle } : {}),
  }
  if (runtimeSwitched && !destination.runtime) delete nextAddress.runtime
  if (handoffSwitched && !hydratedTask.threadId) {
    delete nextAddress.threadId
  }
  return reuseSnapshot(currentRuntimeTask, nextAddress)
}

export function resolveCurrentProjectAfterRefresh(
  currentProject: ProjectWithTasks | null,
  projects: ProjectWithTasks[],
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  currentRuntimeTask: RuntimeTaskAddress | null
): ProjectWithTasks | null {
  const taskProject = findRuntimeTaskProjectWork(runtimeWork, currentRuntimeTask)
  if (taskProject) {
    return (
      projects.find(project => project.id === runtimeProjectUiId(taskProject.project)) ??
      runtimeProjectToProject(taskProject)
    )
  }
  if (!currentProject) return null

  const backendProject = projects.find(project => project.id === currentProject.id)
  if (backendProject) return backendProject

  const runtimeProject = runtimeWork?.projects.find(
    projectWork => runtimeProjectUiId(projectWork.project) === currentProject.id
  )
  return runtimeProject ? runtimeProjectToProject(runtimeProject) : null
}

export function reconcileProjectWorkspaceSelection(
  state: WorkbenchState,
  runtimeWork: RuntimeWorkListResponse | null | undefined
): number | null {
  if (state.currentRuntimeTask || !state.currentProject || state.selectedDeviceWorkspaceId == null)
    return state.selectedDeviceWorkspaceId
  const nextProject = runtimeWork?.projects.find(
    item => runtimeProjectUiId(item.project) === state.currentProject?.id
  )
  if (
    !nextProject ||
    nextProject.deviceWorkspaces.some(workspace => workspace.id === state.selectedDeviceWorkspaceId)
  )
    return state.selectedDeviceWorkspaceId
  const previousProject = state.runtimeWork?.projects.find(
    item => runtimeProjectUiId(item.project) === state.currentProject?.id
  )
  const previousWorkspace = previousProject?.deviceWorkspaces.find(
    workspace => workspace.id === state.selectedDeviceWorkspaceId
  )
  if (previousWorkspace?.worktreeId || previousWorkspace?.workspaceKind === 'worktree')
    return state.selectedDeviceWorkspaceId
  return getDefaultProjectDeviceWorkspaceId(runtimeWork, state.currentProject.id)
}

function runtimeWorkspaceFromMapping(
  mapping: DeviceWorkspaceResponse,
  devices: DeviceInfo[]
): RuntimeDeviceWorkspace {
  const device = devices.find(item => item.device_id === mapping.deviceId)
  return {
    id: mapping.id,
    projectId: mapping.projectId,
    deviceId: mapping.deviceId,
    deviceName: device?.name ?? null,
    deviceStatus: device?.status ?? null,
    workspacePath: mapping.workspacePath,
    workspaceKind: mapping.label ?? 'workspace',
    label: mapping.label,
    repoUrl: mapping.repoUrl,
    repoRootFingerprint: mapping.repoRootFingerprint,
    mapped: true,
    available: device ? device.status !== 'offline' : true,
    tasks: [],
  }
}

function runtimeWorkspaceLabel(workspacePath: string, label?: string | null): string {
  const trimmedLabel = label?.trim()
  if (trimmedLabel) return trimmedLabel
  return workspacePath.split('/').filter(Boolean).at(-1) || workspacePath
}

function runtimeWorkspaceFromOpenedWorkspace(
  deviceId: string,
  workspacePath: string,
  label: string,
  devices: DeviceInfo[]
): RuntimeDeviceWorkspace {
  const device = devices.find(item => item.device_id === deviceId)
  return {
    id: null,
    projectId: null,
    deviceId,
    deviceName: device?.name ?? null,
    deviceStatus: device?.status ?? null,
    available: device ? device.status !== 'offline' : true,
    workspacePath,
    workspaceKind: 'workspace',
    label,
    workspaceSource: 'local',
    mapped: true,
    tasks: [],
  }
}

export function upsertOpenedRuntimeWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  devices: DeviceInfo[],
  deviceId: string,
  workspacePath: string,
  label?: string | null
): RuntimeWorkListResponse {
  const currentRuntimeWork = runtimeWork ?? {
    projects: [],
    chats: [],
    totalTasks: 0,
  }
  const normalizedDeviceId = deviceId.trim()
  const normalizedWorkspacePath = normalizeRuntimeWorkspacePath(workspacePath)
  if (
    findRuntimeProjectByWorkspace(currentRuntimeWork, normalizedDeviceId, normalizedWorkspacePath)
  ) {
    return currentRuntimeWork
  }
  const projectLabel = runtimeWorkspaceLabel(normalizedWorkspacePath, label)
  const nextWorkspace = runtimeWorkspaceFromOpenedWorkspace(
    normalizedDeviceId,
    normalizedWorkspacePath,
    projectLabel,
    devices
  )
  const projectKey = standaloneRuntimeProjectKey(normalizedWorkspacePath)
  const remainingProjects = currentRuntimeWork.projects
    .map(projectWork => ({
      ...projectWork,
      deviceWorkspaces: projectWork.deviceWorkspaces.filter(
        workspace =>
          !(
            workspace.deviceId === normalizedDeviceId &&
            normalizeRuntimeWorkspacePath(workspace.workspacePath) === normalizedWorkspacePath
          )
      ),
    }))
    .filter(projectWork => projectWork.deviceWorkspaces.length > 0)
  const projects = [
    {
      project: {
        key: projectKey,
        stateDeviceId: normalizedDeviceId,
        name: projectLabel,
      },
      deviceWorkspaces: [nextWorkspace],
      totalTasks: 0,
    },
    ...remainingProjects,
  ]
  const nextRuntimeWork = {
    ...currentRuntimeWork,
    projects,
    chats: currentRuntimeWork.chats.filter(
      workspace =>
        !(
          workspace.deviceId === normalizedDeviceId &&
          normalizeRuntimeWorkspacePath(workspace.workspacePath) === normalizedWorkspacePath
        )
    ),
  }

  return {
    ...nextRuntimeWork,
    totalTasks: countRuntimeWorkTasks(nextRuntimeWork),
  }
}

export function findRuntimeProjectByWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  deviceId: string,
  workspacePath: string
): RuntimeProjectWork | null {
  const normalizedDeviceId = deviceId.trim()
  const normalizedWorkspacePath = normalizeRuntimeWorkspacePath(workspacePath)
  if (!normalizedDeviceId || !normalizedWorkspacePath) return null

  return (
    runtimeWork?.projects.find(projectWork =>
      projectWork.deviceWorkspaces.some(
        workspace =>
          workspace.deviceId === normalizedDeviceId &&
          normalizeRuntimeWorkspacePath(workspace.workspacePath) === normalizedWorkspacePath
      )
    ) ?? null
  )
}

export function upsertPreparedRuntimeWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  projects: ProjectWithTasks[],
  devices: DeviceInfo[],
  mapping: DeviceWorkspaceResponse
): RuntimeWorkListResponse {
  const project = projects.find(item => item.id === mapping.projectId)
  const projectRef = {
    key: `project:${mapping.projectId}`,
    id: mapping.projectId,
    name: project?.name ?? '',
    description: project?.description,
    color: project?.color,
  }
  const currentRuntimeWork = runtimeWork ?? {
    projects: [],
    chats: [],
    totalTasks: 0,
  }
  const nextWorkspace = runtimeWorkspaceFromMapping(mapping, devices)
  const hasProject = currentRuntimeWork.projects.some(
    item => runtimeProjectUiId(item.project) === mapping.projectId
  )
  const projectsWithTarget = hasProject
    ? currentRuntimeWork.projects.map(item => {
        if (runtimeProjectUiId(item.project) !== mapping.projectId) return item
        const workspaces = item.deviceWorkspaces.filter(
          workspace =>
            !(
              workspace.deviceId === mapping.deviceId &&
              workspace.workspacePath === mapping.workspacePath
            )
        )
        return {
          ...item,
          project: {
            ...item.project,
            ...projectRef,
          },
          deviceWorkspaces: [...workspaces, nextWorkspace],
        }
      })
    : ([
        {
          project: projectRef,
          deviceWorkspaces: [nextWorkspace],
        },
        ...currentRuntimeWork.projects,
      ] as RuntimeProjectWork[])

  return {
    ...currentRuntimeWork,
    projects: projectsWithTarget,
    chats: currentRuntimeWork.chats.filter(
      workspace =>
        !(
          workspace.deviceId === mapping.deviceId &&
          workspace.workspacePath === mapping.workspacePath
        )
    ),
  }
}
