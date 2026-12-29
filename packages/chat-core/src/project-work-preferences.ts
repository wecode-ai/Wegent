export interface ProjectWorkPreferenceScope {
  projectId: number
  deviceWorkspaceId?: number | null
  deviceId?: string | null
  repoRootFingerprint?: string | null
  workspacePath?: string | null
}

export interface NormalizedProjectWorkPreference {
  executionMode: 'current_workspace' | 'git_worktree'
  worktreeBranch: string | null
}

function normalizeIdentityPart(value?: string | null): string | null {
  const normalized = value?.trim()
  return normalized ? encodeURIComponent(normalized) : null
}

function normalizeWorkspacePath(value?: string | null): string | null {
  const normalized = value?.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized || null
}

export function getProjectWorkPreferenceKey(
  scope: ProjectWorkPreferenceScope | null | undefined
): string | null {
  if (!scope) return null
  if (scope.deviceWorkspaceId != null) {
    return `project:${scope.projectId}:workspace:${scope.deviceWorkspaceId}`
  }

  const deviceId = normalizeIdentityPart(scope.deviceId)
  const repositoryIdentity = normalizeIdentityPart(
    scope.repoRootFingerprint ?? normalizeWorkspacePath(scope.workspacePath)
  )
  if (!deviceId || !repositoryIdentity) return null

  return `project:${scope.projectId}:workspace:${deviceId}:${repositoryIdentity}`
}

export function normalizeProjectWorkPreference(value?: {
  executionMode?: string | null
  worktreeBranch?: string | null
}): NormalizedProjectWorkPreference {
  return {
    executionMode: value?.executionMode === 'git_worktree' ? 'git_worktree' : 'current_workspace',
    worktreeBranch: value?.worktreeBranch?.trim() || null,
  }
}
