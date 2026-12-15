// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createRequestCache } from '@wegent/chat-core/request-cache'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationGroup, CollaborationProject } from '../types'
import { participantKey, type IssueParticipant } from './issueParticipants'
import type { IssueResourceInvitation } from './personalIssuesApi'
import { marketPermissions } from './agentMarketModel'

export interface IssueResourceCandidate extends IssueParticipant {
  group?: Pick<CollaborationGroup, 'id' | 'workspace_id' | 'name' | 'leader' | 'members'>
  example?: string
  fixedRouting?: boolean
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

/** A picker and its assignee preview share the dialog's current permission scope. */
export function createIssueDirectory(
  api: SharedWorkspaceApi | undefined,
  userId: number,
  project?: Pick<CollaborationProject, 'id'>,
) {
  const cache = createRequestCache()
  return {
    async agents() {
      const [agents, groups] = await Promise.all([this.list('agent'), this.list('group')])
      if (!groups.size) return agents
      const choices = new Map(agents)
      for (const entry of groups.values()) {
        const lead = entry.group?.leader
        if (lead?.kind !== 'agent') continue
        const key = 'agent:' + lead.id
        const agent = agents.get(key)
        choices.delete(key)
        choices.set(entry.key, { ...entry, name: agent?.name || entry.name })
      }
      return choices
    },
    list(kind: IssueResourceInvitation['kind'], groupId?: number) {
      const load = () => listIssueResources(api, kind, userId, project, groupId)
      // Revalidate only the selected roster, without caching member lists.
      return groupId == null ? cache.get(kind, load) : load()
    },
    clear: cache.invalidate,
  }
}

export async function listIssueAgents(api: SharedWorkspaceApi | undefined, projectId?: string) {
  const resources = await api?.resources?.list({ market: true, projectId })
  if (resources?.unavailableSource === 'cloud') throw new Error('Agent directory unavailable')
  return resources?.agents ?? []
}

/** Project-only groups are eligible only while creating an Issue in that project. */
async function listIssueResources(
  api: SharedWorkspaceApi | undefined,
  kind: IssueResourceInvitation['kind'],
  userId: number,
  project?: Pick<CollaborationProject, 'id'>,
  groupId?: number,
) {
  const candidates = new Map<string, IssueResourceCandidate>()
  const add = (
    id: number,
    name: string,
    details: Partial<Pick<IssueResourceCandidate, 'group' | 'example' | 'fixedRouting'>>,
  ) => {
    if (!Number.isSafeInteger(id) || id <= 0) return
    const key = participantKey({ kind, id })
    candidates.set(key, { kind, id, key, name, ...details })
  }
  if (kind === 'agent') {
    const agents = await listIssueAgents(api, project?.id)
    for (const agent of agents) {
      const teamId = agent.team_id
      if (teamId !== undefined && marketPermissions(agent, userId).delegate)
        add(teamId, agent.name, {
          example: agent.example?.trim(),
          fixedRouting: Boolean(agent.hasFixedDevice || agent.hasFixedModel),
        })
    }
  } else {
    const groups = await api?.resources?.listIssueGroups?.(project?.id, groupId)
    for (const group of groups ?? [])
      add(Number(group.id), group.leader.name || `#${group.leader.id}`, {
        group,
      })
  }
  return candidates
}
