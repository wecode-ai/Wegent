import { isRuntimeTaskQueued } from '../../../packages/chat-core/src/runtime-sidebar'
import type {
  ConversationItem,
  RuntimeDeviceWorkspace,
  RuntimeTaskAddress,
  RuntimeTaskSummary,
  ModelSelectionConfig,
  RuntimeWorkListResponse,
  RuntimeProjectRef,
} from '@/types/runtime'
import { runtimeTaskThreadId } from './conversationActions'
import { runtimeTaskKey } from './runtimeTaskLifecycle'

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
}

export function indexConversations(
  work: RuntimeWorkListResponse,
  onIndex?: (key: string, task: RuntimeTaskSummary) => void
) {
  const tasks = new Map<string, IndexedConversation>()
  const issueTasks = new Map<string, RuntimeTaskSummary>()
  return { tasks, issueTasks, items: collectConversations(work, tasks, issueTasks, onIndex) }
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
  onIndex?: (key: string, task: RuntimeTaskSummary) => void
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

export function workspaceConversations(
  workspace: RuntimeDeviceWorkspace,
  project: RuntimeProjectRef | null,
  taskIndex?: Map<string, IndexedConversation>,
  issueTasks?: Map<string, RuntimeTaskSummary>,
  onIndex?: (key: string, task: RuntimeTaskSummary) => void
): ConversationItem[] {
  return workspace.tasks.map(task => {
    const address = taskAddress(workspace, task)
    const item: ConversationItem = {
      address,
      sourceWorkspacePath: workspace.workspacePath,
      title: task.title || '新会话',
      deviceName: workspace.deviceName,
      projectName: project?.name ?? null,
      ...(project
        ? {
            projectKey: project.sidebarStateKey || project.key,
            projectStateDeviceId: project.stateDeviceId || workspace.deviceId,
          }
        : {}),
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
        taskIndex.set(key, { task, item })
        onIndex?.(key, task)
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
