// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { projectAgentIndex, resourceId } from './issueAgentChoices'
import { participantNameIndex } from './issueParticipants'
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

type TeamRosterEntry = Pick<
  CollaborationGroup,
  'owner_type' | 'owner_id' | 'id' | 'name' | 'leader' | 'members' | 'template_source'
>

// A project directory also contains rosters owned by its workspace.
const teamKey = (group: TeamRosterEntry) => `${group.owner_type}:${group.owner_id}:${group.id}`

function sameTeamRoster(previous: TeamRosterEntry, saved: TeamRosterEntry) {
  const before = previous.members
  const members = saved.members
  return (
    previous.name === saved.name &&
    previous.leader.kind === saved.leader.kind &&
    previous.leader.id === saved.leader.id &&
    before.length === members.length &&
    before.every((member, i) => member.kind === members[i].kind && member.id === members[i].id)
  )
}

// Keep positions under the original IDs. A project can resolve an old Team ID
// to a different binding when its set of active agents changes.
function teamRoster(groups: TeamRosterEntry[]) {
  const byLeader = new Map<string, number[]>()
  for (const [position, group] of groups.entries()) {
    if (group.leader.kind !== 'agent') continue
    const key = `${group.owner_type}:${group.owner_id}:${group.leader.id}`
    const positions = byLeader.get(key)
    if (positions) positions.push(position)
    else byLeader.set(key, [position])
  }
  return { groups, byLeader }
}

type TeamGroupData = {
  roster: ReturnType<typeof teamRoster>
  byKey: Map<string, CollaborationGroup>
  draftBases?: Map<string, CollaborationGroup>
}

function indexTeamGroups(
  groups: CollaborationGroup[],
  initialSize: number,
  current?: TeamGroupData
): TeamGroupData {
  const byKey = new Map<string, CollaborationGroup>()
  let unchanged = current?.roster.groups.length === groups.length
  for (const [index, group] of groups.entries()) {
    const key = teamKey(group)
    const previous = current?.byKey.get(key)
    // A read can lag an acknowledged write.
    const latest = previous && previous.version > group.version ? previous : group
    byKey.set(key, latest)
    if (unchanged && current) {
      const entry = current.roster.groups[index]
      unchanged = teamKey(entry) === key && sameTeamRoster(entry, latest)
    }
  }
  // Creations append to the roster. Only groups added during this request
  // may be missing from its response without having been deleted upstream.
  if (current) {
    for (let i = initialSize; i < current.roster.groups.length; i++) {
      const key = teamKey(current.roster.groups[i])
      if (!byKey.has(key)) byKey.set(key, current.byKey.get(key)!)
    }
  }
  const roster = unchanged && current ? current.roster : teamRoster([...byKey.values()])
  return { roster, byKey }
}

// The tree and team picker read the ordered roster. The editor subscribes to
// the current group separately so a duty or model save only replaces that record.
export function createTeamGroups(scopeId: string, load: () => Promise<CollaborationGroup[]>) {
  let data: TeamGroupData | undefined
  const source = createAsyncResource(scopeId, async signal => {
    const initialSize = data?.byKey.size ?? 0
    const groups = await load()
    if (!signal.aborted) data = indexTeamGroups(groups, initialSize, data)
  })
  // A confirmed write notifies the same views without cancelling a newer
  // read or changing its loading/error state via AsyncResource.update.
  const listeners = new Set<() => void>()
  const readRoster = () => ({ ...source.getSnapshot(), data: data?.roster })
  let roster = readRoster()
  return {
    reload: source.reload,
    hasSubscribers: source.hasSubscribers,
    subscribe(listener: () => void, revision?: unknown) {
      listeners.add(listener)
      const detach = source.subscribe(listener, revision)
      return () => {
        listeners.delete(listener)
        detach()
      }
    },
    getRosterSnapshot() {
      const snapshot = source.getSnapshot()
      if (
        roster.data !== data?.roster ||
        roster.status !== snapshot.status ||
        !Object.is(roster.error, snapshot.error)
      )
        roster = readRoster()
      return roster
    },
    getSavedTeam(group: TeamRosterEntry) {
      return data?.byKey.get(teamKey(group)) ?? group
    },
    getTeam(key: string | undefined) {
      return key === undefined ? undefined : (data?.draftBases?.get(key) ?? data?.byKey.get(key))
    },
    getGroups() {
      return data ? [...data.byKey.values()] : []
    },
    saveTeam(saved: CollaborationGroup, creating: boolean, onDraftPreserved?: () => void) {
      if (!data || !listeners.size) return
      const key = teamKey(saved)
      const previous = data.byKey.get(key)
      if (previous ? previous.version > saved.version : !creating) return
      // The roster and subsequent reads use the confirmed version immediately.
      // Only the editor keeps its original base until a save or explicit reload.
      if (onDraftPreserved && previous) {
        if (previous.version === saved.version) return
        data.draftBases ??= new Map()
        if (!data.draftBases.has(key)) data.draftBases.set(key, previous)
        onDraftPreserved()
      } else data.draftBases?.delete(key)
      data.byKey.set(key, saved)
      if (!previous || !sameTeamRoster(previous, saved))
        data.roster = teamRoster([...data.byKey.values()])
      // Publish new duties without rebuilding the stable hierarchy.
      roster = readRoster()
      listeners.forEach(listener => listener())
    },
  }
}

