import { isAssignableProjectAgent, issueAgentChoices, resourceId } from './issueAgentChoices'
import type { CollaborationMember, CollaborationGroup } from '../types'
import type { WorkspaceProjectAgent } from '../ports/SharedWorkspaceApi'
import type { ComposerExternalMentionCandidate } from '../composer/composerAutocompleteInputTypes'
import type { CollaborationTranslate } from '../i18n'

export interface IssueHomeOwner {
  kind: 'user' | 'agent' | 'group'
  id: string
}
export interface IssueHomeOwnerOption extends ComposerExternalMentionCandidate {
  owner: IssueHomeOwner
  displayKind: 'user' | 'agent'
}
export function issueHomeOwners(
  projectId: string,
  members: CollaborationMember[],
  agents: WorkspaceProjectAgent[],
  groups: CollaborationGroup[],
  translate: CollaborationTranslate
): IssueHomeOwnerOption[] {
  const { leaders, standalone } = issueAgentChoices(agents, groups, members)
  const sources = [
    ...members.map((member) => ({
      kind: 'user' as const,
      displayKind: 'user' as const,
      id: String(member.user_id),
      name: member.user_name,
    })),
    ...standalone.filter(isAssignableProjectAgent).map((agent) => ({
      kind: 'agent' as const,
      displayKind: 'agent' as const,
      id: agent.id,
      name: String(agent.displayName || agent.display_name || agent.name),
      wegent: Boolean(resourceId(agent)),
    })),
    ...leaders.map(({ group, name }) => ({
      kind: 'group' as const,
      id: group.id,
      name,
      displayKind: group.leader.kind === 'agent' ? ('agent' as const) : ('user' as const),
    })),
  ]
  return sources.map((source) => {
    const { kind, id, name, displayKind } = source
    return {
      id: `${kind}:${id}`,
      owner: { kind, id },
      displayKind,
      type: kind,
      title: name,
      metaLabel:
        'wegent' in source && source.wegent
          ? translate('todo.agent_teams')
          : translate(`issue_creation.${displayKind}`),
      reference: `[$@${name.replace(/[\[\]\n]/g, '')}](wework-${kind === 'user' ? 'member' : kind}://${encodeURIComponent(projectId)}/${encodeURIComponent(id)})`,
      testId: `collaboration-home-mention-${kind === 'user' ? 'member' : kind}-${id}`,
      searchAliases: [name, id],
    }
  })
}
