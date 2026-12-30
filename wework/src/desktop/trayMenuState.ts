import {
  getRuntimeChatSidebarTaskItems,
  getRuntimeSidebarTaskItems,
  hasSameRuntimeSidebarTaskPlacement,
  sortRuntimeTaskItems,
} from '@/components/layout/runtimeTaskSidebarHelpers'
import type {
  RuntimeTaskSummary,
  RuntimeDeviceWorkspace,
  RuntimeWorkListResponse,
} from '@/types/api'
import { getRuntimeTaskLifecycleKey } from '@/features/workbench/runtimeTaskLifecycle/RuntimeTaskMachine'
import { type RuntimeTaskReminderState } from '@/features/workbench/runtimeTaskReminders'
import { createTrayTaskMenuId } from './trayTaskMenuId'

export interface TrayMenuTaskItem {
  id: string
  title: string
  projectName: string
}

export interface TrayMenuTaskGroups {
  running: TrayMenuTaskItem[]
  runningMore: TrayMenuTaskItem[]
  unread: TrayMenuTaskItem[]
  unreadMore: TrayMenuTaskItem[]
  hasRunningTasks: boolean
  showRunningStatus: boolean
  runningCount: number
  runningRevision: number
  unreadCount: number
  pinned: TrayMenuTaskItem[]
  pinnedMore: TrayMenuTaskItem[]
  recent: TrayMenuTaskItem[]
  recentMore: TrayMenuTaskItem[]
}

export const TRAY_MENU_TASK_LIMIT = 3

const PINNED_TASK_FIELDS = ['pinned', 'isPinned', 'is_pinned', 'marked'] as const

export const EMPTY_TRAY_MENU_TASK_GROUPS: TrayMenuTaskGroups = {
  running: [],
  runningMore: [],
  unread: [],
  unreadMore: [],
  hasRunningTasks: false,
  showRunningStatus: false,
  runningCount: 0,
  runningRevision: 0,
  unreadCount: 0,
  pinned: [],
  pinnedMore: [],
  recent: [],
  recentMore: [],
}

export interface TrayMenuTaskGroupOptions {
  reminders?: Pick<RuntimeTaskReminderState, 'unreadTaskKeys' | 'unreadCount' | 'hasRunningTasks'>
  lifecycle: { runningTaskKeys: ReadonlySet<string>; runningRevision: number }
  showUnread?: boolean
  showRunning?: boolean
}

interface TrayRuntimeTaskItem {
  workspace: RuntimeDeviceWorkspace
  task: RuntimeTaskSummary
  projectName: string
}

function isPinnedRuntimeTask(task: RuntimeTaskSummary): boolean {
  const taskRecord = task as unknown as Record<string, unknown>
  return PINNED_TASK_FIELDS.some(field => taskRecord[field] === true)
}

function collectRuntimeTaskItems(
  runtimeWork: RuntimeWorkListResponse | null | undefined
): TrayRuntimeTaskItem[] {
  if (!runtimeWork) {
    return []
  }

  const projectItems = runtimeWork.projects.flatMap(projectWork =>
    getRuntimeSidebarTaskItems(projectWork.deviceWorkspaces).map(item => ({
      ...item,
      projectName: getProjectDisplayName(
        projectWork.project.name,
        item.workspace,
        projectWork.project.key
      ),
    }))
  )
  const chatItems = getRuntimeChatSidebarTaskItems(runtimeWork.chats).map(item => ({
    ...item,
    projectName: getProjectDisplayName(null, item.workspace, item.workspace.workspacePath),
  }))
  return sortRuntimeTaskItems([...projectItems, ...chatItems]) as TrayRuntimeTaskItem[]
}

function getProjectDisplayName(
  projectName: string | null | undefined,
  workspace: RuntimeDeviceWorkspace,
  fallback: string
): string {
  return (
    projectName?.trim() ||
    workspace.label?.trim() ||
    workspace.workspacePath.trim() ||
    fallback.trim()
  )
}

function getTrayTaskTitle(task: RuntimeTaskSummary): string {
  return task.title.trim() || String(task.taskId)
}

