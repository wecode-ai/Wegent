// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationGroup } from '../types'
import type { ProjectAgentConfigurationRecord as Agent } from './model'

type Roster = Pick<CollaborationGroup, 'leader' | 'members'>

export function projectAgentTree(
  agents: readonly Agent[],
  groups: readonly Roster[],
  leaderId?: string | null
) {
  const byResource = new Map<string, Agent>()
  for (const agent of agents) {
    if (agent.wegentTeamId != null) byResource.set(String(agent.wegentTeamId), agent)
  }
  // A project roster may reference a binding directly. Prefer its exact id.
  for (const agent of agents) byResource.set(agent.id, agent)
  const root = leaderId ? byResource.get(leaderId) : undefined
  const children = new Map<string, Agent[]>()
  const assigned = new Set<string>()
  for (const { leader, members } of groups) {
    if (leader.kind !== 'agent') continue
    const parent = byResource.get(leader.id)
    if (!parent) continue
    for (const member of members) {
      if (member.kind !== 'agent') continue
      const child = byResource.get(member.id)
      if (!child || child === root || child === parent || assigned.has(child.id)) continue
      assigned.add(child.id)
      const list = children.get(parent.id)
      if (list) list.push(child)
      else children.set(parent.id, [child])
    }
  }

  // Older rosters may contain cycles. Visit each authorized project row exactly once.
  const order: Agent[] = []
  const position = new Map<string, { depth: number; parent?: Agent }>()
  const visit = (first: Agent, parent?: Agent) => {
    const stack: { agent: Agent; depth: number; parent?: Agent }[] = [
      { agent: first, depth: parent ? 1 : 0, parent },
    ]
    while (stack.length) {
      const { agent, depth, parent } = stack.pop()!
      if (position.has(agent.id)) continue
      position.set(agent.id, { depth, parent })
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
