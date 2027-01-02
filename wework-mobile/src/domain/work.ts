import { isRuntimeTaskQueued } from '../../../packages/chat-core/src/runtime-sidebar'
import type {
  ConversationItem,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  ModelSelectionConfig,
  RuntimeWorkListResponse,
  RuntimeProjectRef,
  RuntimeProjectWork,
} from '@/types/runtime'
import { runtimeTaskThreadId } from './conversationActions'
import { runtimeTaskKey } from './runtimeTaskLifecycle'

// Process-local ordering lets a device read cover earlier observations from any list.
let inventorySequence = 0
export function nextInventorySnapshot() {
  return ++inventorySequence
}

const EMPTY_RUNNING_PROJECTION = new Map<string, boolean>()

export function withRuntimeTaskModelSelection(
  work: RuntimeWorkListResponse,
  address: RuntimeTaskAddress,
  modelSelection: ModelSelectionConfig
): RuntimeWorkListResponse {
  const updateWorkspace = (workspace: RuntimeDeviceWorkspace): RuntimeDeviceWorkspace =>
    workspace.deviceId !== address.deviceId
      ? workspace
      : {
          ...workspace,
          tasks: workspace.tasks.map(task =>
            task.taskId === address.taskId ? { ...task, modelSelection } : task
          ),
        }
  return {
    ...work,
    chats: work.chats.map(updateWorkspace),
    projects: work.projects.map(project => ({
      ...project,
      deviceWorkspaces: project.deviceWorkspaces.map(updateWorkspace),
    })),
  }
}

export function flattenConversations(
  work: RuntimeWorkListResponse,
  runningByTask: ReadonlyMap<string, boolean> = EMPTY_RUNNING_PROJECTION
): ConversationItem[] {
  return projectConversationStatus(collectConversations(work), runningByTask)
}

export interface IndexedConversation {
  task: RuntimeTaskSummary
  item: ConversationItem
  selection: { workspace: RuntimeDeviceWorkspace; project?: RuntimeProjectRef }
}

// Published inventories are immutable and can be revisited when switching devices.
const conversationIndexes = new WeakMap<
  RuntimeWorkListResponse,
  {
    deviceId?: string
    runningKeys: ReadonlySet<string>
    tasks: ReadonlyMap<string, IndexedConversation>
    issueTasks: ReadonlyMap<string, RuntimeTaskSummary>
    items: ConversationItem[]
  }
>()

export function indexConversations(work: RuntimeWorkListResponse) {
  const existing = conversationIndexes.get(work)
  if (existing) return existing
  const tasks = new Map<string, IndexedConversation>()
  const issueTasks = new Map<string, RuntimeTaskSummary>()
  const runningKeys = new Set<string>()
  let deviceId: string | null | undefined
  const items = collectConversations(work, tasks, issueTasks, (key, task, device) => {
    if (deviceId === undefined) deviceId = device
    else if (deviceId !== device) deviceId = null
    if (task.running === true) runningKeys.add(key)
  })
  const index = { tasks, issueTasks, items, runningKeys, deviceId: deviceId ?? undefined }
  conversationIndexes.set(work, index)
  return index
}

export type WorkspaceSelection =
  IndexedConversation['selection'] | { conversation: ConversationItem }

function matchesInboxOwner(address: RuntimeTaskAddress, ownerId: number, roleId: string) {
  const origin = address.runtimeHandle?.origin as Record<string, unknown> | undefined
  return (
    (origin?.userId == null || origin.userId === ownerId) &&
    (origin?.standInId == null || origin.standInId === roleId) &&
    (origin?.deviceId == null || origin.deviceId === address.deviceId)
  )
}

// The assistant's filtered chat list can omit a known project or standalone task.
export function withInboxWorkspace(
  item: ConversationItem,
  tasks: ReadonlyMap<string, IndexedConversation> | undefined,
  ownerId: number,
  roleId: string
): ConversationItem | null {
  const listed = tasks?.get(runtimeTaskKey(item.address))?.item
  const binding = inboxWorkspace(item.address, listed, ownerId, roleId)
  return binding && { ...item, ...binding }
}