export function hasSameTrayTaskEntry(before: RuntimeTaskSummary, after: RuntimeTaskSummary) {
  return (
    hasSameRuntimeSidebarTaskPlacement(before, after) &&
    getTrayTaskTitle(before) === getTrayTaskTitle(after) &&
    isPinnedRuntimeTask(before) === isPinnedRuntimeTask(after)
  )
}

function splitTrayMenuTasks(items: TrayMenuTaskItem[]) {
  return {
    count: items.length,
    visible: items.slice(0, TRAY_MENU_TASK_LIMIT),
    more: items.slice(TRAY_MENU_TASK_LIMIT),
  }
}

const emptyGroup = splitTrayMenuTasks([])

function indexTrayMenuTasks(runtimeWork?: RuntimeWorkListResponse | null) {
  const byKey = new Map<string, { item: TrayMenuTaskItem; index: number }>()
  const pinned: TrayMenuTaskItem[] = []
  const recent: TrayMenuTaskItem[] = []
  for (const { workspace, task, projectName } of collectRuntimeTaskItems(runtimeWork)) {
    const address = { deviceId: workspace.deviceId, taskId: task.taskId }
    const key = getRuntimeTaskLifecycleKey(address)
    if (byKey.has(key)) continue
    const item = { id: createTrayTaskMenuId(address), title: getTrayTaskTitle(task), projectName }
    byKey.set(key, { item, index: recent.length })
    recent.push(item)
    if (isPinnedRuntimeTask(task)) pinned.push(item)
  }
  // A change in one group leaves the other group's immutable key set intact.
  const groups = new WeakMap<ReadonlySet<string>, ReturnType<typeof splitTrayMenuTasks>>()
  function select(keys?: ReadonlySet<string>) {
    if (!keys?.size) return emptyGroup
    const cached = groups.get(keys)
    if (cached) return cached
    const selected = [...keys]
      .flatMap(key => byKey.get(key) ?? [])
      .sort((left, right) => left.index - right.index)
    const group = splitTrayMenuTasks(selected.map(entry => entry.item))
    groups.set(keys, group)
    return group
  }
  return { select, pinned: splitTrayMenuTasks(pinned), recent: splitTrayMenuTasks(recent) }
}

const emptyTrayIndex = indexTrayMenuTasks()
const trayIndexes = new WeakMap<RuntimeWorkListResponse, ReturnType<typeof indexTrayMenuTasks>>()

export function reuseTrayTaskIndex(
  previous: RuntimeWorkListResponse,
  next: RuntimeWorkListResponse
) {
  const index = trayIndexes.get(previous)
  if (index && previous !== next) trayIndexes.set(next, index)
}

export function getTrayTaskIndex(runtimeWork: RuntimeWorkListResponse | null | undefined) {
  if (!runtimeWork) return emptyTrayIndex
  let index = trayIndexes.get(runtimeWork)
  if (!index) {
    index = indexTrayMenuTasks(runtimeWork)
    trayIndexes.set(runtimeWork, index)
  }
  return index
}

export function buildTrayMenuTaskGroups(
  index: ReturnType<typeof getTrayTaskIndex>,
  options: TrayMenuTaskGroupOptions
): TrayMenuTaskGroups {
  const { reminders, showUnread = true, showRunning = true } = options
  const { select, pinned, recent } = index
  const runningTasks = select(showRunning ? options.lifecycle.runningTaskKeys : undefined)
  const unreadTasks = select(showUnread ? reminders?.unreadTaskKeys : undefined)

  return {
    running: runningTasks.visible,
    runningMore: runningTasks.more,
    unread: unreadTasks.visible,
    unreadMore: unreadTasks.more,
    hasRunningTasks: runningTasks.count > 0,
    showRunningStatus: showRunning,
    runningCount: runningTasks.count,
    runningRevision: options.lifecycle.runningRevision,
    unreadCount: showUnread ? (reminders?.unreadCount ?? unreadTasks.count) : 0,
    pinned: pinned.visible,
    pinnedMore: pinned.more,
    recent: recent.visible,
    recentMore: recent.more,
  }
}
