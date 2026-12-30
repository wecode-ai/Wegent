// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { projectAgentIndex, resourceId } from '../platform/issueAgentChoices'
import type { CollaborationAgent, CollaborationGroup } from '../types'

/** Resource reads and portable role keys must resolve the same roster entry. */
export function selectTemplateAgents<T extends CollaborationAgent & { owner_type?: unknown }>(
  agents: T[],
  groups: CollaborationGroup[]
) {
  const index = projectAgentIndex(agents)
  function resolve(group: CollaborationGroup, id: string) {
    if (group.owner_type === 'workspace') {
      // Native workspace resources may have only their own ID, without a Team.
      const resource = index.byId.get(id)
      if (resource?.owner_type === 'workspace' && !resourceId(resource)) return resource
    }
    return index.resolve(id, group.owner_type)
  }
  const used = new Set<T>()
  let missing = false
  for (const group of groups) {
    for (const member of [group.leader, ...group.members]) {
      if (member.kind !== 'agent') continue
      const agent = resolve(group, member.id)
      if (agent) used.add(agent)
      else missing = true
    }
  }
  return { selected: agents.filter(agent => used.has(agent)), resolve, missing }
}
