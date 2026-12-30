// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationGroup, CollaborationMember } from '../types'

type Agent = {
  id: string
  name: string
  status?: string
  canUse?: unknown
  can_use?: unknown
  teamId?: number
  team_id?: number
  wegentTeamId?: unknown
  wegent_team_id?: unknown
}

export function resourceId(agent: Agent) {
  const id = agent.teamId ?? agent.team_id ?? agent.wegentTeamId ?? agent.wegent_team_id
  return id == null ? undefined : String(id)
}

export function isAssignableProjectAgent(agent: Agent) {
  return (
    (agent.canUse ?? agent.can_use) !== false &&
    (!agent.status || agent.status === 'active' || agent.status === 'available')
  )
}

// Project rosters can reference a project binding or its Wegent agent.
// Workspace rosters only reference the underlying Wegent agent.
export function projectAgentIndex<T extends Agent>(agents: readonly T[]) {
  const byId = new Map<string, T>()
  const byTeam = new Map<string, T>()
  const ambiguous = new Set<string>()
  for (const agent of agents) {
    byId.set(agent.id, agent)
    const id = resourceId(agent)
    if (!id || agent.status === 'archived' || ambiguous.has(id)) continue
    if (byTeam.has(id) && byTeam.get(id)?.id !== agent.id) {
      byTeam.delete(id)
      ambiguous.add(id)
    } else byTeam.set(id, agent)
  }
  const resolve = (id: string, owner: CollaborationGroup['owner_type'] = 'project') =>
    (owner === 'project' ? byId.get(id) : undefined) ?? byTeam.get(id)
  return { byId, byTeam, resolve }
}

export function issueAgentChoices<T extends Agent>(
  agents: T[],
  groups: CollaborationGroup[],
  members: CollaborationMember[]
) {
  const { byId, byTeam } = projectAgentIndex(agents)
  const humanNames = new Map(members.map(member => [String(member.user_id), member.user_name]))
  const roots = new Set<T>()
  const leaderIds = new Set<string>()
  const leaders = groups.map(group => {
    const { leader } = group
    if (leader.kind === 'human') {
      const name = humanNames.get(leader.id) || leader.name || '#' + leader.id
      return { group, name: name + ' · ' + group.name }
    }
    const binding = group.owner_type === 'project' && byId.get(leader.id)
    const agent = binding || byTeam.get(leader.id)
    if (agent) roots.add(agent)
    const id = binding ? resourceId(binding) : leader.id
    if (id) leaderIds.add(id)
    return { group, name: agent?.name || leader.name || '#' + leader.id }
  })
  const standalone = agents.filter(agent => !roots.has(agent))
  return { leaders, standalone, leaderIds, byTeam }
}
