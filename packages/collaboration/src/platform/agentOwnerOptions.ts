// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationWorkspace } from '../types'
import type { ProjectAgentOwnerOption } from '../project-agent-config/types'
import type { PlatformMessages } from './platformMessages'

export function agentOwnerOptions(
  messages: PlatformMessages,
  ownerOptions?: readonly ProjectAgentOwnerOption[],
  workspaces: CollaborationWorkspace[] = []
) {
  const cloudGroupWorkspaces = workspaces.filter(
    space => space.location === 'cloud' && space.namespace !== 'default'
  )
  return Array.from(
    new Map([
      ['default', { namespace: 'default', label: messages.cloudPersonal }],
      ...cloudGroupWorkspaces.map(
        workspace =>
          [workspace.namespace, { namespace: workspace.namespace, label: workspace.name }] as const
      ),
      ...(ownerOptions ?? [])
        .filter(owner => owner.namespace !== 'default')
        .map(owner => [owner.namespace, owner] as const),
    ]).values()
  )
}
