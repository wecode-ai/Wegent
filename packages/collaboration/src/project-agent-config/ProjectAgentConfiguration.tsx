import { ExternalProjectAgentForm } from './ExternalProjectAgentForm'
import { canRequestAgreement } from './agentInvitation'
import { AgreementListView } from '../platform/AgreementCenter'
import { AgreementReview } from '../platform/AgreementTerms'
import { canDelegateIssueInProject } from '../permissions'
import { DialogSurface } from '../controls/DialogSurface'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createPortal } from 'react-dom'
import {
  createProjectAgentGroups,
  ProjectAgentPageContext,
  ProjectAgentPage,
} from '../platform/ProjectAgentPages'
import {
  useProjectSettingsRefresh,
  ProjectSettingsRefreshFeedback,
} from '../project-manage/useProjectSettingsRefresh'
import { AgentInvitationPage } from './AgentInvitationPage'
import { Plus, Search, UserRoundPlus, X } from 'lucide-react'
import {
  useCallback,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { useDocumentEvent, useWindowEvent } from '../dom-events'
import type { CollaborationTranslate } from '../i18n'
import type { SharedWorkspaceApi } from '../ports/SharedWorkspaceApi'
import type { CollaborationAgent, CollaborationProject } from '../types'
import type { ProjectAgentConfigurationHost } from './types'
import type { ProjectAgentConfigurationRecord } from './model'
import styles from './ProjectAgentConfiguration.module.css'
import { agentTeamMessages } from '../platform/agentTeamMessages'
import { ProjectBindingFields, deferredBinding, type ProjectBinding } from './ProjectBindingFields'
import { ProjectAgentPicker } from './ProjectAgentPicker'
import { ProjectLeaderSelect } from './ProjectLeaderSelect'
import { ProjectAgentList } from './ProjectAgentList'
import { IconButton } from '../controls/IconButton'
import { AgentSearchField } from '../platform/AgentSearchField'
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { createProjectAgentConfigurationState } from './projectAgentConfigurationState'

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
    version?: number
    leader_agent_id?: string | null
    collaboration_groups?: CollaborationProject['collaboration_groups']
    task_provider?: string
  }
  resourceContext?: {
    name: string
    namespace: string
  }
  onError(): void
  onProjectChanged?(project: CollaborationProject): void
  onAgentsChange?(agents?: CollaborationAgent[]): void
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
  onProjectChanged,
  openComposerRequestId,
  onOpenComposerRequestConsumed,
  scope = 'project',
  translate,
}: ProjectAgentConfigurationProps) {
  const platform = useContext(ProjectAgentPageContext)
  const pages = scope === 'project' ? platform : null
  const testId = 'project-agent'
  const [binding, setBinding] = useState<{ key: string; value: ProjectBinding }>()
  const [review, setReview] = useState<number>()
  const [search, setSearch] = useState<string>()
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
  // The mounted member list and its editor share saved groups for this permission scope.
  const hasPages = Boolean(pages)
  const { resource, groups } = useMemo(() => {
    const list = api.projects?.listCollaborationGroups
    return {
      resource: createProjectAgentConfigurationState({
        api,
        projectId,
        workspaceId,
        projectStore,
        role,
        canManage,
        currentUserId,
        scope,
        namespace,
      }),
      groups:
        hasPages && list
          ? createProjectAgentGroups(projectId, list, projectStore === 'local')
          : undefined,
    }
  }, [
    api,
    projectId,
    workspaceId,
    projectStore,
    role,
    canManage,
    scope,
    namespace,
    currentUserId,
    hasPages,
  ])
  const acceptProject = useCallback(
    (next: CollaborationProject) => {
      // A local group write advances the project by one version. Only that
      // exact response is already reflected in the shared group resource.
      if (
        projectStore === 'local' &&
        project.version != null &&
        next.version === project.version + 1
      )
        groups?.acknowledgeLocalSave(next.collaboration_groups)
      if (projectStore === 'backend') groups?.invalidate()
      onProjectChanged?.(next)
    },
    [groups, projectStore, project.version, onProjectChanged]
  )
  const projectRefresh = useProjectSettingsRefresh(
    api,
    projectId,
    onProjectChanged && acceptProject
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
  const backendVersion = projectStore === 'backend' ? project.version : undefined
  const subscribe = useCallback(
    (listener: () => void) => {
      groups?.observeBackendVersion(backendVersion)
      return resource.subscribe(listener, input)
    },
    [resource, input, groups, backendVersion]
  )
  const {
    agents,
    agentRevision,
    candidates,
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
  const visit = useMemo(
    () => ({ id: editingAgentId }),
    [editingAgentId, editingVersion, composerVersion]
  )
  const editorGroups = useMemo(
    () => groups?.forEditor(visit, backendVersion),
    [groups, visit, backendVersion]
  )
  useWindowEvent('focus', () => groups?.invalidate(), {
    enabled: !!groups && projectStore === 'backend',
  })
  const removingBinding = pendingRemoval?.definitionSource === 'shared_agent'
  const usesLocalAgentCreator = projectStore === 'local' && Boolean(host?.renderLocalAgentCreator)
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
      ? host?.externalAgentApi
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

  const agentProject = {
    id: projectId,
    name: project.name ?? projectId,
    agents,
    groups: editorGroups,
    local: projectStore === 'local',
    refresh: projectRefresh.refresh,
  }

  function renderCustomAgentCreator() {
    if (mode !== 'create') return null
    const onClose = () => {
      resource.cancelCreation(composerVersion)
    }
    if (pages) {
      return (
        <ProjectAgentPage
          key={composerVersion}
          context={pages}
          project={{
            ...agentProject,
            bind: agent => resource.bindCreatedAgent(agent, composerVersion),
          }}
          onClose={onClose}
          onSaved={async () => {
            if (usesLocalAgentCreator) await resource.finishProjectAgentCreation(composerVersion)
            else onClose()
          }}
          onRefresh={async () => {
            if (!usesLocalAgentCreator) return onAgentsChange?.()
            await resource.finishProjectAgentCreation(composerVersion, false)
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
    const page = (
      <>
        <ProjectSettingsRefreshFeedback
          {...projectRefresh}
          testId="project-agent-refresh"
          translate={translate}
        />
        {content}
      </>
    )
    return pages?.target ? createPortal(page, pages.target) : page
  }

  function renderEditor(editingAgent: ProjectAgentConfigurationRecord) {
    const identity = { id: editingAgent.id, version: editingVersion }
    const onClose = () => resource.closeEditor(editingVersion)
    const onSaved = () => resource.finishAgentChange(identity)
    const editor =
      editingAgent.definitionSource === 'project'
        ? host?.renderProjectAgentEditor?.({
            projectId: agentProjectId,
            resourceId: editingAgent.id,
            onClose,
            onSaved,
          })
        : editingAgent.wegentTeamId !== null &&
          host?.renderAgentEditor?.({
            projectId: agentProjectId,
            agent: { teamId: editingAgent.wegentTeamId },
            namespace: creatorContext.namespace,
            onClose,
            onSaved: saved => resource.saveEditedAgent(saved, identity),
            workspaceName: creatorContext.name,
          })
    if (!pages || !editor) return editor
    return subpage(
      <ProjectAgentPage
        key={editingVersion}
        context={pages}
        project={{
          ...agentProject,
          editor: {
            id: editingAgent.id,
            content: editor,
            backLabel: translate('todo.invite_back_members', '返回项目成员'),
          },
        }}
        onClose={onClose}
        onSaved={onSaved}
        onRefresh={async () => onAgentsChange?.()}
      />
    )
  }

  function renderComposer() {
    if (configuringExternal && externalCreator) {
      const connection = externalCreator()
      return subpage(
        <AgentInvitationPage
          external
          projectName={project.name ?? project.id}
          busy={busy}
          onClose={() => resource.closeComposer(composerVersion)}
          translate={translate}
        >
          <ExternalProjectAgentForm
            translate={translate}
            create={input => connection.createExternalAgent(project.id, input)}
            checkConnection={agentId => connection.checkExternalAgentConnection(project.id, agentId)}
            onBack={() => setExternalComposerVersion(undefined)}
            onCreated={keepOpen => resource.finishProjectAgentCreation(composerVersion, !keepOpen)}
          />
        </AgentInvitationPage>
      )
    }
    const creator = renderCustomAgentCreator()
    if (creator) return subpage(creator)
    const agreements = api.resources?.agentAccess?.agreements
    const chosen = candidates.get(selectedTeamId)
    const request =
      scope === 'project' &&
      projectStore !== 'local' &&
      agreements &&
      chosen &&
      canRequestAgreement(chosen) &&
      chosen.team_id
    const zh = (platform?.locale ?? translate.locale) !== 'en'
    const key = JSON.stringify([projectId, composerVersion, selectedTeamId])
    const draft = binding?.key === key ? binding.value : undefined
    const bindingCopy = agentTeamMessages[zh ? 'zh-CN' : 'en']
    const picker =
      request && chosen && agreements && review === composerVersion ? (
        <AgreementReview
          api={agreements}
          team={request}
          agentName={chosen.name}
          project={projectId}
          projectName={project.name ?? projectId}
          zh={zh}
          onBack={() => setReview(undefined)}
          onDone={joined => {
            if (joined)
              void resource
                .finishProjectAgentCreation(composerVersion)
                .catch(() => resource.closeComposer(composerVersion))
            else resource.closeComposer(composerVersion)
          }}
        />
      ) : (
        <ProjectAgentPicker
          binding={
            chosen?.team_id &&
            !request &&
            scope === 'project' &&
            projectStore !== 'local' &&
            host?.listTemplateAgentEnvironments ? (
              draft ? (
                <ProjectBindingFields
                  key={key}
                  projectId={projectId}
                  host={host}
                  copy={bindingCopy}
                  busy={busy}
                  value={draft}
                  onChange={value => setBinding({ key, value })}
                />
              ) : (
                <ControlButton
                  variant="ghost"
                  type="button"
                  data-testid="project-binding-configure"
                  className="mb-2 min-h-11 text-sm underline md:min-h-8"
                  disabled={busy}
                  onClick={() => setBinding({ key, value: deferredBinding })}
                >
                  {bindingCopy.binding}
                </ControlButton>
              )
            ) : null
          }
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
          reviewLabel={request ? (zh ? '核对邀请' : 'Review invitation') : undefined}
          onAdd={() =>
            request
              ? setReview(composerVersion)
              : void resource.addExistingAgent(composerVersion, draft)
          }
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

  return (
    <section className={styles.section} data-testid={`${testId}-config`}>
      <header className={styles.header}>
        <div>
          <div className={styles.titleRow}>
            <h2
              className={
                scope === 'workspace' ? styles.title : 'text-base font-medium text-text-primary'
              }
            >
              {scope === 'workspace'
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
          {pages &&
            (search !== undefined ? (
              <AgentSearchField
                label={translate('todo.project_find_agent', '搜索智能体')}
                clearLabel={closeLabel}
                value={search}
                onChange={setSearch}
                onClose={() => setSearch(undefined)}
                testId="project-agent-search"
                clearTestId="project-agent-search-close"
              />
            ) : (
              <IconButton
                type="button"
                density="compact"
                data-testid="project-agent-search-open"
                aria-label={translate('todo.project_find_agent', '搜索智能体')}
                onClick={() => setSearch('')}
              >
                <Search aria-hidden="true" />
              </IconButton>
            ))}
          {canBrowseSources && (supportsExistingAgentSelection || supportsAgentCreation) ? (
            <ControlButton
              variant={pages && supportsExistingAgentSelection ? 'outline' : 'primary'}
              size="sm"
              className="shrink-0 gap-1"
              data-testid="project-agent-add"
              disabled={loading || loadError !== null}
              onClick={resource.openComposer}
              type="button"
            >
              {pages && supportsExistingAgentSelection ? (
                <UserRoundPlus aria-hidden="true" />
              ) : (
                <Plus aria-hidden="true" />
              )}
              {inviteLabel}
            </ControlButton>
          ) : null}
          {pages && supportsExistingAgentSelection && supportsAgentCreation && (
            <ControlButton
              variant="primary"
              size="sm"
              type="button"
              className="shrink-0 gap-1"
              data-testid="project-agent-create"
              disabled={loading || loadError !== null}
              onClick={resource.createAgent}
            >
              <Plus aria-hidden="true" />
              {translate('todo.create_agent', '新建智能体')}
            </ControlButton>
          )}
        </div>
      </header>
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
          {scope === 'project' &&
            project.version != null &&
            onProjectChanged &&
            (agents.length > 0 || project.leader_agent_id) && (
              <ProjectLeaderSelect
                key={projectId}
                agents={agents}
                api={api}
                canManage={canManage}
                projectId={projectId}
                version={project.version}
                leaderId={project.leader_agent_id}
                onProjectChanged={onProjectChanged}
                translate={translate}
              />
            )}
          {canManage && scope === 'project' && projectStore !== 'local' && !composerOpen && (
            <AgreementListView
              key={composerVersion}
              view="project"
              project={projectId}
              onReapply={team => {
                resource.openComposer()
                resource.selectTeam(String(team))
              }}
            />
          )}
          <ProjectAgentList
            leaderId={project.leader_agent_id}
            groups={groups}
            localRoster={projectStore === 'local' ? project.collaboration_groups : undefined}
            agentRevision={agentRevision}
            api={api}
            projectId={projectId}
            local={projectStore === 'local'}
            canAssign={projectStore !== 'local' && canDelegateIssueInProject(project)}
            scope={scope}
            agents={agents}
            canManage={canManage}
            host={host}
            query={search ?? ''}
            resource={resource}
            archivingId={archivingId}
            translate={translate}
          />
          {pendingRemoval && (
            <ConfirmationDialog
              key={pendingRemoval.id}
              title={
                removingBinding
                  ? translate('todo.project_remove_binding_title', '将智能体移出项目？')
                  : translate('todo.delete_project_agent_title', '删除项目智能体？')
              }
              subject={pendingRemoval.displayName}
              description={
                removingBinding
                  ? translate(
                      'todo.project_remove_binding_hint',
                      '仅移除项目关联，保留源智能体、已有任务和执行历史。若它协助其他智能体，请先在对应智能体下调整分工。'
                    )
                  : translate(
                      'todo.delete_project_agent_hint',
                      '将删除此项目中的智能体配置。已有任务和执行历史会保留。若它协助其他智能体，请先在对应智能体下调整分工。'
                    )
              }
              labels={{
                cancel: translate('common.cancel', '取消'),
                confirm: removingBinding
                  ? translate('todo.project_remove_binding', '移出项目')
                  : translate('todo.delete_project_agent', '删除'),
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
