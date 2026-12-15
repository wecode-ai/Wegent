import { DialogSurface } from '../controls/DialogSurface'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createPortal } from 'react-dom'
import {
  ProjectAgentPageContext,
  ProjectAgentCreation,
  ProjectAgentEditor,
} from '../platform/ProjectAgentPages'
import { AgentAvatar } from '../agent-form/AgentAvatar'
import { AgentInvitationPage } from './AgentInvitationPage'
import { Plus, X } from 'lucide-react'
import {
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useDocumentEvent } from '../dom-events'
import type { CollaborationTranslate } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import {
  ProjectAgentRunDevicesContext,
  ProjectRosterContext,
} from '../project-manage/projectRunSettingsContext'
import type { CollaborationProject } from '../types'
import type { ProjectAgentConfigurationHost } from './types'
import type { ProjectAgentConfigurationRecord } from './model'
import styles from './ProjectAgentConfiguration.module.css'
import { ProjectAgentPicker } from './ProjectAgentPicker'
import { ProjectAgentRunDetails, indexDeviceNames } from './ProjectAgentRunDetails'
import { ProjectAgentTeams, useProjectAgentTeams } from './ProjectAgentTeams'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { createProjectAgentConfigurationState } from './projectAgentConfigurationState'

function executorLabel(
  executorType: ProjectAgentConfigurationRecord['executorType'],
  translate: CollaborationTranslate
) {
  switch (executorType) {
    case 'codex':
      return translate('todo.codex_agent', 'Codex')
    case 'claude_code':
      return 'Claude Code'
    case 'acp':
      return 'ACP'
    case 'external':
      return translate('todo.external_agent', '外部智能体')
    case null:
      return translate('todo.agent_executor_from_definition', '执行器由智能体定义')
  }
}

type ProjectAgentConfigurationProps = {
  api: SharedWorkspaceApi
  canManage?: boolean
  host?: ProjectAgentConfigurationHost
  project: Pick<
    CollaborationProject,
    'id' | 'workspace_id' | 'project_store' | 'workspace_access_role' | 'access_role'
  > & {
    name?: string
    namespace?: string
  }
  resourceContext?: {
    name: string
    namespace: string
  }
  onError(): void
  onAgentsChange?(): void
  openComposerRequestId?: number
  onOpenComposerRequestConsumed?(requestId: number): void
  scope?: 'project' | 'workspace'
  translate: CollaborationTranslate
}

