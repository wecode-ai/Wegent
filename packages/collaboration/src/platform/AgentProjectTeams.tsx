// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo } from 'react'
import { AgentPageHeader } from '../agent-form/AgentManagementPage'
import styles from '../agent-form/AgentManagementPage.module.css'
import { AgentMarketProjectFilter } from './AgentMarketProjectFilter'
import type { CollaborationLocale } from '../i18n'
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
  const copy = agentMarketMessages[locale]
  const messages = platformMessages[locale]
  const project = useMemo(
    () =>
      projects.find(
        item => item.id === projectId && canAccessCollaborationProjectView(item, 'manage')
      ),
    [projects, projectId]
  )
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
        parentTitle={messages.agents}
        back={copy.backToAgents}
        title={project?.name ?? messages.agents}
        busy={false}
        testId="agent-project-teams-back"
        onBack={onBack}
      />
      <div className={styles.scroll}>
        <div className={`${styles.body} space-y-5`}>
          <AgentMarketProjectFilter
            projects={projects}
            value={project?.id ?? ''}
            locale={locale}
            onChange={id => (id ? onSelect(id) : onBack())}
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
