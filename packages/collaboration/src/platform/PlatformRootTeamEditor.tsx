import { platformMessages } from './platformMessages'
import { DialogSurface } from '../controls/DialogSurface'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useSyncExternalStore } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { X } from 'lucide-react'
import { templateMessages } from '../templates/messages'
import { applyWorkspaceTemplate } from '../templates/workspaceConfiguration'
import { readTemplateAgents, templateModelTargets } from '../templates/agents'
import { PartialTemplateApplyError } from '../templates/apply'
import type { CollaborationLocale } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationWorkspace, CollaborationGroup, CollaborationOwnedAgent } from '../types'
import type { CollaborationPlatformHostAdapter } from './types'
import { collaborationGroupAgentId, loadTeamParticipants } from './agentTeamRoles'
import {
  WorkspaceCollaborationGroupsConfiguration,
  type WorkspaceResourceCommands,
} from './WorkspaceResourceConfiguration'

export function createTeamParticipants(
  api: SharedWorkspaceApi,
  workspaceId: string,
  userId?: number
) {
  return {
    ...createAsyncResource(workspaceId, () => loadTeamParticipants(api, workspaceId), {
      refreshOnSubscribe: true,
    }),
    api,
    userId,
  }
}

type TeamParticipants = ReturnType<typeof createTeamParticipants>

function createEditorSession(resource: TeamParticipants) {
  // The parent can still be subscribed after this dialog closes.
  let open = false
  let createdGroups = false
  return {
    ...resource,
    subscribe(listener: () => void) {
      open = true
      const detach = resource.subscribe(listener)
      return () => {
        open = false
        detach()
      }
    },
    isOpen: () => open,
    recordCreatedGroup() {
      createdGroups = true
    },
    takeCreatedGroups() {
      const pending = createdGroups
      createdGroups = false
      return pending
    },
  }
}