export function ProjectAgentConfiguration({
  api,
  canManage: canManageOverride,
  host,
  project,
  resourceContext,
  onError,
  onAgentsChange,
  openComposerRequestId: requestedComposerId,
  onOpenComposerRequestConsumed,
  scope = 'project',
  translate,
}: ProjectAgentConfigurationProps) {
  const platform = useContext(ProjectAgentPageContext)
  const pages = scope === 'project' ? platform : null
  const devices = useContext(ProjectAgentRunDevicesContext)
  const navigation = useContext(ProjectRosterContext)
  const runSettings = scope === 'project' && devices !== null
  const roster = scope === 'project' && !runSettings ? navigation : null
  const deviceNames = useMemo(() => indexDeviceNames(devices), [devices])
  const testId = runSettings ? 'project-agent-run' : 'project-agent'
  const openComposerRequestId = runSettings ? undefined : requestedComposerId
  const workspaceId = project.workspace_id
  const projectId = project.id
  const projectStore = project.project_store
  const canManage =
    canManageOverride ??
    (project.access_role === undefined ||
      project.access_role === 'Owner' ||
      project.access_role === 'Maintainer')
  const role = project.workspace_access_role
  const currentUserId = platform?.host.currentUser?.id
  const namespace = resourceContext?.namespace ?? project.namespace ?? 'default'
  const resource = useMemo(
    () =>
      createProjectAgentConfigurationState({
        api,
        projectId,
        workspaceId,
        projectStore,
        role,
        canManage,
        allowInvitations: !runSettings,
        currentUserId,
        scope,
        namespace,
      }),
    [
      api,
      projectId,
      workspaceId,
      projectStore,
      role,
      canManage,
      scope,
      namespace,
      runSettings,
      currentUserId,
    ]
  )
  const supportsExistingAgentSelection = host?.supportsExistingAgentSelection ?? true
  const input = useMemo(
    () => ({
      translate,
      onError,
      onAgentsChange,
      supportsExisting: supportsExistingAgentSelection,
      openComposerRequestId,
      onOpenComposerRequestConsumed,
    }),
    [
      translate,
      onError,
      onAgentsChange,
      supportsExistingAgentSelection,
      openComposerRequestId,
      onOpenComposerRequestConsumed,
    ]
  )
  const subscribe = useCallback(
    (listener: () => void) => resource.subscribe(listener, input),
    [resource, input]
  )
  const {
    agents,
    workspaceAgents,
    selectedTeamId,
    mode,
    loading,
    loadError,
    candidateLoading,
    candidateError,
    composerOpen,
    composerVersion,
    editingVersion,
    editingAgentId,
    pendingRemoval,
    busy,
    archivingId,
    error,
    canBrowseSources,
  } = useSyncExternalStore(subscribe, resource.getSnapshot, resource.getSnapshot)
  const showTeamRoles = Boolean(roster && api.projects.listCollaborationGroups)
  const teams = useProjectAgentTeams(api, projectId, showTeamRoles, agents)
  const usesLocalAgentCreator = projectStore === 'local' && Boolean(host?.renderLocalAgentCreator)
  const usesProjectAgentEditor = Boolean(host?.renderProjectAgentEditor)
  const supportsAgentCreation =
    canBrowseSources &&
    resource.canCreate() &&
    Boolean(
      projectStore === 'local' && pages
        ? usesLocalAgentCreator
        : usesLocalAgentCreator || host?.renderAgentCreator
    )
  const addedTeamIds = useMemo(
    () =>
      new Set(
        composerOpen && mode !== 'create'
          ? agents.flatMap(agent => (agent.wegentTeamId === null ? [] : [agent.wegentTeamId]))
          : []
      ),
    [composerOpen, mode, agents]
  )
  const editingAgent = useMemo(
    () => (editingAgentId ? (agents.find(agent => agent.id === editingAgentId) ?? null) : null),
    [agents, editingAgentId]
  )
  useDocumentEvent(
    'keydown',
    event => {
      if (event.key === 'Escape' && !busy) resource.closeComposer()
    },
    { enabled: composerOpen && !host }
  )
  const [externalComposerVersion, setExternalComposerVersion] = useState<number>()
  const externalCreator =
    projectStore === 'backend' && scope === 'project' && canManage
      ? host?.renderExternalAgentCreator
      : undefined
  const configuringExternal = Boolean(
    externalCreator && externalComposerVersion === composerVersion
  )
  const inviteLabel =
    scope === 'workspace'
      ? translate('todo.add_project_agent', '添加智能体')
      : supportsExistingAgentSelection
        ? translate('todo.invite_project_agent', '邀请智能体')
        : translate('todo.create_agent', '新建智能体')
  const dialogDescription = translate(
    'todo.agent_picker_workspace_description',
    '选择一个智能体，供分组内项目复用。'
  )
  const closeLabel = translate('common.close', '关闭')

  function renderDialog(children: ReactNode) {
    if (host) {
      return host.renderDialog({
        busy,
        children,
        closeLabel,
        description: dialogDescription,
        onClose: () => resource.closeComposer(composerVersion),
        testIds: {
          backdrop: 'project-agent-dialog-backdrop',
          close: 'project-agent-dialog-close',
          dialog: 'project-agent-dialog',
        },
        title: inviteLabel,
      })
    }
    return (
      <div
        className={styles.modalBackdrop}
        data-testid="project-agent-dialog-backdrop"
        onMouseDown={event => {
          if (event.target === event.currentTarget && !busy) {
            resource.closeComposer(composerVersion)
          }
        }}
      >
        <DialogSurface
          onClose={busy ? undefined : () => resource.closeComposer(composerVersion)}
          render={
            <section
              aria-labelledby="project-agent-dialog-title"
              className={styles.modal}
              data-testid="project-agent-dialog"
            />
          }
        >
          <header className={styles.modalHeader}>
            <div className={styles.composerHeader}>
              <h3 id="project-agent-dialog-title">{inviteLabel}</h3>
              <p>{dialogDescription}</p>
            </div>
            <ControlButton
              variant="unstyled"
              aria-label={closeLabel}
              className={styles.closeButton}
              data-testid="project-agent-dialog-close"
              disabled={busy}
              onClick={() => resource.closeComposer(composerVersion)}
              type="button"
            >
              <X aria-hidden="true" />
            </ControlButton>
          </header>
          {children}
        </DialogSurface>
      </div>
    )
  }

  const creatorContext = resourceContext ?? {
    name: project.name ?? '',
    namespace: project.namespace ?? 'default',
  }
  const agentProjectId = scope === 'project' ? project.id : undefined

  function renderCustomAgentCreator() {
    if (mode !== 'create') return null
    const onClose = () => {
      resource.cancelCreation(composerVersion)
    }
    if (pages) {
      return (
        <ProjectAgentCreation
          key={composerVersion}
          context={pages}
          project={{
            id: project.id,
            name: project.name ?? project.id,
            local: usesLocalAgentCreator,
            bind: agent => resource.bindCreatedAgent(agent, composerVersion),
          }}
          onClose={onClose}
          onSaved={async () => {
            if (usesLocalAgentCreator) await resource.finishProjectAgentCreation(composerVersion)
            else onClose()
          }}
          onRefresh={async () => {
            onAgentsChange?.()
          }}
        />
      )
    }
    if (usesLocalAgentCreator && host?.renderLocalAgentCreator) {
      return host.renderLocalAgentCreator({
        onClose,
        onCreated: () => resource.finishProjectAgentCreation(composerVersion),
        projectId: agentProjectId,
      })
    }
    return host?.renderAgentCreator?.({
      projectId: scope === 'project' ? project.id : undefined,
      namespace: creatorContext.namespace,
      onClose,
      onCreated: async agent => {
        if (await resource.bindCreatedAgent(agent, composerVersion)) onClose()
      },
      workspaceName: creatorContext.name,
    })
  }

  function subpage(content: ReactNode) {
    return pages?.target ? createPortal(content, pages.target) : content
  }

  function renderEditor(editingAgent: ProjectAgentConfigurationRecord) {
    const editor =
      editingAgent.definitionSource === 'project' &&
      usesProjectAgentEditor &&
      host?.renderProjectAgentEditor
        ? host.renderProjectAgentEditor({
            projectId: agentProjectId,
            resourceId: editingAgent.id,
            onClose: () => resource.closeEditor(editingVersion),
            onSaved: () =>
              resource.finishAgentChange({
                id: editingAgent.id,
                version: editingVersion,
              }),
          })
        : editingAgent.definitionSource === 'shared_agent' &&
            editingAgent.wegentTeamId !== null &&
            host?.renderAgentEditor
          ? host.renderAgentEditor({
              projectId: scope === 'project' ? String(project.id) : undefined,
              agent: { teamId: editingAgent.wegentTeamId },
              namespace: creatorContext.namespace,
              onClose: () => resource.closeEditor(editingVersion),
              onSaved: saved =>
                resource.saveEditedAgent(saved, {
                  id: editingAgent.id,
                  version: editingVersion,
                }),
              workspaceName: creatorContext.name,
            })
          : null
    if (!pages || !editor) return editor
    return subpage(
      <ProjectAgentEditor
        locale={pages.locale}
        projectName={project.name ?? project.id}
        backLabel={
          runSettings
            ? translate('todo.agent_back_to_routing', '返回运行安排')
            : translate('todo.invite_back_members', '返回项目成员')
        }
      >
        {editor}
      </ProjectAgentEditor>
    )
  }

  function renderComposer() {
    if (configuringExternal && externalCreator) {
      return subpage(
        <AgentInvitationPage
          external
          projectName={project.name ?? project.id}
          busy={busy}
          onClose={() => resource.closeComposer(composerVersion)}
          translate={translate}
        >
          {externalCreator({
            projectId: project.id,
            onBack: () => setExternalComposerVersion(undefined),
            onCreated: keepOpen => resource.finishProjectAgentCreation(composerVersion, !keepOpen),
          })}
        </AgentInvitationPage>
      )
    }
    const creator = renderCustomAgentCreator()
    if (creator) return subpage(creator)
    const picker = (
      <ProjectAgentPicker
        agents={workspaceAgents}
        addedTeamIds={addedTeamIds}
        selectedId={selectedTeamId}
        loading={candidateLoading}
        loadError={candidateError}
        error={error}
        busy={busy}
        scope={scope}
        localProject={scope === 'project' && projectStore === 'local'}
        translate={translate}
        onSelect={resource.selectTeam}
        onRetry={resource.retryCandidates}
        onCreate={supportsAgentCreation ? resource.createAgent : undefined}
        onCreateExternal={
          externalCreator ? () => setExternalComposerVersion(composerVersion) : undefined
        }
        onClose={() => resource.closeComposer(composerVersion)}
        onAdd={() => void resource.addExistingAgent(composerVersion)}
      />
    )
    if (scope === 'workspace') return renderDialog(picker)
    const page = (
      <AgentInvitationPage
        projectName={project.name ?? project.id}
        busy={busy}
        onClose={() => resource.closeComposer(composerVersion)}
        translate={translate}
      >
        {picker}
      </AgentInvitationPage>
    )
    return subpage(page)
  }

  function renderTeamRoles(entries?: typeof teams.other) {
    return roster && entries?.length ? (
      <ProjectAgentTeams
        teams={entries}
        people={teams.people}
        openTeam={roster.openTeam}
        translate={translate}
      />
    ) : null
  }

  return (
    <section className={styles.section} data-testid={`${testId}-config`}>
      {roster && <h1 className="mb-5 heading-base text-text-primary">{roster.rosterTitle}</h1>}
      <header className={styles.header}>
        <div>
          <div className={styles.titleRow}>
            <h2
              className={
                scope === 'workspace' ? styles.title : 'text-base font-medium text-text-primary'
              }
            >
              {runSettings
                ? translate('todo.project_agent_routing', '设备和模型')
                : scope === 'workspace'
                  ? translate('todo.workspace_agents', '分组智能体')
                  : translate('todo.project_agents', '智能体')}
            </h2>
            {!loading && !loadError ? <span className={styles.count}>{agents.length}</span> : null}
          </div>
          {scope === 'workspace' && (
            <p className={styles.description}>
              {translate(
                'todo.workspace_agents_description',
                '管理分组共享智能体，分组内项目可以直接复用。'
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {roster && showTeamRoles && (
            <ControlButton
              variant="ghost"
              size="sm"
              type="button"
              data-testid={roster.rolesTestId}
              onClick={() => roster.openTeam()}
            >
              {roster.rolesTitle}
            </ControlButton>
          )}
          {!runSettings &&
          canBrowseSources &&
          (supportsExistingAgentSelection || supportsAgentCreation) ? (
            <ControlButton
              variant="primary"
              size="sm"
              className="shrink-0 gap-1"
              data-testid="project-agent-add"
              disabled={loading || loadError !== null}
              onClick={resource.openComposer}
              type="button"
            >
              <Plus aria-hidden="true" />
              {inviteLabel}
            </ControlButton>
          ) : null}
        </div>
      </header>

      {teams.failed && (
        <div role="alert" className={styles.error}>
          {translate('todo.project_team_roles_load_failed', '无法加载团队分工。')}
          <ControlButton
            type="button"
            variant="ghost"
            size="sm"
            data-testid="project-agent-team-retry"
            onClick={() => void teams.reload()}
          >
            {translate('common.retry', '重试')}
          </ControlButton>
        </div>
      )}
      {loadError ? (
        <div role="alert" className={styles.error} data-testid={`${testId}-config-error`}>
          {loadError}
          <ControlButton
            variant="unstyled"
            type="button"
            className={styles.retryButton}
            data-testid={`${testId}-config-retry`}
            onClick={resource.retryList}
          >
            {translate('common.retry', '重试')}
          </ControlButton>
        </div>
      ) : null}
      {loading && agents.length === 0 ? (
        <p className={styles.empty} data-testid={`${testId}-config-loading`}>
          {translate('common.loading', '加载中…')}
        </p>
      ) : !loadError || agents.length > 0 ? (
        <>
          {agents.length ? (
            <div className={styles.list} data-testid={`${testId}-list`}>
              {agents.map(agent => (
                <div
                  className={styles.agentEntry}
                  key={agent.id}
                  data-testid={`${testId}-row-${agent.id}`}
                >
                  <div className={styles.agent}>
                    <AgentAvatar name={agent.displayName} />
                    <div className={styles.agentIdentity}>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className={styles.agentName}>{agent.displayName}</span>
                        {teams.byAgent.has(agent.id) && (
                          <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs text-text-secondary">
                            {translate('todo.project_team_lead', '负责人')}
                          </span>
                        )}
                      </span>
                      {runSettings ? (
                        <ProjectAgentRunDetails
                          agent={agent}
                          deviceNames={deviceNames}
                          translate={translate}
                        />
                      ) : (
                        <span className={styles.agentDetails}>
                          <span className={styles.runtimeBadge}>
                            {executorLabel(agent.executorType, translate)}
                          </span>
                          <span className={styles.metadata}>
                            {agent.capabilityDescription ||
                              (agent.definitionSource === 'shared_agent'
                                ? translate('todo.shared_agent', '共享智能体')
                                : translate('todo.project_owned_agent', '项目智能体'))}
                          </span>
                          {agent.definitionSource === 'project' &&
                          agent.executorType !== 'external' &&
                          (agent.additionalSkills.length > 0 ||
                            Object.keys(agent.mcpServers).length > 0) ? (
                            <span
                              className={styles.capabilitySummary}
                              data-testid={`project-agent-capabilities-${agent.id}`}
                            >
                              {agent.additionalSkills.length}{' '}
                              {translate('todo.project_agent_skills', 'Skill · 项目空间 MCP')}
                              {Object.keys(agent.mcpServers).length
                                ? ` + ${Object.keys(agent.mcpServers).length} MCP`
                                : ''}
                            </span>
                          ) : null}
                        </span>
                      )}
                    </div>
                    {agent.status === 'archived' || !agent.canUse ? (
                      <span
                        className={styles.unavailable}
                        data-testid={`${testId}-unavailable-${agent.id}`}
                      >
                        {agent.status === 'archived'
                          ? translate('todo.agent_disabled', '已停用')
                          : agent.unavailableReason
                            ? translate('todo.agent_authorization_revoked', '资源授权已失效')
                            : translate('todo.agent_permission_readonly', '只读账号无法执行')}
                        {agent.unavailableReason === 'resource_sharing_required'
                          ? translate(
                              'todo.agent_resource_sharing_required',
                              '需要资源所有者共享到分组'
                            )
                          : agent.unavailableReason === 'private_binding_requires_explicit_share'
                            ? translate(
                                'todo.agent_private_share_required',
                                '原私有绑定需要明确共享后启用'
                              )
                            : ''}
                      </span>
                    ) : null}
                    {canManage ? (
                      <div className={styles.agentActions}>
                        {!runSettings && scope === 'project' && agent.status === 'archived' ? (
                          <ControlButton
                            variant="ghost"
                            size="sm"
                            type="button"
                            data-testid={`project-agent-reactivate-${agent.id}`}
                            disabled={archivingId === agent.id}
                            onClick={() => void resource.archiveAgent(agent, true)}
                          >
                            {translate('todo.agent_reactivate_share', '授权并重新启用')}
                          </ControlButton>
                        ) : null}
                        {agent.canEdit &&
                        ((agent.definitionSource === 'project' &&
                          agent.executorType !== 'external' &&
                          usesProjectAgentEditor) ||
                          (agent.definitionSource === 'shared_agent' &&
                            host?.renderAgentEditor &&
                            agent.wegentTeamId !== null)) ? (
                          <ControlButton
                            variant="ghost"
                            size="sm"
                            className="text-text-secondary"
                            data-testid={`${testId}-edit-${agent.id}`}
                            disabled={archivingId === agent.id}
                            onClick={() => resource.editAgent(agent.id)}
                            type="button"
                          >
                            {translate('todo.edit_project_agent', '编辑')}
                          </ControlButton>
                        ) : null}
                        {!runSettings && agent.deletable && agent.status !== 'archived' ? (
                          <ControlButton
                            variant="ghost"
                            size="sm"
                            className="text-text-secondary"
                            data-testid={`project-agent-archive-${agent.id}`}
                            disabled={archivingId === agent.id}
                            onClick={() => void resource.archiveAgent(agent)}
                            type="button"
                          >
                            {archivingId === agent.id
                              ? translate('common.saving', '处理中…')
                              : scope === 'workspace'
                                ? translate('todo.remove_workspace_agent', '移出分组')
                                : translate('todo.archive_project_agent', '停用')}
                          </ControlButton>
                        ) : null}
                        {!runSettings && scope === 'project' && agent.deletable && (
                          <ControlButton
                            variant="ghost"
                            size="sm"
                            type="button"
                            className="text-text-secondary hover:text-destructive"
                            data-testid={`project-agent-delete-${agent.id}`}
                            disabled={archivingId === agent.id}
                            onClick={() => resource.requestRemoval(agent)}
                          >
                            {translate('todo.delete_project_agent', '删除')}
                          </ControlButton>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {renderTeamRoles(teams.byAgent.get(agent.id))}
                </div>
              ))}
            </div>
          ) : (
            <p className={styles.empty} data-testid={`${testId}-list-empty`}>
              {translate(
                scope === 'workspace' ? 'todo.no_workspace_agents' : 'todo.no_project_agents',
                scope === 'workspace' ? '当前分组还没有智能体。' : '当前项目还没有智能体。'
              )}
            </p>
          )}
          {renderTeamRoles(teams.other)}

          {pendingRemoval && (
            <ConfirmationDialog
              key={pendingRemoval.id}
              title={translate('todo.delete_project_agent_title', '删除项目智能体？')}
              subject={pendingRemoval.displayName}
              description={translate(
                'todo.delete_project_agent_hint',
                '将删除此项目中的智能体配置。共享资源、已有任务和执行历史会保留。若团队分工中仍有它，请先替换或移除成员。'
              )}
              labels={{
                cancel: translate('common.cancel', '取消'),
                confirm: translate('todo.delete_project_agent', '删除'),
                pending: translate('common.saving', '处理中…'),
                failed: translate('todo.delete_project_agent_failed', '删除项目智能体失败'),
              }}
              testIdPrefix="project-agent-delete"
              onClose={() => resource.cancelRemoval(pendingRemoval)}
              onConfirm={() => resource.removeAgent(pendingRemoval)}
            />
          )}
          {composerOpen && renderComposer()}

          {editingAgent && renderEditor(editingAgent)}
        </>
      ) : null}
      {error && !composerOpen ? (
        <p className={styles.error} data-testid={`${testId}-config-error`}>
          {error}
        </p>
      ) : null}
    </section>
  )
}
