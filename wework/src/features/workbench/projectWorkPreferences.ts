import type {
  ProjectWorkPreference,
  ProjectWithTasks,
  RuntimeDeviceWorkspace,
  UserPreferences,
} from '@/types/api'
import { configuredWorkspacePath, executionDeviceId } from '@/lib/project-workspace'

import {
  getProjectWorkPreferenceKey,
  normalizeProjectWorkPreference,
  type NormalizedProjectWorkPreference,
  type ProjectWorkPreferenceScope,
} from '../../../../packages/chat-core/src/project-work-preferences'

export { getProjectWorkPreferenceKey, type ProjectWorkPreferenceScope }

export interface ProjectWorkPreferenceReadResult {
  preference: NormalizedProjectWorkPreference
  source: 'workspace' | 'legacy_project' | 'default'
}

export function resolveProjectWorkPreferenceScope(
  project: ProjectWithTasks | null | undefined,
  workspace: RuntimeDeviceWorkspace | null | undefined
): ProjectWorkPreferenceScope | null {
  if (!project) return null

  return {
    projectId: project.id,
    deviceWorkspaceId: workspace?.id,
    deviceId: workspace?.deviceId ?? executionDeviceId(project),
    repoRootFingerprint: workspace?.repoRootFingerprint,
    workspacePath: workspace?.workspacePath ?? configuredWorkspacePath(project),
  }
}

export function getLegacyProjectWorkPreferenceKey(projectId: number): string {
  return `project:${projectId}`
}

export function readProjectWorkPreference(
  preferences: UserPreferences | null | undefined,
  scope: ProjectWorkPreferenceScope | null | undefined
): ProjectWorkPreferenceReadResult {
  const workspaceKey = getProjectWorkPreferenceKey(scope)
  const storedPreferences = preferences?.wework_project_work_preferences
  if (workspaceKey && storedPreferences?.[workspaceKey]) {
    return {
      preference: normalizeProjectWorkPreference(storedPreferences[workspaceKey]),
      source: 'workspace',
    }
  }

  if (scope) {
    const legacyKey = getLegacyProjectWorkPreferenceKey(scope.projectId)
    if (storedPreferences?.[legacyKey]) {
      return {
        preference: normalizeProjectWorkPreference(storedPreferences[legacyKey]),
        source: 'legacy_project',
      }
    }
  }

  return {
    preference: normalizeProjectWorkPreference(),
    source: 'default',
  }
}

export function mergeProjectWorkPreference(
  preferences: UserPreferences | null | undefined,
  scope: ProjectWorkPreferenceScope,
  patch: ProjectWorkPreference
): UserPreferences | null {
  const workspaceKey = getProjectWorkPreferenceKey(scope)
  if (!workspaceKey) return null

  const current = readProjectWorkPreference(preferences, scope).preference
  const next = normalizeProjectWorkPreference({ ...current, ...patch })

  return {
    ...(preferences ?? {}),
    wework_project_work_preferences: {
      ...(preferences?.wework_project_work_preferences ?? {}),
      [workspaceKey]: next,
    },
  }
}
