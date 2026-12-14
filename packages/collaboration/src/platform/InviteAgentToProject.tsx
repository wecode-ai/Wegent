// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useMemo, useRef, useState } from 'react'
import { SearchableSelect } from '../controls/SearchableSelect'
import { requestFailureMessage } from '../controls/requestFailure'
import { createCollaborationTranslator, type CollaborationLocale } from '../i18n'
import { Button } from '../markdown/Button'
import { canAccessCollaborationProjectView } from '../permissions'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import { createResourceAgentBindingInput } from '../project-agent-config/model'
import type { ProjectAgentConfigurationHost } from '../project-agent-config/types'
import type { CollaborationOwnedAgent, CollaborationProject } from '../types'
import { personalIssueMessages } from './personalIssueMessages'
import type { ProjectListStatus } from './platformNavigationCollections'
import { PanelFeedback } from './usePanelData'

const labels = {
  'zh-CN': {
    title: '邀请到项目',
    project: '项目',
    search: '搜索项目',
    empty: '没有匹配的项目',
    local: '请选择本地项目',
    cloud: '请选择云端项目',
    noProjects: '暂无可邀请的项目',
    cancel: '取消',
    invite: '邀请',
    pending: '正在邀请…',
    share: '邀请后，该项目所在分组也可以使用这个智能体。',
    failed: '邀请失败，请检查项目权限和智能体是否已加入。',
  },
  en: {
    title: 'Invite to project',
    project: 'Project',
    search: 'Search projects',
    empty: 'No matching projects',
    local: 'Select a local project',
    cloud: 'Select a cloud project',
    noProjects: 'No eligible projects',
    cancel: 'Cancel',
    invite: 'Invite',
    pending: 'Inviting…',
    share: 'This also makes the Agent available to the project’s workspace.',
    failed: 'Check project permissions and whether the Agent has already joined.',
  },
}

export function InviteAgentToProject({
  api,
  agent,
  configuration,
  projects,
  projectsStatus,
  onRetry,
  locale,
  onClose,
  onInvited,
}: {
  api: SharedWorkspaceApi
  agent: CollaborationOwnedAgent
  configuration: ProjectAgentConfigurationHost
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
    const eligible = projects.filter(project => {
      if (
        local !== (project.project_store === 'local') ||
        !canAccessCollaborationProjectView(project, 'manage')
      )
        return false
      if (local) return true
      if (!project.workspace_id) return false
      if (granted.has(project.workspace_id)) return true
      return (
        !agent.shared &&
        project.workspace_access_role !== null &&
        project.workspace_access_role !== 'Viewer'
      )
    })
    return {
      projects: new Map(eligible.map(project => [project.id, project])),
      options: eligible.map(project => ({
        value: project.id,
        label: project.name,
        description: project.project_key,
        group: project.workspace_context?.name,
      })),
    }
  }, [agent, local, projects])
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
  return configuration.renderDialog({
    testIds: {
      backdrop: 'agent-invite-backdrop',
      dialog: 'agent-invite-dialog',
      close: 'agent-invite-close',
    },
    title: t.title,
    description: agent.name,
    busy: pending,
    closeLabel: t.cancel,
    onClose,
    children: (
      <div className="space-y-4">
        <PanelFeedback
          testId="agent-invite-projects"
          translate={createCollaborationTranslator(locale)}
          errorMessage={personalIssueMessages[locale].issue_creation.projects_load_failed}
          state={{
            loading: projectsStatus === 'loading' && !choices.options.length,
            error: projectsStatus === 'error' ? true : undefined,
            refresh: onRetry,
          }}
        />
        {(choices.options.length > 0 || projectsStatus === 'ready') && (
          <SearchableSelect
            modal
            testId="agent-invite-project"
            options={choices.options}
            disabled={pending || !choices.options.length}
            value={project?.id ?? null}
            accessibleLabel={t.project}
            searchPlaceholder={t.search}
            emptyLabel={t.empty}
            triggerContent={
              project?.name ?? (!choices.options.length ? t.noProjects : local ? t.local : t.cloud)
            }
            className="w-full"
            onChange={value => {
              setError('')
              setProjectId(value)
            }}
          />
        )}
        {project &&
          !agent.shared &&
          !local &&
          !agent.workspaceIds?.includes(project.workspace_id ?? '') && (
            <p className="text-sm text-text-secondary">{t.share}</p>
          )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            data-testid="agent-invite-cancel"
            onClick={onClose}
          >
            {t.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={!project || pending}
            data-testid="agent-invite-submit"
            onClick={() => void invite()}
          >
            {pending ? t.pending : t.invite}
          </Button>
        </div>
      </div>
    ),
  })
}
