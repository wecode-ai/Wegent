import { pinChanges, replacePinRow } from '@/features/workbench/pinSnapshot'
import { type ActionMenuItem } from '@/components/common/ActionMenu'

import { DshIcon } from '@/features/dsh-runtime/DshIcon'

import { getRuntimeTaskReminderItemKey } from '@/features/workbench/runtimeTaskReminders'

import { useTranslation } from '@/hooks/useTranslation'
import {
  canUseForProjectCreation,
  isCloudDevice,
  isClaudeCodeDevice,
  isRemoteDevice,
} from '@/lib/device-capabilities'

import { getProjectDeviceId } from '@/lib/workbench-device'
import { getSidebarDeviceIndex, isRuntimeWorkspaceOffline } from './sidebarDeviceGroups'
import { standaloneRuntimeProjectKey } from '@/lib/runtime-project'

import type {
  DeviceInfo,
  RuntimeTaskSummary,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskAddress,
  RuntimeWorkListResponse,
} from '@/types/api'

import { getWorkbenchPaneKey } from './workbenchPaneIdentity'

import { type ProjectHoverSource } from './ProjectSidebarHoverCardContent'

import type { RuntimePriorityTaskItem } from './desktopSidebarTypes'
import {
  getRuntimeSidebarTaskItems,
  type RuntimeSidebarTaskItem,
  getRuntimeTaskAddress,
  shortenSidebarHomePath,
} from './runtimeTaskSidebarHelpers'

import type { WorkbenchSplitGroupMembership } from './workbenchSplitGroups'
import type {
  RuntimeTaskPriorityReason,
  SidebarDeviceStatus,
  SidebarDeviceState,
} from './desktopSidebarTypes'
export const EMPTY_RUNTIME_TASK_KEYS: ReadonlySet<string> = new Set()

export const EMPTY_SPLIT_GROUP_MEMBERSHIPS: Readonly<
  Record<string, WorkbenchSplitGroupMembership>
> = {}

export const PROJECT_APPEARANCE_COLORS = [
  'blue',
  'green',
  'orange',
  'pink',
  'purple',
  'red',
  'yellow',
  'black',
] as const

export const PROJECT_APPEARANCE_COLOR_VALUES: Record<string, string> = {
  black: 'light-dark(#4b5563, #9ca3af)',
  blue: 'light-dark(#2563eb, #60a5fa)',
  green: 'light-dark(#15803d, #4ade80)',
  orange: 'light-dark(#c25408, #fb923c)',
  pink: 'light-dark(#db2777, #f472b6)',
  purple: 'light-dark(#9333ea, #c084fc)',
  red: 'light-dark(#dc2626, #f87171)',
  yellow: 'light-dark(#a86800, #facc15)',
}

export function getStandaloneDeviceLabel(device: DeviceInfo): string {
  return device.name?.trim() || ''
}

export function normalizeSidebarWorkspacePath(path: string): string {
  const trimmedPath = path.trim()
  if (trimmedPath === '/') return trimmedPath
  return trimmedPath.replace(/\/+$/, '')
}

export function getSidebarPathBasename(path: string): string {
  const normalizedPath = normalizeSidebarWorkspacePath(path)
  const parts = normalizedPath.split('/').filter(Boolean)
  return parts.at(-1) ?? normalizedPath
}

export function runtimeWorkHasWorkspace(
  runtimeWork: RuntimeWorkListResponse | null | undefined,
  workspacePath: string
): boolean {
  const normalizedPath = normalizeSidebarWorkspacePath(workspacePath)
  const hasMatchingWorkspace = (workspace: RuntimeDeviceWorkspace) =>
    normalizeSidebarWorkspacePath(workspace.workspacePath) === normalizedPath

  return (
    (runtimeWork?.projects ?? []).some(projectWork =>
      projectWork.deviceWorkspaces.some(hasMatchingWorkspace)
    ) || (runtimeWork?.chats ?? []).some(hasMatchingWorkspace)
  )
}

