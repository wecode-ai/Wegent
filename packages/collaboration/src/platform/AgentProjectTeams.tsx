// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react'
import { AgentPageHeader } from '../agent-form/AgentManagementPage'
import styles from '../agent-form/AgentManagementPage.module.css'
import { SearchableSelect } from '../controls/SearchableSelect'
import { createCollaborationTranslator, type CollaborationLocale } from '../i18n'
import { canAccessCollaborationProjectView } from '../permissions'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { ProjectCollaborationGroups } from '../project-manage/ProjectCollaborationGroups'
import type {
  CollaborationAgent,
  CollaborationMember,
  CollaborationProject,
  CollaborationWorkspace,
} from '../types'
import { agentMarketMessages } from './agentMarketModel'
import { platformMessages } from './platformMessages'
import type { CollaborationPlatformHostAdapter } from './types'

const noMembers: CollaborationMember[] = []
const noAgents: CollaborationAgent[] = []

// Project-scoped teams still own their original assignments and permissions.
// The team editor fetches members and agents only after selecting its scope.
export function AgentProjectTeams({
  api,
  navigationApis,
  projects,
  projectId,
  workspaces,
  locale,
  host,
  onBack,
  onSelect,
  onProjectChanged,
}: {
  api: SharedWorkspaceApi
  navigationApis?: SharedWorkspaceApi[]
  workspaces: CollaborationWorkspace[]
  projects: CollaborationProject[]
  projectId: string
  locale: CollaborationLocale
  host: CollaborationPlatformHostAdapter
  onBack(): void
  onSelect(id: string): void
  onProjectChanged(project: CollaborationProject): void
}) {
  const t = createCollaborationTranslator(locale)
  const copy = agentMarketMessages[locale]
  const messages = platformMessages[locale]
  const choices = useMemo(() => {
    const eligible = projects.filter(project =>
      canAccessCollaborationProjectView(project, 'manage')
    )
    return {
      byId: new Map(eligible.map(project => [project.id, project])),
      options: eligible.map(project => ({
        group: messages.projects,
        value: project.id,
        label: project.name,
        description:
          project.project_store === 'local'
            ? messages.localSource
            : project.workspace_context?.name || messages.cloudSource,
        testId: 'agent-team-project-' + project.id,
      })),
    }
  }, [projects, messages])
  const project = choices.byId.get(projectId)
  const source = navigationApis?.find(
    item =>
      (item.projects.location ?? 'cloud') ===
      (project?.project_store === 'local' ? 'local' : 'cloud')
  )
  const workspace = useMemo(
    () => workspaces.find(item => item.id === project?.workspace_id),
    [workspaces, project?.workspace_id]
  )
  return (
    <section className={styles.page} data-testid="agent-project-teams">
      <AgentPageHeader
        back={copy.backToAgents}
        title={copy.teams}
        busy={false}
        testId="agent-project-teams-back"
        onBack={onBack}
      />
      <div className={styles.scroll}>
        <div className="mx-auto max-w-4xl space-y-5 px-5 py-6 text-sm">
          <SearchableSelect
            testId="agent-team-project"
            accessibleLabel={messages.projects}
            value={project?.id ?? ''}
            options={choices.options}
            onChange={onSelect}
            emptyLabel={t('todo.invite_no_match', '没有匹配的项目')}
            searchTestId="agent-team-project-search"
            groupLimit={30}
            showAllLabel={(_, count) => t('common.more', '更多') + ' (' + count + ')'}
            searchPlaceholder={t('todo.invite_choose_project', '选择项目')}
            density="compact"
            className="max-w-xs"
          />
          {project && (
            <ProjectCollaborationGroups
              key={project.id}
              api={source ?? api}
              locale={locale}
              projectId={project.id}
              onProjectChanged={onProjectChanged}
              workspaceId={project.workspace_id}
              location={project.project_store === 'local' ? 'local' : 'cloud'}
              currentUserId={host.currentUser?.id}
              agents={noAgents}
              members={noMembers}
              canManage={canAccessCollaborationProjectView(project, 'manage')}
              agentConfiguration={host.projectAgentConfiguration}
              agentResourceContext={{
                name: workspace?.name ?? project.name,
                namespace: workspace?.namespace ?? 'default',
              }}
            />
          )}
        </div>
      </div>
    </section>
  )
}