function leaderTeamOptions(groups: TeamRosterEntry[], direct: number[], historical: number[]) {
  const byId = new Map<string, string>()
  const options = []
  // Merge the two already ordered lists without visiting other leaders.
  let i = 0
  let j = 0
  while (i < direct.length || j < historical.length) {
    const useDirect = j === historical.length || (i < direct.length && direct[i] < historical[j])
    const position = useDirect ? direct[i++] : historical[j++]
    const group = groups[position]
    const key = teamKey(group)
    byId.set(group.id, key)
    options.push({ value: group.id, label: group.name })
  }
  return { first: byId.values().next().value, byId, options }
}

export function createLeaderTeamIndex(
  roster: ReturnType<typeof teamRoster>,
  scopeId: string,
  owner: CollaborationGroup['owner_type'],
  bindings?: ReturnType<typeof projectGroupBindings>
) {
  const positions = (id: string) => roster.byLeader.get(`${owner}:${scopeId}:${id}`) ?? []
  // Only visited leaders with groups in this roster own options. The editor
  // reads current group details by key, even after a duty-only save.
  const visited = new Map<string, ReturnType<typeof leaderTeamOptions>>()
  return (leaderId: string) => {
    const cached = visited.get(leaderId)
    if (cached) return cached
    const agent = bindings?.byId.get(leaderId)
    if (owner === 'project' && !agent) return
    const alias = agent && resourceId(agent)
    const direct = positions(leaderId)
    const historical =
      alias && alias !== leaderId && bindings?.projectBinding(alias) === leaderId
        ? positions(alias)
        : []
    if (!direct.length && !historical.length) return
    const teams = leaderTeamOptions(roster.groups, direct, historical)
    visited.set(leaderId, teams)
    return teams
  }
}

export function projectGroupBindings(agents: CollaborationAgent[]) {
  const index = projectAgentIndex(agents)
  const projectBinding = (id: string) => index.resolve(id)?.id
  let previous = new Map<string, string>()
  const candidateAliases = (group: CollaborationGroup | null) => {
    const stored = new Map<string, string>()
    for (const member of group?.members ?? []) {
      if (member.kind !== 'agent') continue
      const id = projectBinding(member.id)
      if (id && (id === member.id || !stored.has(id))) stored.set(id, member.id)
    }
    if (group?.leader.kind === 'agent') {
      const id = projectBinding(group.leader.id)
      if (id) stored.set(id, group.leader.id)
    }
    // Only historical references need an alias. Duty-only revisions can
    // reuse the last mapping without comparing the full project directory.
    let changed = false
    for (const [id, reference] of stored) {
      if (id === reference) stored.delete(id)
      else if (previous.get(id) !== reference) changed = true
    }
    if (changed || stored.size !== previous.size) previous = stored
    return previous
  }

  return {
    byId: index.byId,
    projectBinding,
    projectAgent: index.resolve,
    // The directory groups assignments by project agent. Keep the original
    // group for editing so a save never rewrites a historical binding.
    directoryGroup(group: CollaborationGroup) {
      const resolve = (member: CollaborationGroupMember) => {
        if (member.kind !== 'agent') return member
        // Keep an unavailable workspace Team separate from any same-number
        // project agent in the directory. This display key is never persisted.
        const id =
          index.resolve(member.id, group.owner_type)?.id ??
          (group.owner_type === 'workspace' && index.byId.has(member.id)
            ? 'workspace:' + member.id
            : null)
        return id && id !== member.id ? { ...member, id } : member
      }
      return { ...group, leader: resolve(group.leader), members: group.members.map(resolve) }
    },
    candidateAliases,
    candidateId(group: CollaborationGroup | null) {
      const aliases = candidateAliases(group)
      return ({ id }: CollaborationAgent) => aliases.get(id) ?? id
    },
  }
}

export async function loadTeamParticipants(api: SharedWorkspaceApi, workspaceId: string) {
  if (!api.workspaces) throw new Error('Workspace API is unavailable')
  const [members, agents] = await Promise.all([
    api.workspaces.listMembers(workspaceId),
    api.workspaces.listAgents(workspaceId),
  ])
  return { members, agents }
}

