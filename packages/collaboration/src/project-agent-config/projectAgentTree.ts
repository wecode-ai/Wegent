// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationGroup } from '../types'
import { projectAgentIndex } from '../platform/issueAgentChoices'
import type { ProjectAgentConfigurationRecord as Agent } from './model'

type Roster = Pick<CollaborationGroup, 'leader' | 'members'> &
  Partial<Pick<CollaborationGroup, 'owner_type'>>

export function projectAgentTree(
  agents: readonly Agent[],
  groups: readonly Roster[],
  leaderId?: string | null
) {
  const { resolve } = projectAgentIndex(agents)
  const root = leaderId ? resolve(leaderId) : undefined
  const children = new Map<string, Agent[]>()
  const assigned = new Set<string>()
  for (const { leader, members, owner_type } of groups) {
    if (leader.kind !== 'agent') continue
    const parent = resolve(leader.id, owner_type)
    if (!parent) continue
    for (const member of members) {
      if (member.kind !== 'agent') continue
      const child = resolve(member.id, owner_type)
      if (!child || child === root || child === parent || assigned.has(child.id)) continue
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
  return { order, position }
}