export type WorkspaceBinding = Pick<
  ConversationItem,
  'sourceWorkspacePath' | 'projectKey' | 'projectStateDeviceId' | 'unlistedInboxTask'
>
export type ListedWorkspace = WorkspaceBinding & { address: RuntimeTaskAddress }

export function inboxWorkspace(
  address: RuntimeTaskAddress,
  listed: ListedWorkspace | undefined,
  ownerId: number,
  roleId: string
): WorkspaceBinding | null {
  if (!matchesInboxOwner(address, ownerId, roleId)) return null
  if (!listed)
    return {
      sourceWorkspacePath: address.workspacePath ?? '',
      unlistedInboxTask: { ownerId, roleId },
    }
  if (
    listed.address.deviceId !== address.deviceId ||
    listed.address.taskId !== address.taskId ||
    !matchesInboxOwner(listed.address, ownerId, roleId)
  )
    return null
  return {
    projectKey: listed.projectKey,
    projectStateDeviceId: listed.projectStateDeviceId,
    sourceWorkspacePath: listed.sourceWorkspacePath,
  }
}

export function fromTaskLookup(
  item: ConversationItem,
  task: RuntimeTaskSummary | undefined,
  source: NonNullable<ConversationItem['workspaceFromTask']> = 'lookup'
): ConversationItem {
  const { address } = item
  if (
    !task?.workspacePath ||
    task.taskId !== address.taskId ||
    task.workspacePath !== address.workspacePath ||
    (task.worktreeId && task.worktreeId !== address.worktreeId) ||
    (task.threadId && task.threadId !== address.threadId) ||
    item.projectKey !== undefined ||
    item.projectStateDeviceId !== undefined ||
    item.unlistedInboxTask
  )
    return item
  return { ...item, workspaceFromTask: source }
}

export function resolveWorkspaceSelection(
  selection: WorkspaceSelection | null,
  tasks: ReadonlyMap<string, IndexedConversation>
) {
  if (!selection || !('conversation' in selection)) return selection
  const item = selection.conversation
  const entry = tasks.get(runtimeTaskKey(item.address))
  if (!entry) return null
  if (item.workspaceFromTask) {
    // History stores no project identity. Require the same live execution on this device.
    const listed = entry.item.address
    const { workspacePath, worktreeId, threadId } = item.address
    if (
      !workspacePath ||
      workspacePath !== item.sourceWorkspacePath ||
      workspacePath !== listed.workspacePath ||
      (worktreeId && worktreeId !== listed.worktreeId) ||
      (threadId && threadId !== listed.threadId) ||
      item.projectKey !== undefined ||
      item.projectStateDeviceId !== undefined ||
      item.unlistedInboxTask
    )
      return null
    return entry.selection
  }
  if (item.unlistedInboxTask) {
    // The inbox knows the execution path, not necessarily the project's source root.
    const { ownerId, roleId } = item.unlistedInboxTask
    const path = item.sourceWorkspacePath
    if (
      !matchesInboxOwner(entry.item.address, ownerId, roleId) ||
      (path &&
        path !== entry.item.address.workspacePath &&
        path !== entry.item.sourceWorkspacePath) ||
      (item.projectKey !== undefined && item.projectKey !== entry.item.projectKey) ||
      (item.projectStateDeviceId !== undefined &&
        item.projectStateDeviceId !== entry.item.projectStateDeviceId)
    )
      return null
    return entry.selection
  }
  // A stale row must not bind a new draft to a different project at the same path.
  if (
    entry.item.projectKey !== item.projectKey ||
    entry.item.projectStateDeviceId !== item.projectStateDeviceId ||
    entry.item.sourceWorkspacePath !== item.sourceWorkspacePath
  )
    return null
  return entry.selection
}

export function projectWorkspaceKey(project: RuntimeProjectRef, workspace: RuntimeDeviceWorkspace) {
  return JSON.stringify([
    project.stateDeviceId || workspace.deviceId,
    project.key,
    workspace.deviceId,
    workspace.workspacePath,
  ])
}

