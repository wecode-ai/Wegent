// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationGroup } from '../types'
import { projectAgentIndex } from '../platform/issueAgentChoices'
import type { ProjectAgentConfigurationRecord as Agent } from './model'

type Roster = Pick<CollaborationGroup, 'leader' | 'members'> &
  Partial<Pick<CollaborationGroup, 'owner_type'>>

export function projectAgentTree<T extends Roster>(
  agents: readonly Agent[],
  groups: readonly T[],
  leaderId?: string | null
) {
  const { resolve } = projectAgentIndex(agents)
  const root = leaderId ? resolve(leaderId) : undefined
  const children = new Map<string, Agent[]>()
  const assigned = new Set<string>()
  const duties = new Map<string, { group: T; index: number }[]>()
  const addDuty = (agent: Agent, group: T, index: number) => {
    if (group.owner_type !== 'project') return
    const entry = { group, index }
    const existing = duties.get(agent.id)
    if (existing) existing.push(entry)
    else duties.set(agent.id, [entry])
  }
  for (const group of groups) {
    const { leader, members, owner_type } = group
    const parent = leader.kind === 'agent' ? resolve(leader.id, owner_type) : undefined
    if (parent) addDuty(parent, group, -1)
    for (const [index, member] of members.entries()) {
      if (member.kind !== 'agent') continue
      const child = resolve(member.id, owner_type)
      if (!child || child === parent) continue
      addDuty(child, group, index)
      if (!parent || child === root || assigned.has(child.id)) continue
      assigned.add(child.id)
      const list = children.get(parent.id)
      if (list) list.push(child)
      else children.set(parent.id, [child])
    }
  }

  // Older rosters may contain cycles. Visit each authorized project row exactly once.
  const order: Agent[] = []
  const position = new Map<string, { depth: number; parent?: Agent; isCollaborator: boolean }>()
  const visit = (first: Agent, parent?: Agent) => {
    const stack: { agent: Agent; depth: number; parent?: Agent }[] = [
      { agent: first, depth: parent ? 1 : 0, parent },
    ]
    while (stack.length) {
      const { agent, depth, parent } = stack.pop()!
      if (position.has(agent.id)) continue
      // Each walk starts at a layout anchor. Only saved roster edges imply collaboration.
      position.set(agent.id, { depth, parent, isCollaborator: agent !== first })
      order.push(agent)
      const list = children.get(agent.id)
      if (!list) continue
      for (let i = list.length - 1; i >= 0; i--)
        stack.push({ agent: list[i], depth: depth + 1, parent: agent })
    }
  }
  if (root) visit(root)
  for (const agent of agents) if (agent !== root && !assigned.has(agent.id)) visit(agent, root)
  for (const agent of agents) if (!position.has(agent.id)) visit(agent, root)
  return { order, position, duties }
}
