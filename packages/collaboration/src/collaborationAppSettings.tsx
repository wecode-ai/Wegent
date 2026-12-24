// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { canManageBackendSources } from './data-sources/types'
import { lazy, Suspense } from 'react'
import { canManageSources } from './project-integrations/contract'
import type {
  collaborationMessages,
  createCollaborationTranslator,
  CollaborationLocale,
} from './i18n'
import type {
  CollaborationProject,
  CollaborationHostAdapter,
  ProjectSettingsSectionId,
} from './types'
import type { SharedWorkspaceApi } from './ports/SharedWorkspaceApi'
import type { CollaborationWorkspaceController } from './workspace-controller'
import { CollaborationSettings } from './CollaborationSettings'
import { ProjectTemplateSettings } from './templates/ProjectTemplateSettings'
import type { useCollaborationTemplateStore } from './templates/context'
import { templateMessages } from './templates/messages'
import {
  createProjectParticipantSections,
  projectAiSettingsGroup,
  ProjectAutomaticProcessing,
  ProjectExecutionEnvironments,
  ProjectSettingsShell,
} from './project-manage'

const ProjectConnections = lazy(() => import('./project-connections/ProjectConnections'))
const DataSources = lazy(() => import('./data-sources/DataSources'))
const IntegrationSettings = lazy(() => import('./project-integrations/IntegrationSettings'))

interface SettingsInput {
  api: SharedWorkspaceApi
  project: CollaborationProject
  host: CollaborationHostAdapter
  locale: CollaborationLocale
  messages: (typeof collaborationMessages)[keyof typeof collaborationMessages]
  translate: ReturnType<typeof createCollaborationTranslator>
  templateStore: ReturnType<typeof useCollaborationTemplateStore>
  members: CollaborationWorkspaceController['state']['members']
  agents: CollaborationWorkspaceController['state']['agents']
  commands: CollaborationWorkspaceController['commands']
  settingsSectionId: ProjectSettingsSectionId
  setSettingsSectionId(section: ProjectSettingsSectionId): void
}

export function renderCollaborationAppSettings({
  api,
  project,
  host,
  locale,
  messages,
  translate,
  templateStore,
  members,
  agents,
  commands,
  settingsSectionId,
  setSettingsSectionId,
}: SettingsInput) {
  const automations = host.capabilities.automation ? api.automations : undefined
  function navigateToSettings(id: string) {
    const section = id as ProjectSettingsSectionId
    setSettingsSectionId(section)
    host.navigate({
      projectId: project.id,
      issueId: null,
      view: 'manage',
      projectSettingsSection: section,
    })
  }
  return (
    <ProjectSettingsShell
      pageRenderer={host.settingsPages}
      scopeKey={`${project.project_store}:${project.id}`}
      ariaLabel={messages.settings}
      onSectionChange={navigateToSettings}
      selectedSectionId={settingsSectionId}
      sections={[
        {
          id: 'project',
          label: messages.projectConfiguration,
          testId: 'collaboration-project-settings-project',
          content: (
            <CollaborationSettings
              api={api}
              key={project.id}
              project={project}
              onChange={commands.replaceProject}
              onError={() => commands.reportError(messages.saveFailed)}
              translate={translate}
              section="overview"
            />
          ),
        },
        ...(api.dataSources && canManageBackendSources(project)
          ? [
              {
                id: 'data-sources',
                testId: 'collaboration-project-settings-data-sources',
                label: locale === 'en' ? 'Data sources' : '数据源',
                content: (
                  <Suspense fallback={null}>
                    <DataSources
                      key={project.id}
                      projectId={String(project.id)}
                      request={api.dataSources}
                      loadRules={
                        automations ? () => automations.list(String(project.id)) : undefined
                      }
                      zh={locale !== 'en'}
                    />
                  </Suspense>
                ),
              },
            ]
          : []),
        ...(api.projectConnections && api.connectionDirectory && canManageBackendSources(project)
          ? [
              {
                id: 'connections',
                testId: 'collaboration-project-settings-connections',
                label: locale === 'en' ? 'Connections' : '连接',
                content: (
                  <Suspense fallback={null}>
                    <ProjectConnections
                      key={String(project.id)}
                      projectId={String(project.id)}
                      manage={api.projectConnections}
                      directory={api.connectionDirectory}
                      zh={locale !== 'en'}
                    />
                  </Suspense>
                ),
              },
            ]
          : []),
        ...(host.integrationDevice && canManageSources(project)
          ? [
              {
                id: 'integrations',
                testId: 'collaboration-project-settings-integrations',
                label: locale === 'en' ? 'System integrations' : '系统接入',
                content: (
                  <Suspense fallback={null}>
                    <IntegrationSettings
                      load={host.integrationDevice}
                      api={api}
                      project={project}
                      locale={locale}
                      changed={commands.mergeIssues}
                      openIssue={issueId =>
                        host.navigate({
                          projectId: project.id,
                          issueId,
                          view: 'board',
                        })
                      }
                    />
                  </Suspense>
                ),
              },
            ]
          : []),
        ...(host.workbenchSettings
          ? [
              {
                id: 'workbenches',
                testId: 'collaboration-project-settings-workbenches',
                ...host.workbenchSettings,
              },
            ]
          : []),
        ...createProjectParticipantSections({
          translate: translate,
          membersContent: (
            <CollaborationSettings
              api={api}
              embedded
              project={project}
              onChange={commands.replaceProject}
              onError={() => commands.reportError(messages.saveFailed)}
              translate={translate}
              section="members"
            />
          ),
          agentsContent: (
            <CollaborationSettings
              agentConfigurationHost={host.projectAgentConfiguration}
              agentResourceContext={host.projectAgentResourceContext}
              api={api}
              embedded
              project={project}
              onChange={commands.replaceProject}
              onError={() => commands.reportError(messages.saveFailed)}
              onAgentsChange={agents => void commands.refreshProjectAgents(project.id, agents)}
              translate={translate}
              section="agents"
            />
          ),
          testIdPrefix: 'collaboration-project-settings',
        }),
        {
          id: 'environments',
          group: projectAiSettingsGroup(translate),
          label: messages.projectEnvironments,
          testId: 'collaboration-project-settings-environments',
          content: (
            <ProjectExecutionEnvironments
              onOpenMembers={() => navigateToSettings('members')}
              api={api}
              onManageDevices={
                host.manageResource ? () => host.manageResource?.('environments') : undefined
              }
              onProjectChange={commands.replaceProject}
              project={project}
              translate={translate}
            />
          ),
        },
        ...(host.capabilities.automation && api.automations
          ? [
              {
                id: 'automatic-processing',
                label: messages.automaticProcessing,
                testId: 'collaboration-project-settings-automatic-processing',
                content: (
                  <ProjectAutomaticProcessing
                    onProjectChange={commands.replaceProject}
                    api={api}
                    project={project}
                    members={members}
                    agents={agents}
                    locale={locale}
                    translate={translate}
                  />
                ),
              },
            ]
          : []),
        ...(templateStore
          ? [
              {
                id: 'configuration-sharing',
                label: templateMessages[locale].configuration,
                testId: 'collaboration-project-settings-sharing',
                content: (
                  <ProjectTemplateSettings
                    agentConfiguration={host.projectAgentConfiguration}
                    key={project.id}
                    onChange={commands.replaceProject}
                    api={api}
                    project={project}
                    locale={locale}
                    currentUserId={templateStore.library.ownerId}
                    canManage={
                      project.access_role === 'Owner' || project.access_role === 'Maintainer'
                    }
                  />
                ),
              },
            ]
          : []),
      ]}
    />
  )
}