export function indexProjectWorkspaces(projects: RuntimeProjectWork[]) {
  const byKey = new Map<string, RuntimeProjectWork>()
  const workspaces = projects.flatMap(projectWork =>
    projectWork.deviceWorkspaces.map(workspace => {
      const { project } = projectWork
      byKey.set(projectWorkspaceKey(project, workspace), projectWork)
      return { projectName: project.name, projectWork, workspace }
    })
  )
  return { workspaces, byKey }
}

export function projectConversationStatus(
  items: ConversationItem[],
  runningByTask: ReadonlyMap<string, boolean>
): ConversationItem[] {
  if (!runningByTask.size) return items
  return items.map(item => {
    const running = runningByTask.get(runtimeTaskKey(item.address))
    return running === undefined || running === item.running ? item : { ...item, running }
  })
}

function collectConversations(
  work: RuntimeWorkListResponse,
  taskIndex?: Map<string, IndexedConversation>,
  issueTasks?: Map<string, RuntimeTaskSummary>,
  onIndex?: (key: string, task: RuntimeTaskSummary, deviceId: string) => void
): ConversationItem[] {
  const items: ConversationItem[] = []
  for (const project of work.projects) {
    for (const workspace of project.deviceWorkspaces) {
      items.push(
        ...workspaceConversations(workspace, project.project, taskIndex, issueTasks, onIndex)
      )
    }
  }
  for (const workspace of work.chats) {
    items.push(...workspaceConversations(workspace, null, taskIndex, issueTasks, onIndex))
  }
  return items.sort((left, right) => right.updatedAt - left.updatedAt)
}

export function allWorkspaces(work: RuntimeWorkListResponse): RuntimeDeviceWorkspace[] {
  const projectWorkspaces = work.projects.flatMap(project => project.deviceWorkspaces)
  return [...projectWorkspaces, ...work.chats]
}

export function mergeRuntimeWorkForDevices(
  workByDevice: Readonly<Record<string, RuntimeWorkListResponse>>,
  deviceIds: readonly string[]
): RuntimeWorkListResponse {
  const projectsByKey = new Map<string, RuntimeWorkListResponse['projects'][number]>()
  const chatsByKey = new Map<string, RuntimeDeviceWorkspace>()

  for (const deviceId of deviceIds) {
    const work = workByDevice[deviceId]
    if (!work) continue
    for (const projectWork of work.projects) {
      const owner = projectWork.project.stateDeviceId || deviceId
      const projectKey = JSON.stringify([owner, projectWork.project.key])
      const existing = projectsByKey.get(projectKey)
      if (!existing) {
        projectsByKey.set(projectKey, {
          ...projectWork,
          project: { ...projectWork.project, stateDeviceId: owner },
          deviceWorkspaces: mergeWorkspaces([], projectWork.deviceWorkspaces),
        })
        continue
      }
      existing.deviceWorkspaces = mergeWorkspaces(
        existing.deviceWorkspaces,
        projectWork.deviceWorkspaces
      )
    }
    for (const workspace of work.chats) {
      const key = workspaceKey(workspace)
      const existing = chatsByKey.get(key)
      if (!existing || (!existing.available && workspace.available)) chatsByKey.set(key, workspace)
    }
  }

  const projects = [...projectsByKey.values()].map(project => ({
    ...project,
    totalTasks: project.deviceWorkspaces.reduce(
      (total, workspace) => total + workspace.tasks.length,
      0
    ),
  }))
  const chats = [...chatsByKey.values()]
  return {
    projects,
    chats,
    totalTasks:
      projects.reduce((total, project) => total + (project.totalTasks ?? 0), 0) +
      chats.reduce((total, workspace) => total + workspace.tasks.length, 0),
  }
}

export function runtimeWorkForDevices(
  workByDevice: Readonly<Record<string, RuntimeWorkListResponse>>,
  deviceIds: readonly string[]
): Record<string, RuntimeWorkListResponse> {
  const selectedWork: Record<string, RuntimeWorkListResponse> = {}
  for (const deviceId of deviceIds) {
    const work = workByDevice[deviceId]
    if (work) selectedWork[deviceId] = work
  }
  return selectedWork
}

