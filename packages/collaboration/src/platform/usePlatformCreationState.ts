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
  { projects, workspaces, loading, error }: PlatformCreationInput['state'],
  { capabilities, issueHomeDraft, renderPersonalHome }: PlatformCreationInput['host'],
  home: boolean
) {
  const [localId, setLocalId] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ projectId?: string }>()
  const scopedWorkspaces = capabilities.projectNavigation === 'projects' ? null : workspaces
  const personal = Boolean(renderPersonalHome)
  const hasDraft = Boolean(draft && personal && home)
  if (draft && !hasDraft) setDraft(undefined)
  const domainProjects = useMemo(() => {
    if (!scopedWorkspaces && !personal) return projects
    const workspaceIds =
      scopedWorkspaces && new Set(scopedWorkspaces.map(workspace => workspace.id))
    const eligible = new Map<string, CollaborationProject>()
    for (const project of projects) {
      if (workspaceIds && (!project.workspace_id || !workspaceIds.has(project.workspace_id)))
        continue
      if (personal && !canAssignCollaborationIssue(project)) continue
      eligible.set(project.id, project)
    }
    return projectDirectory.snapshot(eligible)
  }, [personal, projects, scopedWorkspaces])
  // Pin even an implicit default once editing starts. Only eligible projects can be submitted.
  const selectedId = (issueHomeDraft ? issueHomeDraft.projectId : localId) ?? draft?.projectId
  const selected = selectedId
    ? projectDirectory.byId(domainProjects).get(selectedId)
    : draft
      ? undefined
      : domainProjects[0]
  return {
    domainProjects,
    hasDraft,
    // Keep ownership separate from submission authority while project access is pending.
    onDraftDirtyChange:
      personal && home
        ? (dirty: boolean) =>
            setDraft(dirty ? (draft ?? { projectId: selectedId ?? selected?.id }) : undefined)
        : undefined,
    rootIssueProject: personal && (loading || error) ? null : (selected ?? null),
    onSelectProject: issueHomeDraft?.onSelectProject ?? setLocalId,
  }
}
