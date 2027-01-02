// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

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
                        host.navigate({ projectId: project.id, issueId, view: 'board' })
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
                    onOpenAutomation={
                      host.capabilities.automation && api.automations
                        ? () => navigateToSettings('automatic-processing')
                        : undefined
                    }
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
