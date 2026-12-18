// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type {
  CollaborationAgent,
  CollaborationMember,
  CollaborationGroup,
  CollaborationGroupMember,
  CollaborationGroupStage,
  CollaborationWorkspace,
} from '../types'

export function canManageWorkspaceTeams(workspace?: CollaborationWorkspace) {
  const role = workspace?.access_role
  return role === 'Owner' || role === 'Maintainer' || role === 'Developer'
}

export const participantKey = (person: Pick<CollaborationGroupMember, 'kind' | 'id'>) =>
  `${person.kind}:${person.id}`

export function collaborationGroupAgentId(agent: CollaborationAgent) {
  return String(agent.team_id ?? agent.id)
}

export async function loadTeamParticipants(api: SharedWorkspaceApi, workspaceId: string) {
  if (!api.workspaces) throw new Error('Workspace API is unavailable')
  const [members, agents] = await Promise.all([
    api.workspaces.listMembers(workspaceId),
    api.workspaces.listAgents(workspaceId),
  ])
  return { members, agents }
}

export function teamCandidates({
  agents,
  members,
}: {
  agents: CollaborationAgent[]
  members: CollaborationMember[]
}) {
  const candidates = new Map<string, CollaborationGroupMember>()
  const add = (member: CollaborationGroupMember) => candidates.set(participantKey(member), member)
  for (const agent of agents)
    add({
      kind: 'agent',
      id: collaborationGroupAgentId(agent),
      name: agent.name,
      responsibility: '',
    })
  for (const member of members) {
    if (member.role !== 'Viewer')
      add({ kind: 'human', id: String(member.user_id), name: member.user_name, responsibility: '' })
  }
  return candidates
}

// Named roles are reference stages with an optional assignee. Keep ordinary
// workflow stages separate and preserve the real participant name for mentions.
const rolePrefix = 'agent-role-'
const isRole = (stage: CollaborationGroupStage) => stage.id.startsWith(rolePrefix)
export const roleId = (stage?: CollaborationGroupStage) =>
  stage && isRole(stage) ? stage.id : rolePrefix + crypto.randomUUID()

export function firstTeamName(name: string, groups: readonly CollaborationGroup[]) {
  const taken = new Set(groups.map(group => group.name.toLowerCase()))
  const base = [...name.trim()].slice(0, 100)
  let candidate = base.join('')
  for (let count = 2; taken.has(candidate.toLowerCase()); count++) {
    const suffix = ` (${count})`
    candidate = base.slice(0, 100 - suffix.length).join('') + suffix
  }
  return candidate
}

export function teamRoles(
  team: CollaborationGroup | undefined,
  candidates: ReadonlyMap<string, CollaborationGroupMember>,
  memberLabel: string
) {
  const roles = new Map<string, CollaborationGroupStage>()
  if (!team) return roles
  const assigned = new Set([participantKey(team.leader)])
  for (const stage of team.stages) {
    if (!isRole(stage)) continue
    roles.set(stage.id, stage)
    if (stage.assignee) assigned.add(participantKey(stage.assignee))
  }
  // A team created through workspace settings may have duties without named roles.
  for (const member of team.members) {
    const id = participantKey(member)
    if (assigned.has(id)) continue
    roles.set(id, {
      id,
      name: candidates.get(id)?.name || member.name || memberLabel,
      description: member.responsibility,
      assignee: member,
    })
  }
  return roles
}

export function reviseTeamRoles(
  team: CollaborationGroup | undefined,
  leader: CollaborationGroupMember,
  roles: ReadonlyMap<string, CollaborationGroupStage>,
  previous: CollaborationGroupStage | undefined,
  next: CollaborationGroupStage | null
) {
  const updated = new Map(roles)
  if (previous && previous.id !== next?.id) updated.delete(previous.id)
  if (next) updated.set(next.id, next)
  const people = new Map<string, CollaborationGroupMember>()
  const duties = new Map<string, string[]>()
  const lead = participantKey(leader)
  for (const role of updated.values()) {
    if (!role.assignee) continue
    const key = participantKey(role.assignee)
    if (key === lead) throw new Error('The lead cannot execute a role')
    if (role === next || !people.has(key)) people.set(key, role.assignee)
    const assignments = duties.get(key) ?? []
    assignments.push(role.description)
    duties.set(key, assignments)
  }
  // Preserve the roster order and unrelated duties. Several roles can have
  // the same person, but the API requires exactly one membership per identity.
  const before = previous?.assignee && participantKey(previous.assignee)
  const after = next?.assignee && participantKey(next.assignee)
  const roster = new Map(
    (team?.members ?? [leader]).map(member => [participantKey(member), member])
  )
  if (before && !people.has(before)) roster.delete(before)
  for (const [key, person] of people) {
    if (key === before || key === after)
      roster.set(key, {
        ...person,
        model_override: key === after ? person.model_override : roster.get(key)?.model_override,
        responsibility: duties.get(key)!.filter(Boolean).join('\n'),
      })
  }
  const stageAssignee = (id: string) => {
    const { model_override: _model, ...member } = roster.get(id)!
    return member
  }
  const named = new Map<string, CollaborationGroupStage>()
  for (const role of updated.values()) {
    const key = role.assignee && participantKey(role.assignee)
    if (!isRole(role) && key && duties.get(key)?.length === 1) continue
    const id = roleId(role)
    named.set(id, {
      ...role,
      id,
      assignee: key ? stageAssignee(key) : null,
    })
  }
  // Role edits must not move any existing reference stages.
  const stages: CollaborationGroupStage[] = []
  for (const stage of team?.stages ?? []) {
    if (isRole(stage)) {
      const saved = named.get(stage.id)
      if (saved) stages.push(saved)
      named.delete(stage.id)
      continue
    }
    if (
      before &&
      !roster.has(before) &&
      stage.assignee &&
      participantKey(stage.assignee) === before
    )
      stages.push({ ...stage, assignee: after ? stageAssignee(after) : null })
    else stages.push(stage)
  }
  stages.push(...named.values())
  return { members: [...roster.values()], stages }
}
