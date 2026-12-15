// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState } from 'react'
import { AgentInvitationPage } from '../project-agent-config/AgentInvitationPage'
import { InvitationPicker } from '../project-agent-config/ProjectAgentPicker'
import { canInviteAgent } from '../project-agent-config/agentInvitation'
import { requestFailureMessage } from '../controls/requestFailure'
import { createCollaborationTranslator, type CollaborationLocale } from '../i18n'
import { canAccessCollaborationProjectView } from '../permissions'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { createResourceAgentBindingInput } from '../project-agent-config/model'
import type { CollaborationOwnedAgent, CollaborationProject } from '../types'
import { personalIssueMessages } from './personalIssueMessages'
import type { ProjectListStatus } from './platformNavigationCollections'

const labels = {
  'zh-CN': {
    share: '邀请后，该项目所在分组也可以使用这个智能体。',
    failed: '邀请失败，请检查项目权限和智能体是否已加入。',
  },
  en: {
    share: 'This also makes the Agent available to the project’s workspace.',
    failed: 'Check project permissions and whether the Agent has already joined.',
  },
}

export function InviteAgentToProject({
  api,
  agent,
  currentUserId,
  projects,
  projectsStatus,
  onRetry,
  locale,
  onClose,
  onInvited,
}: {
  api: SharedWorkspaceApi
  agent: CollaborationOwnedAgent
  currentUserId?: number
  projects: CollaborationProject[]
  projectsStatus: ProjectListStatus
  onRetry(): Promise<void>
  locale: CollaborationLocale
  onClose(): void
  onInvited(project: CollaborationProject): void
}) {
  const t = labels[locale]
  const local = agent.location === 'local'
  const [projectId, setProjectId] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const choices = useMemo(() => {
    const granted = new Set(agent.workspaceIds)
    const eligible = projects.filter(
      project =>
        canAccessCollaborationProjectView(project, 'manage') &&
        canInviteAgent(agent, project, granted.has(project.workspace_id ?? ''), currentUserId)
    )
    return {
      projects: new Map(eligible.map(project => [project.id, project])),
      options: eligible.map(project => ({
        id: project.id,
        name: project.name,
        description: [project.project_key, project.workspace_context?.name]
          .filter(Boolean)
          .join(' · '),
      })),
    }
  }, [agent, projects, currentUserId])
  const project = choices.projects.get(projectId)
  const invite = async () => {
    if (!project || lock.current) return
    lock.current = true
    setPending(true)
    setError('')
    try {
      await api.agents.create(
        project.id,
        createResourceAgentBindingInput(agent),
        project.project_store
      )
      onInvited(project)
    } catch (cause) {
      setError(requestFailureMessage(cause, t.failed))
      setPending(false)
      lock.current = false
    }
  }
  const translate = createCollaborationTranslator(locale)
  const sharing =
    project && !agent.shared && !local && !agent.workspaceIds?.includes(project.workspace_id ?? '')
  return (
    <AgentInvitationPage
      agentName={agent.name}
      translate={translate}
      busy={pending}
      onClose={onClose}
    >
      <InvitationPicker
        pickProject
        choices={choices.options}
        selectedId={projectId}
        loading={projectsStatus === 'loading' && !choices.options.length}
        loadError={
          projectsStatus === 'error'
            ? personalIssueMessages[locale].issue_creation.projects_load_failed
            : null
        }
        error={error}
        busy={pending}
        translate={translate}
        hint={sharing ? t.share : undefined}
        onRetry={onRetry}
        onSelect={value => {
          setError('')
          setProjectId(value)
        }}
        onAdd={() => void invite()}
        onClose={onClose}
      />
    </AgentInvitationPage>
  )
}