function mergeWorkspaces(
  current: readonly RuntimeDeviceWorkspace[],
  incoming: readonly RuntimeDeviceWorkspace[]
): RuntimeDeviceWorkspace[] {
  const merged = new Map(current.map(workspace => [workspaceKey(workspace), workspace]))
  for (const workspace of incoming) {
    const key = workspaceKey(workspace)
    const existing = merged.get(key)
    if (!existing || (!existing.available && workspace.available)) merged.set(key, workspace)
  }
  return [...merged.values()]
}

function workspaceKey(workspace: RuntimeDeviceWorkspace): string {
  return `${workspace.deviceId}\0${workspace.workspacePath}`
}

export function runtimeWorkContainsTask(
  work: RuntimeWorkListResponse,
  address: Pick<RuntimeTaskAddress, 'deviceId' | 'taskId'>
): boolean {
  return allWorkspaces(work).some(
    workspace =>
      workspace.deviceId === address.deviceId &&
      workspace.tasks.some(task => task.taskId === address.taskId)
  )
}

export function taskAddress(
  workspace: Pick<
    RuntimeDeviceWorkspace,
    'deviceId' | 'workspacePath' | 'workspaceKind' | 'worktreeId'
  >,
  task: RuntimeTaskSummary
): RuntimeTaskAddress {
  return {
    deviceId: workspace.deviceId,
    taskId: task.taskId,
    runtime: task.runtime,
    ...(task.threadId ? { threadId: task.threadId } : {}),
    ...(task.runtimeHandle || task.modelSelection
      ? {
          runtimeHandle: {
            ...task.runtimeHandle,
            ...(task.modelSelection ? { modelSelection: task.modelSelection } : {}),
          },
        }
      : {}),
    workspacePath: task.workspacePath || workspace.workspacePath,
    workspaceKind: task.workspaceKind ?? workspace.workspaceKind,
    worktreeId: task.worktreeId ?? workspace.worktreeId,
  }
}

export function conversationWorkspace(
  workspace: RuntimeDeviceWorkspace,
  project: RuntimeProjectRef | null
) {
  return {
    sourceWorkspacePath: workspace.workspacePath,
    ...(project
      ? {
          projectKey: project.sidebarStateKey || project.key,
          projectStateDeviceId: project.stateDeviceId || workspace.deviceId,
        }
      : {}),
  }
}

export function workspaceConversations(
  workspace: RuntimeDeviceWorkspace,
  project: RuntimeProjectRef | null,
  taskIndex?: Map<string, IndexedConversation>,
  issueTasks?: Map<string, RuntimeTaskSummary>,
  onIndex?: (key: string, task: RuntimeTaskSummary, deviceId: string) => void
): ConversationItem[] {
  const selection = { workspace, project: project ?? undefined }
  const binding = conversationWorkspace(workspace, project)
  return workspace.tasks.map(task => {
    const address = taskAddress(workspace, task)
    const item: ConversationItem = {
      address,
      ...binding,
      title: task.title || '新会话',
      deviceName: workspace.deviceName,
      projectName: project?.name ?? null,
      updatedAt: timestamp(task.updatedAt ?? task.createdAt),
      running: Boolean(task.running),
      queued: isRuntimeTaskQueued(task),
      pinThreadId: runtimeTaskThreadId(task),
      pinned: task.pinned,
      pinnedOrder: task.pinnedOrder,
    }
    if (taskIndex) {
      const key = runtimeTaskKey(address)
      if (!taskIndex.has(key)) {
        taskIndex.set(key, { task, item, selection })
        onIndex?.(key, task, workspace.deviceId)
        const origin = task.runtimeHandle?.origin
        if (origin && typeof origin === 'object' && 'loopItemId' in origin)
          issueTasks?.set(key, task)
      }
    }
    return item
  })
}

function timestamp(value: string | number | null | undefined): number {
  if (typeof value === 'number') return value
  if (!value) return 0
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}