export function RootTeamEditor({
  api,
  host,
  workspace,
  groups,
  locale,
  onClose,
  onCreated,
  onAgentAdded,
  groupId,
  teamLeader,
  participantSource,
}: {
  api: SharedWorkspaceApi
  host: CollaborationPlatformHostAdapter
  workspace: CollaborationWorkspace
  groups: CollaborationGroup[]
  locale: CollaborationLocale
  onClose(): void
  onCreated(): Promise<void>
  onAgentAdded?(): Promise<void>
  groupId?: string
  teamLeader?: CollaborationOwnedAgent
  participantSource?: TeamParticipants
}) {
  const userId = host.currentUser?.id
  const participants = useMemo(() => {
    const shared =
      participantSource?.api === api &&
      participantSource.key === workspace.id &&
      participantSource.userId === userId
    return createEditorSession(
      shared ? participantSource : createTeamParticipants(api, workspace.id, userId)
    )
  }, [api, workspace.id, userId, participantSource])
  const participantSnapshot = useSyncExternalStore(
    participants.subscribe,
    participants.getSnapshot,
    participants.getSnapshot
  )
  const members = participantSnapshot.data?.members ?? []
  const agents = participantSnapshot.data?.agents ?? []
  const loading = !participantSnapshot.settled
  const messages = platformMessages[locale]
  const leader = teamLeader
  const leaderId = leader && collaborationGroupAgentId(leader)
  // Only the workspace roster can authorize a lead. A market entry can be
  // visible even when the selected workspace has no grant for that agent.
  const leaderAvailable = useMemo(
    () => !leaderId || agents.some(agent => collaborationGroupAgentId(agent) === leaderId),
    [agents, leaderId]
  )
  const error =
    participantSnapshot.status === 'error'
      ? messages.teamParticipantsLoadFailed
      : !loading &&
          leader &&
          (!leaderAvailable || workspace.location !== (leader.location ?? 'cloud'))
        ? messages.teamLeaderUnavailable.replace('{{name}}', () => leader.name)
        : null
  const commands = useMemo<WorkspaceResourceCommands>(() => {
    if (!api.workspaces) {
      throw new Error('Workspace API is unavailable')
    }
    return {
      transferOwnership: api.workspaces.transferOwnership
        ? async (userId, version) => {
            await api.workspaces!.transferOwnership!(workspace.id, {
              userId,
              version,
            })
            if (!participants.hasSubscribers()) return
            await onCreated()
            if (participants.isOpen()) onClose()
          }
        : undefined,
      searchUsers: query => api.members.searchUsers(query),
      addMember: (userId, role) => api.workspaces!.addMember(workspace.id, { userId, role }),
      updateMember: (userId, inputRole) =>
        api.workspaces!.updateMember(workspace.id, userId, {
          role: inputRole,
        }),
      removeMember: userId => api.workspaces!.removeMember(workspace.id, userId),
      listTemplateEnvironments: () => api.workspaces!.listExecutionEnvironments(workspace.id),
      async loadTemplateAgents(group) {
        const agents = await api.workspaces!.listAgents(workspace.id, {
          forceRefresh: true,
        })
        return readTemplateAgents(
          agents,
          [group],
          host.projectAgentConfiguration?.readTemplateAgent
        )
      },
      async createTemplateGroups(document, drafts, resolveRouting) {
        const refreshBindings = () => {
          if (
            !participants.hasSubscribers() ||
            !document.spec.resources.collaboration.agents?.length ||
            !templateModelTargets(document, drafts).size
          )
            return
          void onAgentAdded?.()
          if (participantSource) void participants.reload()
        }
        const created = await applyWorkspaceTemplate(
          api,
          workspace,
          document,
          drafts,
          host.projectAgentConfiguration,
          templateMessages[locale].partial,
          () => {
            participants.recordCreatedGroup()
          },
          templateMessages[locale].unsupportedPolicy,
          locale,
          resolveRouting
        ).catch(error => {
          if (error instanceof PartialTemplateApplyError) refreshBindings()
          throw error
        })
        refreshBindings()
        return created
      },
      async createCollaborationGroup(input) {
        const created = await api.workspaces!.createCollaborationGroup(workspace.id, input)
        participants.recordCreatedGroup()
        return created
      },
      async updateCollaborationGroup(groupId, input) {
        const updated = await api.workspaces!.updateCollaborationGroup(workspace.id, groupId, input)
        if (!participants.hasSubscribers()) return updated
        await onCreated()
        if (participants.isOpen()) onClose()
        return updated
      },
      async removeCollaborationGroup(groupId) {
        await api.workspaces!.removeCollaborationGroup(workspace.id, groupId)
        if (!participants.hasSubscribers()) return
        await onCreated()
        if (participants.isOpen()) onClose()
      },
    }
  }, [
    participants,
    api,
    workspace,
    host.projectAgentConfiguration,
    locale,
    onClose,
    onCreated,
    onAgentAdded,
    participantSource,
  ])

  if (loading || error) {
    return (
      <div className="collaboration-dialog-backdrop" role="presentation">
        <DialogSurface
          onClose={onClose}
          render={
            <section
              className="collaboration-resource-dialog"
              aria-labelledby="root-team-editor-status-title"
            />
          }
        >
          <header>
            <div>
              <h2 id="root-team-editor-status-title">
                {groupId ? messages.teams : messages.createTeam}
              </h2>
              <p role={error ? 'alert' : 'status'} data-testid="collaboration-team-editor-status">
                {error ??
                  (locale === 'zh-CN'
                    ? '正在加载分组成员与智能体…'
                    : 'Loading workspace members and agents…')}
              </p>
            </div>
            <ControlButton
              variant="unstyled"
              type="button"
              aria-label={locale === 'zh-CN' ? '关闭' : 'Close'}
              data-testid="collaboration-team-editor-status-close"
              onClick={onClose}
            >
              <X aria-hidden="true" />
            </ControlButton>
          </header>
        </DialogSurface>
      </div>
    )
  }

  const form = (
    <WorkspaceCollaborationGroupsConfiguration
      agentConfiguration={host.projectAgentConfiguration}
      workspace={workspace}
      groups={groups}
      members={members}
      agents={agents}
      locale={locale}
      currentUserId={host.currentUser?.id}
      includeCurrentUserByDefault={!leader}
      initialLeaderAgentId={leaderId}
      commands={commands}
      agentActions={{
        ...(workspace.location === 'cloud' && host.projectAgentConfiguration?.renderAgentCreator
          ? {
              renderCreator: ({ onClose, onCreated }) =>
                host.projectAgentConfiguration!.renderAgentCreator!({
                  namespace: workspace.namespace,
                  workspaceName: workspace.name,
                  onClose,
                  onCreated: async resource => {
                    const created = await api.workspaces!.addAgent(workspace.id, {
                      teamId: resource.teamId,
                    })
                    if (!participants.hasSubscribers()) return
                    void onAgentAdded?.()
                    const nextAgents = await api.workspaces!.listAgents(workspace.id)
                    if (!participants.hasSubscribers()) return
                    participants.update(current =>
                      current ? { ...current, agents: nextAgents } : current
                    )
                    if (participants.isOpen()) await onCreated(created)
                  },
                }),
            }
          : {}),
      }}
      initialCreateOpen={!groupId}
      initialSelectedGroupId={groupId}
      onDetailClose={onClose}
      detailPresentation={groupId ? 'dialog' : 'page'}
      showGroupCollection={Boolean(groupId)}
      onCreateOpenChange={open => {
        if (!groupId && !open) {
          onClose()
          if (participants.takeCreatedGroups()) {
            void onCreated()
          }
        }
      }}
    />
  )
  return groupId ? (
    <div className="collaboration-resource-dialog-backdrop">
      <DialogSurface
        onClose={onClose}
        render={
          <section
            className="collaboration-resource-dialog collaboration-team-settings-dialog"
            aria-label={leader?.name ?? messages.teams}
            data-testid="collaboration-team-settings-dialog"
          />
        }
      >
        <header className="collaboration-team-settings-header">
          <div>
            <h2>{leader?.name ?? messages.teams}</h2>
            <p>
              {locale === 'zh-CN'
                ? '编辑基本信息、成员分工和协作方式'
                : 'Edit assignments, participants, and collaboration rules'}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            aria-label={locale === 'zh-CN' ? '关闭' : 'Close'}
            data-testid="collaboration-team-settings-close"
            onClick={onClose}
          >
            ×
          </ControlButton>
        </header>
        {form}
      </DialogSurface>
    </div>
  ) : (
    form
  )
}
