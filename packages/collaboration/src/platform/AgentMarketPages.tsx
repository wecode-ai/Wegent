// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementPageVisible } from './AgreementCenter'
import type { ReactNode } from 'react'
import type { CollaborationOwnedAgent, CollaborationProject } from '../types'
import type { CollaborationLocale } from '../i18n'
import type { CollaborationDomain } from './types'
import type { CollaborationPlatformAppProps } from './platformAppTypes'
import type { useCollaborationPlatformController } from './useCollaborationPlatformController'
import type { usePlatformCreationState } from './usePlatformCreationState'
import { rootLocation } from './CollaborationPrimaryNavigation'
import { AgentProjectTeams } from './AgentProjectTeams'
import { InviteAgentToProject } from './InviteAgentToProject'
import { editRootAgent, PlatformAgentForm, type RootAgentForm } from './PlatformAgentForm'

type Props = Pick<CollaborationPlatformAppProps, 'api' | 'host' | 'navigationApis'> &
  Pick<ReturnType<typeof useCollaborationPlatformController>, 'state' | 'commands'> & {
    locale: CollaborationLocale
    collaborationDomain: CollaborationDomain
    creation: ReturnType<typeof usePlatformCreationState>['creation']
    teamProjectId?: string
    rootAgentForm: RootAgentForm | null
    invitedAgent: CollaborationOwnedAgent | null
    setRootAgentForm(form: RootAgentForm | null): void
    setInvitedAgent(agent: CollaborationOwnedAgent | null): void
    openProject(project: CollaborationProject): void
    children: ReactNode
  }

export function AgentMarketPages({
  api,
  host,
  state,
  commands,
  teamProjectId,
  navigationApis,
  locale,
  collaborationDomain,
  creation,
  rootAgentForm,
  invitedAgent,
  setRootAgentForm,
  setInvitedAgent,
  openProject,
  children,
}: Props) {
  if (teamProjectId !== undefined)
    return (
      <AgentProjectTeams
        api={api}
        navigationApis={navigationApis}
        locale={locale}
        host={host}
        projects={state.navigationProjects}
        workspaces={state.workspaces}
        projectId={teamProjectId}
        onProjectChanged={commands.registerProject}
        onBack={() => host.navigate(rootLocation(collaborationDomain, 'agents'))}
        onSelect={id =>
          host.navigate({
            ...rootLocation(collaborationDomain, 'agents'),
            agentTeamProjectId: id,
          })
        }
      />
    )
  return (
    <>
      <div className="h-full min-h-0" hidden={Boolean(rootAgentForm || invitedAgent)}>
        <AgreementPageVisible.Provider value={!rootAgentForm && !invitedAgent}>
          {children}
        </AgreementPageVisible.Provider>
      </div>
      {rootAgentForm && (
        <div className="h-full min-h-0" hidden={Boolean(invitedAgent)}>
          <AgreementPageVisible.Provider value={!invitedAgent}>
            <PlatformAgentForm
              form={rootAgentForm}
              api={api}
              locale={locale}
              workspaces={state.workspaces}
              host={host}
              onEdit={agent => setRootAgentForm(editRootAgent(agent, host))}
              onRefresh={commands.reload}
              onInvite={setInvitedAgent}
              isCurrent={creation.isAccountCurrent}
              onClose={() => setRootAgentForm(null)}
              onSaved={async () => {
                if (!creation.isAccountCurrent()) return
                setRootAgentForm(null)
                await creation.resourceSaved(rootAgentForm.mode === 'create')
              }}
            />
          </AgreementPageVisible.Provider>
        </div>
      )}
      {invitedAgent && (
        <InviteAgentToProject
          api={api}
          agent={invitedAgent}
          currentUserId={host.currentUser?.id}
          projects={state.navigationProjects}
          projectsStatus={state.projectLists[invitedAgent.location ?? 'cloud'] ?? 'ready'}
          onRetry={() => commands.retryProjects(invitedAgent.location ?? 'cloud')}
          locale={locale}
          onClose={() => setInvitedAgent(null)}
          onConfigure={
            !rootAgentForm && host.projectAgentConfiguration && api.resources?.agentAccess
              ? project => {
                  if (!creation.isAccountCurrent()) return
                  setInvitedAgent(null)
                  setRootAgentForm({
                    ...editRootAgent(invitedAgent, host),
                    invitedProject: { id: project.id, name: project.name },
                  })
                }
              : undefined
          }
          onInvited={project => {
            if (!creation.isAccountCurrent()) return
            setInvitedAgent(null)
            if (!rootAgentForm) openProject(project)
          }}
        />
      )}
    </>
  )
}
