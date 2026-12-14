// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationGroup, CollaborationProject } from '../types'
import { participantKey, type IssueParticipant } from './issueParticipants'
import type { IssueResourceInvitation } from './personalIssuesApi'
import { marketPermissions } from './agentMarketModel'

export interface IssueResourceCandidate extends IssueParticipant {
  group?: CollaborationGroup
  example?: string
}

export function identifyParticipants(people: IssueParticipant[]) {
  const names = new Map<string, string>()
  const duplicates = new Set<string>()
  for (const person of people) {
    const name = `${person.kind}:${person.name}`
    const previous = names.get(name)
    if (previous && previous !== person.key) duplicates.add(name)
    names.set(name, person.key)
  }
  return (person: IssueParticipant) =>
    duplicates.has(`${person.kind}:${person.name}`) ? { ...person, needsIdentifier: true } : person
}

/** Resource invitations accept cloud Team IDs and workspace-granted groups. */
export async function listIssueResources(
  api: SharedWorkspaceApi | undefined,
  kind: IssueResourceInvitation['kind'],
  userId: number,
  project?: CollaborationProject,
  groupWorkspaceId?: string
) {
  const candidates = new Map<string, IssueResourceCandidate>()
  const add = (id: number, name: string, group?: CollaborationGroup, example?: string) => {
    if (!Number.isSafeInteger(id) || id <= 0) return
    const key = participantKey({ kind, id })
    candidates.set(key, { kind, id, key, name, group, example })
  }
  if (kind === 'agent') {
    const resources = await api?.resources?.list({ market: true, projectId: project?.id })
    if (resources?.unavailableSource === 'cloud') throw new Error('Agent directory unavailable')
    for (const agent of resources?.agents ?? []) {
      const teamId = agent.team_id
      if (teamId !== undefined && marketPermissions(agent, userId).delegate)
        add(teamId, agent.name, undefined, agent.example?.trim())
    }
  } else if (api?.workspaces) {
    const workspaces = api.workspaces
    const workspaceId = project
      ? (project.workspace_id ?? project.workspace_context?.id)
      : groupWorkspaceId
    if (project && !workspaceId) return candidates
    const groups = workspaceId
      ? await workspaces.listCollaborationGroups(workspaceId)
      : await api.resources?.listIssueGroups?.()
    for (const group of groups ?? []) add(Number(group.id), group.name, group)
  }
  return candidates
}
