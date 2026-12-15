// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Bot, UserRound } from 'lucide-react'
import { useMemo, useSyncExternalStore } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button } from '../markdown/Button'
import { teamRoles } from '../platform/agentTeamRoles'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationGroup } from '../types'
import type { ProjectAgentConfigurationRecord } from './model'

export function useProjectAgentTeams(
  api: SharedWorkspaceApi,
  projectId: string,
  enabled: boolean,
  agents: ProjectAgentConfigurationRecord[]
) {
  const resource = useMemo(
    () =>
      createAsyncResource(
        'project-roster-teams:' + projectId,
        async () => (await api.projects.listCollaborationGroups?.(projectId)) ?? [],
        { refreshOnSubscribe: true }
      ),
    [api, projectId]
  )
  const snapshot = useSyncExternalStore(
    enabled ? resource.subscribe : subscribeIdleResource,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const directory = useMemo(() => {
    const byAgent = new Map<string, CollaborationGroup[]>()
    const people = new Map<string, ProjectAgentConfigurationRecord>()
    const other: CollaborationGroup[] = []
    if (enabled && snapshot.data?.length) {
      for (const agent of agents) {
        if (agent.wegentTeamId != null) people.set(String(agent.wegentTeamId), agent)
      }
      for (const agent of agents) people.set(agent.id, agent)
      for (const team of snapshot.data) {
        const lead = team.leader.kind === 'agent' && people.get(team.leader.id)
        if (!lead) {
          other.push(team)
          continue
        }
        const entries = byAgent.get(lead.id) ?? []
        entries.push(team)
        byAgent.set(lead.id, entries)
      }
    }
    return { byAgent, people, other }
  }, [enabled, snapshot.data, agents])
  return { ...directory, failed: enabled && snapshot.status === 'error', reload: resource.reload }
}

export function ProjectAgentTeams({
  teams,
  people,
  openTeam,
  translate,
}: {
  teams: CollaborationGroup[]
  people: ReadonlyMap<string, ProjectAgentConfigurationRecord>
  openTeam(id: string): void
  translate: CollaborationTranslate
}) {
  return teams.map(team => {
    const roles = teamRoles(team, new Map(), '')
    return (
      <section
        key={team.id}
        data-testid={`project-agent-team-${team.id}`}
        className="mb-3 ml-6 border-l border-border pl-4"
      >
        <header className="flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 break-words text-sm font-medium">
            {team.name}
            {team.leader.kind === 'human' && team.leader.name && (
              <span className="ml-2 text-xs font-normal text-text-secondary">
                {team.leader.name}
              </span>
            )}
          </span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid={`project-agent-team-settings-${team.id}`}
            onClick={() => openTeam(team.id)}
          >
            {translate('todo.project_team_settings', '协作设置')}
          </Button>
        </header>
        {roles.size > 0 && (
          <ul className="mt-1 space-y-1">
            {[...roles.values()].map(role => {
              const member = role.assignee
              const human = member?.kind === 'human'
              const Icon = human ? UserRound : Bot
              const name = !member
                ? translate('todo.project_team_unfilled', '待指定')
                : human
                  ? member.name || translate('todo.project_member', '成员')
                  : people.get(member.id)?.displayName ||
                    member.name ||
                    translate('todo.target_agent', '智能体')
              return (
                <li
                  key={role.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-2 py-1 text-sm"
                >
                  <Icon aria-hidden="true" className="size-4 text-text-secondary" />
                  <span className="break-words">
                    {role.name && role.name !== name ? role.name + ' · ' : ''}
                    {name}
                  </span>
                  <span className="break-words text-xs text-text-secondary">
                    {role.description}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </section>
    )
  })
}
