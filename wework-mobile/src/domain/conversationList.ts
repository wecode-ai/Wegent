import { RUNTIME_PROJECT_TASK_PREVIEW_LIMIT } from '../../../packages/chat-core/src/runtime-sidebar'
import type { ConversationItem, RuntimeDeviceWorkspace, RuntimeProjectWork } from '@/types/runtime'

export interface ConversationProjectGroup {
  key: string
  name: string
  hasTasks: boolean
  detail: string | null
  projectWork?: RuntimeProjectWork
  workspace: RuntimeDeviceWorkspace | undefined
  conversations: ConversationItem[]
  activeIndices: number[]
}

export interface ProjectConversationPosition {
  projectKey: string
  index: number
  activeBefore: number
}

export interface ConversationListPresentation {
  pinned: ConversationItem[]
  pinnedProjects: ConversationProjectGroup[]
  projects: ConversationProjectGroup[]
  standalone: ConversationItem[]
  searching: boolean
  previewPositions: ReadonlyMap<string, ReadonlyMap<string, ProjectConversationPosition>>
}

interface ProjectWorkspace {
  projectName: string
  projectWork?: RuntimeProjectWork
  workspace: RuntimeDeviceWorkspace
}

export function buildConversationList(
  conversations: readonly ConversationItem[],
  workspaces: readonly ProjectWorkspace[],
  searching = false
): ConversationListPresentation {
  const projects = new Map<string, ConversationProjectGroup>()
  const previewPositions = new Map<string, Map<string, ProjectConversationPosition>>()
  const locations = new Map<string, ConversationProjectGroup>()
  for (const { projectName, projectWork, workspace } of workspaces) {
    const location = workspaceKey(workspace.deviceId, workspace.workspacePath)
    const key = projectWork
      ? JSON.stringify([
          projectWork.project.stateDeviceId || workspace.deviceId,
          projectWork.project.sidebarStateKey || projectWork.project.key,
        ])
      : location
    const existing = projects.get(key)
    if (existing) {
      locations.set(location, existing)
      continue
    }
    const group: ConversationProjectGroup = {
      key,
      name: projectName,
      hasTasks: Boolean(projectWork?.deviceWorkspaces.some(root => root.tasks.length > 0)),
      detail: workspaceDetail(projectName, workspace.workspacePath, workspace.label),
      workspace,
      projectWork,
      conversations: [],
      activeIndices: [],
    }
    projects.set(key, group)
    locations.set(location, group)
  }

  const pinned = conversations.filter(item => item.pinned).sort(comparePinnedConversations)
  const standalone: ConversationItem[] = []
  for (const conversation of conversations) {
    if (conversation.pinned) continue
    if (conversation.projectName === null) {
      standalone.push(conversation)
      continue
    }
    const hasIdentity = conversation.projectKey && conversation.projectStateDeviceId
    const key = hasIdentity
      ? JSON.stringify([conversation.projectStateDeviceId, conversation.projectKey])
      : workspaceKey(conversation.address.deviceId, conversation.sourceWorkspacePath)
    let group = hasIdentity ? projects.get(key) : locations.get(key)
    if (!group) {
      group = {
        key,
        name: conversation.projectName,
        hasTasks: true,
        detail: workspaceDetail(conversation.projectName, conversation.sourceWorkspacePath),
        workspace: undefined,
        conversations: [],
        activeIndices: [],
      }
      projects.set(key, group)
      if (!hasIdentity) locations.set(key, group)
    }
    const index = group.conversations.push(conversation) - 1
    if (searching || index < RUNTIME_PROJECT_TASK_PREVIEW_LIMIT) continue
    // Index the tail while grouping so selection and expansion never scan a project.
    if (conversation.running || conversation.queued) {
      group.activeIndices.push(index)
      continue
    }
    const { deviceId, taskId } = conversation.address
    let positions = previewPositions.get(deviceId)
    if (!positions) {
      positions = new Map()
      previewPositions.set(deviceId, positions)
    }
    positions.set(taskId, {
      projectKey: group.key,
      index,
      activeBefore: group.activeIndices.length,
    })
  }

  const orderedProjects = [...projects.values()].sort(
    (a, b) =>
      (a.projectWork?.project.pinnedOrder ??
        a.projectWork?.project.sidebarOrder ??
        Number.MAX_SAFE_INTEGER) -
      (b.projectWork?.project.pinnedOrder ??
        b.projectWork?.project.sidebarOrder ??
        Number.MAX_SAFE_INTEGER)
  )
  return {
    pinned,
    searching,
    previewPositions,
    pinnedProjects: orderedProjects.filter(group => group.projectWork?.project.pinned),
    projects: orderedProjects.filter(group => !group.projectWork?.project.pinned),
    standalone,
  }
}

export function workspaceKey(deviceId: string, workspacePath: string): string {
  return JSON.stringify([deviceId, workspacePath])
}

function workspaceDetail(name: string, path: string, label?: string | null): string | null {
  if (label && label !== name) return label
  const basename = path.split(/[/\\]/u).filter(Boolean).at(-1)
  return basename && basename !== name ? basename : null
}

function comparePinnedConversations(left: ConversationItem, right: ConversationItem): number {
  return (
    (left.pinnedOrder ?? Number.MAX_SAFE_INTEGER) -
      (right.pinnedOrder ?? Number.MAX_SAFE_INTEGER) || right.updatedAt - left.updatedAt
  )
}