export function standaloneRuntimeProjectWork(
  devices: DeviceInfo[],
  deviceId: string | null | undefined,
  workspacePath: string | null | undefined,
  runtimeWork: RuntimeWorkListResponse | null | undefined
): RuntimeProjectWork | null {
  const normalizedDeviceId = deviceId?.trim()
  const normalizedWorkspacePath = workspacePath ? normalizeSidebarWorkspacePath(workspacePath) : ''
  if (!normalizedDeviceId || !normalizedWorkspacePath) return null
  if (runtimeWorkHasWorkspace(runtimeWork, normalizedWorkspacePath)) {
    return null
  }

  const deviceState = getSidebarDeviceState(normalizedDeviceId, devices)
  const device = deviceState?.device
  const resolvedDeviceId = deviceState?.deviceId ?? normalizedDeviceId
  const deviceStatus = deviceState?.status ?? 'unavailable'
  return {
    project: {
      key: standaloneRuntimeProjectKey(normalizedWorkspacePath),
      stateDeviceId: resolvedDeviceId,
      name: getSidebarPathBasename(normalizedWorkspacePath),
      description: normalizedWorkspacePath,
      color: null,
    },
    deviceWorkspaces: [
      {
        id: null,
        projectId: null,
        deviceId: resolvedDeviceId,
        deviceName: device ? getStandaloneDeviceLabel(device) || null : null,
        deviceStatus,
        available: deviceStatus === 'online' || deviceStatus === 'busy',
        workspacePath: normalizedWorkspacePath,
        workspaceKind: 'workspace',
        worktreeId: null,
        mapped: true,
        tasks: [],
      },
    ],
  }
}

export const SIDEBAR_DEVICE_COLORS = [
  '#5B7CFA',
  '#3FA67A',
  '#C9892B',
  '#8F6DD8',
  '#C65D5D',
  '#339DA0',
  '#B35EA4',
  '#6F9B4B',
] as const

export function getSidebarDeviceColorKey(
  deviceName: string | null | undefined,
  deviceId: string | null | undefined
): string {
  return deviceName?.trim() || deviceId?.trim() || 'device'
}

export function getSidebarDeviceColor(colorKey: string): string {
  let hash = 0

  for (let index = 0; index < colorKey.length; index += 1) {
    hash = (hash * 31 + colorKey.charCodeAt(index)) >>> 0
  }

  return SIDEBAR_DEVICE_COLORS[hash % SIDEBAR_DEVICE_COLORS.length]
}

export function pruneProjectIdSet(values: Set<number>, projects: ProjectWithTasks[]): Set<number> {
  if (projects.length === 0) return values
  const projectIds = new Set(projects.map(project => project.id))
  return new Set([...values].filter(projectId => projectIds.has(projectId)))
}

export { getProjectDeviceId }

export function getSidebarDeviceState(
  deviceId: string | null | undefined,
  devices: DeviceInfo[]
): SidebarDeviceState | null {
  if (!deviceId) return null

  const location = getSidebarDeviceIndex(devices)(deviceId)
  const device = location && devices[location.position]
  return {
    deviceId: device?.device_id ?? deviceId,
    device: device ?? undefined,
    status: device?.status ?? 'unavailable',
  }
}

export function isSidebarDeviceOnline(deviceState: SidebarDeviceState | null): boolean {
  return !deviceState || deviceState.status === 'online'
}

export function getSidebarDeviceName(deviceState: SidebarDeviceState): string {
  return deviceState.device?.name.trim() || ''
}

export function hasCloudRuntimeRoute(device?: DeviceInfo): boolean {
  return Boolean(
    device?.runtime_routes?.some(
      route => route.kind === 'cloud-relay' || route.kind === 'remote-relay'
    )
  )
}

export function getDeviceRouteLabel(deviceState: SidebarDeviceState): string {
  const deviceName = deviceState.device?.name?.trim()
  if (deviceName) return deviceName
  return ''
}

export function getDeviceRouteTitle(deviceState: SidebarDeviceState): string {
  const routes = deviceState.device?.runtime_routes
  if (!routes?.length) return getDeviceRouteLabel(deviceState)
  return routes.map(route => `${route.kind}: ${route.device_id}`).join('\n')
}

export function getRuntimeProjectDeviceState(
  runtimeProjectWork: RuntimeProjectWork | undefined,
  devices: DeviceInfo[]
): SidebarDeviceState | null {
  const workspace = runtimeProjectWork?.deviceWorkspaces[0]
  if (!workspace) return null
  const resolvedDevice = getSidebarDeviceState(workspace.deviceId, devices)
  if (resolvedDevice?.device) return resolvedDevice
  return {
    deviceId: workspace.deviceId,
    status: (workspace.deviceStatus ??
      resolvedDevice?.status ??
      'unavailable') as SidebarDeviceStatus,
  }
}

// Visibility depends on device status, which pin-only updates preserve.
// Filter the base once and translate only changed workspace positions.
const onlineIndexes = new WeakMap<
  DeviceInfo[],
  WeakMap<
    RuntimeDeviceWorkspace[],
    {
      positions: number[]
      visible: RuntimeDeviceWorkspace[]
    }
  >
