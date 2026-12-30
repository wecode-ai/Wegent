// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationOwnedAgent, CollaborationProject } from '../types'
import { isSelectableAgentResource } from './model'

type Destination = Pick<
  CollaborationProject,
  'project_store' | 'workspace_id' | 'workspace_access_role'
>

export function agentOwnership(agent: CollaborationOwnedAgent, currentUserId?: number) {
  const personal =
    agent.owner_type === 'user' &&
    (currentUserId == null || agent.owner_id === String(currentUserId))
  const shared =
    agent.shared === true ||
    (agent.location !== 'local' &&
      !personal &&
      (agent.owner_type === 'user' || agent.can_edit === false))
  return { personal, shared }
}

export function canShareWithProject(role: Destination['workspace_access_role']) {
  return role !== null && role !== 'Viewer'
}

// Project management is checked by the caller. A personal grant never authorizes
// re-sharing. An existing workspace binding only applies inside its own workspace.
export function canRequestAgreement(agent: CollaborationOwnedAgent) {
  return (
    agent.location !== 'local' &&
    agent.canDelegate === true &&
    agent.shared === true &&
    !!agent.team_id &&
    isSelectableAgentResource(agent)
  )
}
export function canInviteAgent(
  agent: CollaborationOwnedAgent,
  project: Destination,
  alreadyShared: boolean,
  currentUserId?: number
) {
  if (!isSelectableAgentResource(agent)) return false
  if (project.project_store === 'local') {
    return agent.location === 'local' && Boolean(agent.project_binding_input)
  }
  if (
    agent.location === 'local' ||
    !project.workspace_id ||
    !Number.isSafeInteger(agent.team_id) ||
    Number(agent.team_id) <= 0
  )
    return false
  return (
    alreadyShared ||
    (!agentOwnership(agent, currentUserId).shared &&
      canShareWithProject(project.workspace_access_role))
  )
}
