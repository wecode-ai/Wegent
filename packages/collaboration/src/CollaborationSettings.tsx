import { useDialogRequests } from './controls/useDialogRequests'
import { ActionMenu } from './controls/ActionMenu'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useMemo, type ComponentType } from 'react'
import { Check, GitBranch, LockKeyhole, Pencil, Search, Trash2, X } from 'lucide-react'

import type { CollaborationTranslate } from './i18n'
import type { SharedWorkspaceApi } from './ports/SharedWorkspaceApi'
import {
  ProjectAgentConfiguration,
  type ProjectAgentConfigurationHost,
} from './project-agent-config'
import {
  createSharedWorkspaceProjectManageApi,
  ProjectManageView,
  type ProjectManageHost,
} from './project-manage'
import type { CollaborationAgent, CollaborationProject } from './types'
import { Tooltip } from './controls/Tooltip'

interface CollaborationSettingsProps {
  api: SharedWorkspaceApi
  project: CollaborationProject
  onChange(project: CollaborationProject): void
  onError(): void
  onAgentsChange?(agents?: CollaborationAgent[]): void
  agentConfigurationHost?: ProjectAgentConfigurationHost
  agentResourceContext?: {
    name: string
    namespace: string
  }
  embedded?: boolean
  translate: CollaborationTranslate
  section?: 'overview' | 'members' | 'agents' | 'board'
  quickAddRequest?: {
    id: number
    target: 'members' | 'agents'
  }
  onQuickAddRequestConsumed?(requestId: number): void
}

const manageIcons: ProjectManageHost['icons'] = {
  Check,
  GitBranch,
  LockKeyhole,
  Pencil,
  Search,
  Trash2,
  X,
}

export function CollaborationSettings({
  api,
  project,
  onChange,
  onError,
  onAgentsChange,
  agentConfigurationHost,
  agentResourceContext,
  embedded = false,
  translate,
  section = 'overview',
  quickAddRequest,
  onQuickAddRequestConsumed,
}: CollaborationSettingsProps) {
  const { confirm: requestConfirmation, dialogs: requestDialogs } = useDialogRequests(
    (key, fallback) => translate(key, fallback)
  )

  const manageApi = useMemo(() => createSharedWorkspaceProjectManageApi(api), [api])

  const host = useMemo<ProjectManageHost>(
    () => ({
      icons: manageIcons,
      translate,
      confirm: message => requestConfirmation(message),
      trackCompleted: () => undefined,
      trackFailed: onError,
      renderTooltip: ({ label, children }) => (
        <Tooltip label={label ?? ''} onlyWhenTruncated="not-full">
          <span>{children}</span>
        </Tooltip>
      ),
      renderActionMenu: ({ ariaLabel, testId, triggerClassName, density, items }) => (
        <ActionMenu
          ariaLabel={ariaLabel}
          testId={testId}
          density={density}
          triggerClassName={triggerClassName}
          items={items.map(item => ({
            ...item,
            icon: item.icon as ComponentType<{ className?: string }>,
          }))}
        />
      ),
    }),
    [onError, translate, requestConfirmation]
  )

  return (
    <>
      {' '}
      {requestDialogs}{' '}
      <ProjectManageView
        api={manageApi}
        embedded={embedded}
        host={host}
        project={project}
        section={section}
        onProjectUpdated={onChange}
        openMembersRequestId={
          section === 'members' && quickAddRequest?.target === 'members'
            ? quickAddRequest.id
            : undefined
        }
        onOpenMembersRequestConsumed={onQuickAddRequestConsumed}
        renderProviderSettings={() => (
          <ProjectAgentConfiguration
            api={api}
            host={agentConfigurationHost}
            project={project}
            resourceContext={agentResourceContext}
            onError={onError}
            onProjectChanged={onChange}
            onAgentsChange={onAgentsChange}
            openComposerRequestId={
              section === 'agents' && quickAddRequest?.target === 'agents'
                ? quickAddRequest.id
                : undefined
            }
            onOpenComposerRequestConsumed={onQuickAddRequestConsumed}
            translate={translate}
          />
        )}
      />{' '}
    </>
  )
}
