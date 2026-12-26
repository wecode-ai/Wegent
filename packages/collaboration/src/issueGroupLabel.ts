// SPDX-License-Identifier: Apache-2.0

import type { CollaborationIssue } from './types'

type GroupOwner = Partial<
  Pick<
    CollaborationIssue,
    | 'assignee_group_id'
    | 'assignee_group_name'
    | 'assignee_agent_id'
    | 'assignee_agent_name'
    | 'assignee_name'
    | 'assignee_team_name'
  >
>

/** The group remains the editable owner while members take turns on the Issue. */
export function issueGroupLabel(
  item: GroupOwner,
  options: { leader?: string; group?: string; agent?: string } = {},
): string | null {
  if (!item.assignee_group_id) return null
  const group = item.assignee_group_name || options.group || item.assignee_group_id
  const member = item.assignee_agent_id
    ? item.assignee_agent_name || options.agent
    : item.assignee_name || item.assignee_team_name
  const leader = options.leader
  const owner = leader && leader !== group ? group + ' · ' + leader : group
  return member && member !== leader && member !== group
    ? owner + (leader ? ' → ' : ' · ') + member
    : owner
}
