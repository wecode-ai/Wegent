import { configuredWorkspacePath } from '@/lib/project-workspace'
import type { DeviceSurfaceWorkspaceMenuItem } from '@/extensions/device-surface-contract'
import type { RemoteTerminalClient } from '@/lib/remote-terminal-socket'
import type { ProjectWithTasks } from '@/types/api'

export interface WorkspacePanelMenuAction {
  visible: boolean
  disabled: boolean
  title?: string
}

export interface WorkspacePanelExtensionMenuAction
  extends WorkspacePanelMenuAction, DeviceSurfaceWorkspaceMenuItem {
  run: () => Promise<void>
}

export type WorkspacePanelMenuActions = {
  terminal: WorkspacePanelMenuAction
  extension: WorkspacePanelExtensionMenuAction | null
}

export type WorkspaceTerminalSession = {
  sessionId: string
  deviceId: string
  taskId?: string
  workspacePath?: string
  cwd?: string
  title?: string
} & ({ kind: 'local' } | { kind: 'remote'; client: RemoteTerminalClient })

export function getProjectDeviceId(project: ProjectWithTasks | null): string | undefined {
  return project?.config?.execution?.deviceId ?? project?.config?.device_id
}

export function getProjectLocalPath(project: ProjectWithTasks): string | undefined {
  return configuredWorkspacePath(project)
}

export function usesLocalProjectConfig(project: ProjectWithTasks | null): boolean {
  return Boolean(
    project &&
    (project.config?.execution?.targetType === 'local' ||
      project.config?.workspace?.source === 'local_path')
  )
}

function getPathBasename(path?: string | null): string {
  const normalizedPath = path?.trim().replace(/\/+$/, '')
  if (!normalizedPath || normalizedPath === '/') return ''
  return normalizedPath.split('/').filter(Boolean).pop() ?? ''
}

export function getTerminalSessionLabel(session: WorkspaceTerminalSession | null): string {
  if (!session) return ''

  const title = session.title?.trim()
  if (title) return title

  return (
    getPathBasename(session.cwd) ||
    getPathBasename(session.workspacePath) ||
    session.deviceId.trim() ||
    session.sessionId
  )
}

export function buildLocalTerminalEnv({
  title,
  projectName,
  workspacePath,
}: {
  title?: string | null
  projectName?: string | null
  workspacePath?: string | null
}): Record<string, string> | undefined {
  const normalizedTitle = title?.trim()
  if (!normalizedTitle) return undefined

  const env: Record<string, string> = {
    WEWORK_PARENT_TITLE: normalizedTitle,
  }
  const normalizedProjectName = projectName?.trim()
  const normalizedWorkspacePath = workspacePath?.trim()

  if (normalizedProjectName) {
    env.WEWORK_PARENT_PROJECT = normalizedProjectName
  }
  if (normalizedWorkspacePath) {
    env.WEWORK_PARENT_WORKSPACE = normalizedWorkspacePath
  }

  return env
}