>()

export function onlineSidebarWorkspaces(
  workspaces: RuntimeDeviceWorkspace[],
  devices: DeviceInfo[]
) {
  const change = pinChanges(workspaces)
  const base = change?.base ?? workspaces
  let index = onlineIndexes.get(devices)
  if (!index) {
    index = new WeakMap()
    onlineIndexes.set(devices, index)
  }
  let result = index.get(base)
  if (!result) {
    const positions: number[] = []
    const visible: RuntimeDeviceWorkspace[] = []
    base.forEach((workspace, i) => {
      if (isRuntimeWorkspaceOffline(workspace, devices)) return
      positions[i] = visible.length
      visible.push(workspace)
    })
    result = { positions, visible }
    index.set(base, result)
  }
  if (result.visible.length === base.length) return workspaces
  let visible = result.visible
  if (change)
    for (const [i, workspace] of change.edits.entries()) {
      const position = result.positions[i]
      if (position !== undefined) visible = replacePinRow(visible, position, workspace)
    }
  return visible
}

export function filterOfflineRuntimeProjectWorkspaces(
  projects: RuntimeProjectWork[],
  devices: DeviceInfo[]
): RuntimeProjectWork[] {
  return projects.flatMap(projectWork => {
    const deviceWorkspaces = onlineSidebarWorkspaces(projectWork.deviceWorkspaces, devices)
    if (!deviceWorkspaces.length) return []
    return deviceWorkspaces.length === projectWork.deviceWorkspaces.length
      ? [projectWork]
      : [{ ...projectWork, deviceWorkspaces }]
  })
}

export function isRuntimeRemoteProject(
  runtimeProjectWork: RuntimeProjectWork | undefined
): boolean {
  const workspaces = runtimeProjectWork?.deviceWorkspaces ?? []
  return (
    workspaces.length > 0 && workspaces.every(workspace => workspace.workspaceSource === 'remote')
  )
}

