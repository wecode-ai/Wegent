// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { canAssignCollaborationIssue } from '../permissions'
import { projectDirectory } from '../projectDirectory'
import type { CollaborationProject } from '../types'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { createPlatformCreationState, type PlatformCreationInput } from './platformCreationState'

export function usePlatformCreationState(api: SharedWorkspaceApi, input: PlatformCreationInput) {
  const account = input.host.accountScope
  const [owner, setOwner] = useState(() => ({
    api,
    account,
    source: createPlatformCreationState(api, input),
  }))
  let creation = owner.source
  if (owner.api !== api || owner.account !== account) {
    creation = createPlatformCreationState(api, input)
    setOwner({ api, account, source: creation })
  }
  const subscribe = useCallback(
    (listener: () => void) => creation.subscribe(input, listener),
    [creation, input]
  )
  const snapshot = useSyncExternalStore(subscribe, creation.getSnapshot, creation.getSnapshot)
  return { creation, ...snapshot }
}

export function useIssueHomeProjects(
  { projects, workspaces }: PlatformCreationInput['state'],
  { capabilities, issueHomeDraft, renderPersonalHome }: PlatformCreationInput['host']
) {
  const [localId, setLocalId] = useState<string | null>(null)
  const includeAll = capabilities.projectNavigation === 'projects'
  const personal = Boolean(renderPersonalHome)
  const domainProjects = useMemo(() => {
    if (includeAll && !personal) return projects
    const workspaceIds = includeAll ? null : new Set(workspaces.map(workspace => workspace.id))
    const eligible = new Map<string, CollaborationProject>()
    for (const project of projects) {
      if (workspaceIds && (!project.workspace_id || !workspaceIds.has(project.workspace_id)))
        continue
      if (personal && !canAssignCollaborationIssue(project)) continue
      eligible.set(project.id, project)
    }
    return projectDirectory.snapshot(eligible)
  }, [includeAll, personal, projects, workspaces])
  const selectedId = issueHomeDraft ? issueHomeDraft.projectId : localId
  // An explicit draft must never move to a different project when access changes.
  const selected = selectedId
    ? projectDirectory.byId(domainProjects).get(selectedId)
    : domainProjects[0]
  return {
    domainProjects,
    rootIssueProject: selected ?? null,
    onSelectProject: issueHomeDraft?.onSelectProject ?? setLocalId,
  }
}