export function teamCandidates(
  { agents, members }: { agents: CollaborationAgent[]; members: CollaborationMember[] },
  bindings?: ReturnType<typeof projectGroupBindings>
) {
  const candidates = new Map<string, CollaborationGroupMember>()
  const add = (member: CollaborationGroupMember) => candidates.set(participantKey(member), member)
  for (const agent of agents)
    add({
      kind: 'agent',
      id: bindings ? agent.id : collaborationGroupAgentId(agent),
      name: agent.name,
      responsibility: '',
    })
  for (const member of members) {
    if (member.role !== 'Viewer')
      add({ kind: 'human', id: String(member.user_id), name: member.user_name, responsibility: '' })
  }
  return { candidates, names: participantNameIndex(candidates.values()) }
}

export function teamRoleDirectory(
  { candidates, names }: ReturnType<typeof teamCandidates>,
  aliases?: ReadonlyMap<string, string>
) {
  const byProject = new Map<string, CollaborationGroupMember>()
  const byReference = new Map<string, CollaborationGroupMember>()
  for (const [id, reference] of aliases ?? []) {
    const key = 'agent:' + id
    const candidate = { ...candidates.get(key)!, id: reference }
    byProject.set(key, candidate)
    byReference.set(participantKey(candidate), candidate)
  }
  const get = (key: string) =>
    byProject.has(key) ? undefined : (byReference.get(key) ?? candidates.get(key))
  return {
    names,
    get,
    // Only the open picker needs the entire directory, in its original order.
    *values() {
      for (const [key, candidate] of candidates) yield byProject.get(key) ?? candidate
    },
    assigned(roles: ReadonlyMap<string, CollaborationGroupStage>) {
      if (!byProject.size) return candidates
      const visible = new Map<string, CollaborationGroupMember>()
      for (const { assignee } of roles.values()) {
        if (!assignee) continue
        const key = participantKey(assignee)
        const candidate = get(key)
        if (candidate) visible.set(key, candidate)
      }
      return visible
    },
  }
}

// Named roles are reference stages with an optional assignee. Keep ordinary
// workflow stages separate and preserve the real participant name for mentions.
const rolePrefix = 'agent-role-'
const isRole = (stage: CollaborationGroupStage) => stage.id.startsWith(rolePrefix)
export const roleId = (stage?: CollaborationGroupStage) =>
  stage && isRole(stage) ? stage.id : rolePrefix + crypto.randomUUID()

// Model overrides belong only to roster entries, never to stage references.
export function stageAssignee({ model_override: _model, ...person }: CollaborationGroupMember) {
  return person
}

function updateCopiedDuty(
  stage: CollaborationGroupStage,
  previous: string,
  responsibility: string
) {
  if (stage.assignee?.responsibility !== previous || previous === responsibility) return stage
  return { ...stage, assignee: { ...stageAssignee(stage.assignee), responsibility } }
}

// Record which fields were copied before editing. Intermediate input can
// otherwise match independent instructions and overwrite them on the next edit.
export type GroupStageDraft = CollaborationGroupStage & {
  linkedRole?: boolean
  independentDuty?: boolean
}

export function groupStageDrafts(group: CollaborationGroup): GroupStageDraft[] {
  const leader = participantKey(group.leader)
  const duties = new Map(
    group.members.map(member => [participantKey(member), member.responsibility])
  )
  return group.stages.map(stage => {
    const key = stage.assignee && participantKey(stage.assignee)
    if (!stage.assignee || !key || key === leader) return { ...stage, assignee: null }
    const duty = duties.get(key)
    return {
      ...stage,
      assignee: stageAssignee(stage.assignee),
      independentDuty: stage.assignee.responsibility !== duty,
      linkedRole: isRole(stage) && stage.description === duty,
    }
  })
}

export function updateMemberStages(
  stages: GroupStageDraft[],
  member: CollaborationGroupMember,
  responsibility: string
) {
  const key = participantKey(member)
  const assigned = (stage: GroupStageDraft) =>
    stage.assignee && participantKey(stage.assignee) === key
  const roles = stages.filter(stage => isRole(stage) && assigned(stage))
  return stages.map(stage => {
    if (!assigned(stage)) return stage
    const updated = stage.independentDuty
      ? stage
      : updateCopiedDuty(stage, member.responsibility, responsibility)
    return stage.linkedRole && roles.length === 1
      ? { ...updated, description: responsibility }
      : updated
  })
}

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
  candidates: Pick<ReadonlyMap<string, CollaborationGroupMember>, 'get'>,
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