export function getSidebarRepositoryLabel(repoUrl?: string | null): string | null {
  const value = repoUrl?.trim()
  if (!value) return null
  const normalized = value.replace(/\.git$/u, '').replace(/\/+$/u, '')
  const sshMatch = normalized.match(/^[^@]+@[^:]+:(.+)$/u)
  const path = sshMatch?.[1] ?? normalized.replace(/^[a-z]+:\/\/[^/]+\//iu, '')
  const parts = path.split('/').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('/') : parts[0] || value
}

export function getRuntimeTaskRepositoryLabel(
  workspace: Pick<RuntimeDeviceWorkspace, 'repoUrl'>,
  task: RuntimeTaskSummary
): string | null {
  const taskRepoUrl = getRuntimeTaskGitInfoValue(task, [
    'originUrl',
    'origin_url',
    'repoUrl',
    'repo_url',
  ])
  return getSidebarRepositoryLabel(
    workspace.repoUrl || (typeof taskRepoUrl === 'string' ? taskRepoUrl : null)
  )
}

export function getRuntimeTaskGitInfoValue(task: RuntimeTaskSummary, keys: string[]): unknown {
  if (!task.gitInfo || typeof task.gitInfo !== 'object') return undefined
  return keys.map(key => task.gitInfo?.[key]).find(value => value !== undefined && value !== null)
}

export function getRuntimeTaskBranch(task: RuntimeTaskSummary): string | null {
  const branch = getRuntimeTaskGitInfoValue(task, ['branch', 'branchName', 'branch_name'])
  return typeof branch === 'string' && branch.trim() ? branch.trim() : null
}

export function hasRuntimeTaskBranchWarning(task: RuntimeTaskSummary): boolean {
  const taskBranch = getRuntimeTaskBranch(task)
  const currentBranch = getRuntimeTaskGitInfoValue(task, ['currentBranch', 'current_branch'])
  if (taskBranch && typeof currentBranch === 'string' && currentBranch.trim()) {
    return taskBranch !== currentBranch.trim()
  }
  return (
    getRuntimeTaskGitInfoValue(task, [
      'branchMismatch',
      'branch_mismatch',
      'isBranchOutdated',
      'is_branch_outdated',
    ]) === true
  )
}

export function isRuntimeTaskWaiting(task: RuntimeTaskSummary): boolean {
  // The lifecycle store owns explicit interaction metadata and may already have
  // accepted a reply newer than this task-list snapshot.
  if (task.interactionStatus !== undefined) return false
  const status = task.status?.trim().toLowerCase() ?? ''
  return ['waiting', 'approval', 'input', 'attention', 'blocked'].some(value =>
    status.includes(value)
  )
}

// Project order determines the first visible location for tasks listed more than once.
// Both lists are immutable snapshots. Live unread and lifecycle state stay outside the cache.
const priorityInventories = new WeakMap<
  RuntimeProjectWork[],
  WeakMap<RuntimeSidebarTaskItem[], ReturnType<typeof buildPriorityInventory>>
>()

function buildPriorityInventory(projects: RuntimeProjectWork[], chats: RuntimeSidebarTaskItem[]) {
  const keys = new Set<string>()
  const items: (Omit<RuntimePriorityTaskItem, 'reason'> & { key: string })[] = []
  let hasNativeWaiting = false
  function add(
    { workspace, task }: RuntimeSidebarTaskItem,
    project?: RuntimeProjectWork['project']
  ) {
    const key = getRuntimeTaskReminderItemKey(workspace, task)
    if (keys.has(key)) return
    keys.add(key)
    if (isRuntimeTaskWaiting(task)) hasNativeWaiting = true
    items.push({
      key,
      workspace,
      task,
      projectName: project ? project.name : null,
      projectStateDeviceId: project?.stateDeviceId ?? workspace.deviceId,
      isStandaloneChat: !project,
    })
  }
  for (const { project, deviceWorkspaces } of projects) {
    for (const item of getRuntimeSidebarTaskItems(deviceWorkspaces)) add(item, project)
  }
  for (const item of chats) add(item)
  return { items, attention: { keys, hasNativeWaiting } }
}

export function getPriorityInventory(
  projects: RuntimeProjectWork[],
  chats: RuntimeSidebarTaskItem[]
) {
  let byChat = priorityInventories.get(projects)
  if (!byChat) {
    byChat = new WeakMap()
    priorityInventories.set(projects, byChat)
  }
  const cached = byChat.get(chats)
  if (cached) return cached
  const inventory = buildPriorityInventory(projects, chats)
  byChat.set(chats, inventory)
  return inventory
}

export function getRuntimeTaskPriorityReason(
  lifecycleKey: string,
  task: RuntimeTaskSummary,
  unreadTaskKeys: ReadonlySet<string>,
  runningTaskKeys: ReadonlySet<string>,
  waitingTaskKeys: ReadonlySet<string>
): RuntimeTaskPriorityReason | null {
  if (unreadTaskKeys.has(lifecycleKey)) return 'unread'
  if (waitingTaskKeys.has(lifecycleKey) || isRuntimeTaskWaiting(task)) return 'waiting'
  if (runningTaskKeys.has(lifecycleKey)) return 'active'
  return null
}

export function getRuntimeTaskPriorityRank(reason: RuntimeTaskPriorityReason): number {
  switch (reason) {
    case 'unread':
      return 0
    case 'waiting':
      return 1
    case 'active':
      return 2
  }
}

export function getRuntimeTaskSplitGroup(
  memberships: Readonly<Record<string, WorkbenchSplitGroupMembership>>,
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): WorkbenchSplitGroupMembership | undefined {
  return memberships[
    getWorkbenchPaneKey({
      currentRuntimeTask: getRuntimeTaskAddress(workspace, task),
      currentProject: null,
    })
  ]
}

export function getRuntimeTaskSortableId(
  workspace: RuntimeDeviceWorkspace,
  task: RuntimeTaskSummary
): string {
  return `${workspace.deviceId}:${task.taskId}`
}

export function getProjectHoverSources(
  runtimeProjectWork: RuntimeProjectWork | undefined,
  devices: DeviceInfo[],
  localDeviceLabel: string,
  finderWorkspacePath: string | null,
  openFinder: (path: string) => void,
  openFinderLabel: (path: string) => string
): ProjectHoverSource[] {
  const workspaces = runtimeProjectWork?.deviceWorkspaces ?? []
  const sources: ProjectHoverSource[] = []
  const seen = new Set<string>()
  const add = (source: ProjectHoverSource) => {
    const key = `${source.kind}\0${source.value}\0${source.detail ?? ''}`
    if (!source.value || seen.has(key)) return
    seen.add(key)
    sources.push(source)
  }

  for (const workspace of workspaces) {
    const device = getSidebarDeviceState(workspace.deviceId, devices)?.device
    const deviceName =
      device?.device_type === 'local'
        ? localDeviceLabel
        : device?.name?.trim() || workspace.deviceName?.trim()
    const deviceId =
      workspace.remoteHostId?.trim() || device?.device_id?.trim() || workspace.deviceId.trim()
    if (deviceName && deviceName !== workspace.deviceId) {
      add({
        id: `host:${workspace.deviceId}`,
        kind: 'host',
        value: deviceName,
        detail: deviceId && deviceId !== deviceName ? deviceId : undefined,
      })
    }
  }

  const roots = runtimeProjectWork?.project.roots?.length
    ? runtimeProjectWork.project.roots.map(root => root.path)
    : workspaces.length > 0
      ? workspaces.map(workspace => workspace.workspacePath)
      : finderWorkspacePath
        ? [finderWorkspacePath]
        : []
  for (const path of roots) {
    const normalizedPath = path.trim()
    if (!normalizedPath) continue
    const canOpen = finderWorkspacePath === normalizedPath
    add({
      id: `path:${normalizedPath}`,
      kind: 'path',
      value: shortenSidebarHomePath(normalizedPath),
      actionLabel: canOpen ? openFinderLabel(normalizedPath) : undefined,
      onOpen: canOpen ? () => openFinder(normalizedPath) : undefined,
    })
  }
  return sources
}

export function isLocalProjectFinderDevice(device: DeviceInfo | undefined): device is DeviceInfo {
  if (!device) return false

  return (
    !isCloudDevice(device) &&
    !isRemoteDevice(device) &&
    isClaudeCodeDevice(device) &&
    canUseForProjectCreation(device)
  )
}

export function getProjectFinderWorkspacePath(
  project: ProjectWithTasks,
  runtimeProjectWork: RuntimeProjectWork | undefined,
  devices: DeviceInfo[]
): string | null {
  const runtimeWorkspace = runtimeProjectWork?.deviceWorkspaces.find(workspace => {
    const workspacePath = workspace.workspacePath.trim()
    const device = devices.find(item => item.device_id === workspace.deviceId)
    return Boolean(workspacePath) && isLocalProjectFinderDevice(device)
  })
  if (runtimeWorkspace) return runtimeWorkspace.workspacePath.trim()

  const projectWorkspacePath = project.config?.workspace?.localPath?.trim()
  const projectDevice = devices.find(item => item.device_id === getProjectDeviceId(project))
  if (projectWorkspacePath && isLocalProjectFinderDevice(projectDevice)) {
    return projectWorkspacePath
  }

  return null
}

export function shouldShowProjectDeviceStatus(
  deviceState: SidebarDeviceState | null,
  devices: DeviceInfo[],
  remoteProject: boolean
): deviceState is SidebarDeviceState {
  if (!deviceState) return false
  if (remoteProject) return true
  if (hasCloudRuntimeRoute(deviceState.device) && deviceState.device?.device_type !== 'local') {
    return true
  }
  if (devices.length <= 1) return false
  return Boolean(
    deviceState.device && (isCloudDevice(deviceState.device) || isRemoteDevice(deviceState.device))
  )
}

export function getRuntimeWorkspaceDeviceColor(
  workspace: Pick<RuntimeDeviceWorkspace, 'deviceId' | 'deviceName'>
): string {
  return getSidebarDeviceColor(getSidebarDeviceColorKey(workspace.deviceName, workspace.deviceId))
}

export function getSidebarDeviceStatusLabel(
  t: ReturnType<typeof useTranslation>['t'],
  status: SidebarDeviceStatus
) {
  if (status === 'online') {
    return t('workbench.project_device_status_online', '在线')
  }
  if (status === 'busy') {
    return t('workbench.project_device_status_busy', '忙碌')
  }
  if (status === 'offline') {
    return t('workbench.project_device_status_offline', '离线')
  }
  return t('workbench.project_device_status_unavailable', '不可用')
}

export function getRuntimeNotificationKey(address: RuntimeTaskAddress): string {
  return `${address.deviceId}\0${address.taskId}\0${address.workspacePath ?? ''}`
}

export function formatSidebarTemplate(template: string, values: Record<string, string>) {
  return Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{{${key}}}`, value),
    template
  )
}

export function getDeviceUnavailableActionTitle(
  t: ReturnType<typeof useTranslation>['t'],
  deviceState: SidebarDeviceState
) {
  const status = getSidebarDeviceStatusLabel(t, deviceState.status)
  return formatSidebarTemplate(
    t('workbench.project_chat_device_unavailable', '设备{{status}}，无法问AI：{{device}}'),
    { status, device: getSidebarDeviceName(deviceState) }
  )
}

export function dshMenuItemIcon(name?: string): ActionMenuItem['icon'] {
  if (!name) return undefined
  const Icon = ({ className }: { className?: string }) => (
    <DshIcon name={name} className={className} />
  )
  return Icon
}
