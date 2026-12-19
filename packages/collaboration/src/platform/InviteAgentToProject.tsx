// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { AgreementReview } from './AgreementTerms'
import { useMemo, useRef, useState } from 'react'
import { AgentInvitationPage } from '../project-agent-config/AgentInvitationPage'
import { InvitationPicker, projectInvitationHint } from '../project-agent-config/ProjectAgentPicker'
import { canRequestAgreement, canInviteAgent } from '../project-agent-config/agentInvitation'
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
    revoked: '智能体授权已失效或不可用，请联系所有者确认项目授权。',
    configure: '邀请并设置项目授权',
    failed: '邀请失败，请检查项目权限和智能体是否已加入。',
  },
  en: {
    revoked: 'Agent access is unavailable. Ask the owner to check project permissions.',
    configure: 'Invite and configure project access',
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
  onConfigure,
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
  onConfigure?(project: CollaborationProject): void
}) {
  const t = labels[locale]
  const local = agent.location === 'local'
  const [review, setReview] = useState(false)
  const agreements = api.resources?.agentAccess?.agreements
  const [projectId, setProjectId] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const lock = useRef(false)
  const choices = useMemo(() => {
    const granted = new Set(agent.workspaceIds)
    const eligible = projects.filter(
      project =>
        canAccessCollaborationProjectView(project, 'manage') &&
        (canInviteAgent(agent, project, granted.has(project.workspace_id ?? ''), currentUserId) ||
          (!!agreements &&
            project.project_store !== 'local' &&
            !!project.workspace_id &&
            canRequestAgreement(agent)))
    )
    return {
      projects: new Map(eligible.map(project => [project.id, project])),
      options: eligible.map(project => ({
        id: project.id,
        name: project.name,
        description: [project.project_key, project.workspace_context?.name, `#${project.id}`]
          .filter(Boolean)
          .join(' · '),
      })),
    }
  }, [agent, projects, currentUserId, agreements])
  const project = choices.projects.get(projectId)
  const request = !!agreements && canRequestAgreement(agent)
  const invite = async (after = onInvited) => {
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
      after(project)
    } catch (cause) {
      const message = requestFailureMessage(cause, t.failed)
      setError(
        message === 'Agent resource authorization is revoked or unavailable' ? t.revoked : message
      )
      setPending(false)
      lock.current = false
    }
  }
  const translate = createCollaborationTranslator(locale)
  return (
    <AgentInvitationPage
      agentName={agent.name}
      ownerType={agent.owner_type}
      translate={translate}
      busy={pending}
      onClose={onClose}
    >
      {review && project && request && agent.team_id && agreements ? (
        <AgreementReview
          api={agreements}
          team={agent.team_id}
          project={project.id}
          projectName={project.name}
          agentName={agent.name}
          zh={locale === 'zh-CN'}
          onBack={() => setReview(false)}
          onDone={joined => (joined ? onInvited(project) : onClose())}
        />
      ) : (
        <InvitationPicker
          reviewLabel={
            request ? (locale === 'zh-CN' ? '核对邀请' : 'Review invitation') : undefined
          }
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
          hint={local ? undefined : projectInvitationHint(translate)}
          configure={
            onConfigure &&
            !local &&
            !agent.shared &&
            agent.owner_type === 'user' &&
            currentUserId != null &&
            agent.owner_id === String(currentUserId)
              ? { label: t.configure, onSelect: () => void invite(onConfigure) }
              : undefined
          }
          onRetry={onRetry}
          onSelect={value => {
            setError('')
            setProjectId(value)
          }}
          onAdd={() => (request ? setReview(true) : void invite())}
          onClose={onClose}
        />
      )}
    </AgentInvitationPage>
  )
}