function roleDuties(
  roles: ReadonlyMap<string, CollaborationGroupStage>,
  affected: ReadonlyMap<string, CollaborationGroupMember>
) {
  const duties = new Map<string, string[]>()
  for (const role of roles.values()) {
    if (!role.assignee) continue
    const key = participantKey(role.assignee)
    if (!affected.has(key)) continue
    const descriptions = duties.get(key) ?? []
    descriptions.push(role.description)
    duties.set(key, descriptions)
  }
  return duties
}

const combinedDuty = (descriptions: string[]) => descriptions.filter(Boolean).join('\n')

function reviseRoleMembers(
  team: CollaborationGroup | undefined,
  leader: CollaborationGroupMember,
  roles: ReadonlyMap<string, CollaborationGroupStage>,
  previous: CollaborationGroupStage | undefined,
  next: CollaborationGroupStage | null
) {
  // Keep named stages in their saved order. Implicit roles only need to be
  // materialized for the people whose assignments are changing.
  const updated = new Map<string, CollaborationGroupStage>()
  for (const stage of team?.stages ?? []) {
    if (isRole(stage)) updated.set(stage.id, stage)
  }
  const affected = new Map<string, CollaborationGroupMember>()
  const include = (person?: CollaborationGroupMember | null) => {
    if (!person) return
    const key = participantKey(person)
    affected.set(key, person)
    const implicit = roles.get(key)
    if (implicit) updated.set(key, implicit)
    return key
  }
  const before = include(previous?.assignee)
  const after = include(next?.assignee)
  const original = roleDuties(updated, affected)
  if (previous && previous.id !== next?.id) updated.delete(previous.id)
  if (next) updated.set(next.id, next)
  const duties = roleDuties(updated, affected)
  const roster = new Map(
    (team?.members ?? [leader]).map(member => [participantKey(member), member])
  )
  const previousDuties = new Map<string, string>()
  for (const [key, person] of affected) {
    const assigned = duties.get(key)
    if (!assigned) {
      roster.delete(key)
      continue
    }
    const current = roster.get(key)
    if (current) previousDuties.set(key, current.responsibility)
    // A member may have their own instructions in advanced settings. Only a
    // copy of the previous role descriptions follows changes to those roles.
    const independent = current && current.responsibility !== combinedDuty(original.get(key) ?? [])
    const model =
      key === after && 'model_override' in person ? person.model_override : current?.model_override
    roster.set(key, {
      ...stageAssignee(current ?? person),
      ...(model && { model_override: model }),
      responsibility: independent ? current.responsibility : combinedDuty(assigned),
    })
  }
  return { before, after, updated, duties, roster, previousDuties }
}

export function reviseTeamRoles(
  team: CollaborationGroup | undefined,
  leader: CollaborationGroupMember,
  roles: ReadonlyMap<string, CollaborationGroupStage>,
  previous: CollaborationGroupStage | undefined,
  next: CollaborationGroupStage | null,
  modelBinding?: string
) {
  const { before, after, updated, duties, roster, previousDuties } = reviseRoleMembers(
    team,
    leader,
    roles,
    previous,
    next
  )
  const named = new Map<string, CollaborationGroupStage>()
  const lead = participantKey(leader)
  for (const role of updated.values()) {
    const key = role.assignee && participantKey(role.assignee)
    if (key === lead) throw new Error('The lead cannot execute a role')
    if (!isRole(role) && key && (duties.get(key)?.length ?? 0) < 2) continue
    const id = roleId(role)
    let assignee = role.assignee
    if (key && duties.has(key)) {
      const prior = roles.get(role.id)?.assignee
      const samePerson = prior && participantKey(prior) === key
      assignee =
        samePerson && prior.responsibility !== previousDuties.get(key) ? prior : roster.get(key)!
    }
    named.set(id, { ...role, id, assignee: assignee ? stageAssignee(assignee) : null })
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
    const key = stage.assignee && participantKey(stage.assignee)
    if (key && key === before && !roster.has(key)) {
      stages.push({ ...stage, assignee: after ? stageAssignee(roster.get(after)!) : null })
      continue
    }
    const previousDuty = key ? previousDuties.get(key) : undefined
    stages.push(
      key && previousDuty !== undefined
        ? updateCopiedDuty(stage, previousDuty, roster.get(key)!.responsibility)
        : stage
    )
  }
  stages.push(...named.values())
  // A historical Team reference can have multiple roles and ordinary stages.
  // Update them together, without touching a human with the same numeric ID.
  if (after && modelBinding) {
    const member = roster.get(after)
    if (member?.kind === 'agent' && member.id !== modelBinding) {
      roster.set(after, { ...member, id: modelBinding })
      for (const [index, stage] of stages.entries()) {
        if (stage.assignee && participantKey(stage.assignee) === after) {
          stages[index] = { ...stage, assignee: { ...stage.assignee, id: modelBinding } }
        }
      }
    }
  }
  return { members: [...roster.values()], stages }
}
