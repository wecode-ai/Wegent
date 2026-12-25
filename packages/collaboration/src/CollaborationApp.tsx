import { Button as ControlButton } from './markdown/Button'
import { milestonePageProps } from './collaborationAppMilestoneFilter'
import {
  collaborationAppProjectViewCatalog,
  resolveCollaborationAppProjectView,
} from './collaborationAppProjectViews'
import { useMilestones, milestoneVisibilityScope } from './milestones/useMilestones'
import { useMilestoneFilter } from './milestones/useMilestoneFilter'
import { MilestoneBulkAction } from './milestones/MilestoneBulkAction'
import { MilestonesPage } from './milestones/MilestonesPage'
import { MilestonePicker } from './milestones/MilestonePicker'
import { milestoneMessages } from './milestones/messages'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { projectStatuses } from './board'
import { useCollaborationTemplateStore } from './templates/context'
import { bulkIssueStatus } from './platform/bulkIssueStatus'
import { runnerEnvironmentError } from './execution-environment/runnerEnvironmentError'
import { BrowserTaskDrafts } from './issue-detail/BrowserTaskDrafts'
import { issuePriorityLabels } from './issue-detail/issueEditorSupport'
import { saveProjectBoardViews } from './project-board/saveProjectBoardViews'
import { RuntimeConfigurationProvider } from './runtime-profile/RuntimeConfigurationProvider'
import { useMemo, useState } from 'react'
import { InvitedIssuePanel } from './issue-detail/InvitedIssuePanel'

import { collaborationMessages, createCollaborationTranslator } from './i18n'
import { collaborationTestIds } from './testIds'
import { IssueDetail } from './IssueDetail'
import {
  IssueDescriptionLoadContext,
  IssueDescriptionLoadNotice,
} from './issue-detail/IssueDescriptionLoad'
import { IssueExecutionEnvironmentNotice } from './execution-environment/IssueExecutionEnvironmentNotice'
import { useProjectExecutionEnvironmentReadiness } from './execution-environment/issueEnvironmentReadiness'
import { renderCollaborationAppArchiveDialogs } from './collaborationAppArchiveDialogs'
import { useCollaborationAppState } from './useCollaborationAppState'
import type { CollaborationAppProps } from './collaborationAppTypes'
export type { CollaborationIssueDetailRenderContext } from './collaborationAppTypes'
import { CollaborationProjectViewShell, ProjectLoadingSkeleton } from './project-shell'
import { ProjectCalendarView, ProjectGanttView } from './project-schedule/ProjectScheduleViews'
import { useProjectScheduleViewOptions } from './project-schedule/useProjectScheduleViewOptions'
import { CollaborationFilesAdapter } from './web-adapter/CollaborationFilesAdapter'
import { MyWorkAdapter } from './web-adapter/MyWorkAdapter'
import { ProjectBoardAdapter } from './web-adapter/ProjectBoardAdapter'
import { WorkspaceProjectsHomeAdapter } from './web-adapter/WorkspaceProjectsHomeAdapter'
import type { CollaborationAssignment, CollaborationIssue, CollaborationView } from './types'
import { executeStandardCloudBoardMutation } from './project-board/useStandardCloudBoardController'
import { useCollaborationWorkspaceController } from './workspace-controller'
import { canDelegateIssueInProject, canEditCollaborationIssue } from './permissions'
import { ProjectMemberDispatch } from './project-board/ProjectMemberDispatch'
import { renderCollaborationAppCreateDialogs } from './collaborationAppCreateDialogs'
import { ProjectIssueTable, useIssueAssignmentsByIssueId } from './platform'
import { renderCollaborationAppSettings } from './collaborationAppSettings'

const emptyIssues: CollaborationIssue[] = []

export function CollaborationApp({
  participationUserId,
  parentGroupingEnabled = false,
  api,
  host,
  initialProject,
  locale = 'zh-CN',
  pollIntervalMs = 15_000,
  createProjectRequestKey = 0,
  refreshProjectRequestKey = 0,
  showProjectBack = true,
  issueArchiveEnabled = false,
  normalizePastedFiles,
  onProjectChange,
  onCreateTask,
  onPrepareIssueArchive,
  renderBoardIssueCard,
  renderIssueDetail,
  isIssueRunning,
}: CollaborationAppProps) {
  const messages = collaborationMessages[locale]
  const templateStore = useCollaborationTemplateStore()
  const translate = useMemo(() => createCollaborationTranslator(locale), [locale])
  const { state, commands } = useCollaborationWorkspaceController({
    api,
    location: host.location,
    initialProject,
    onProjectChange,
    messages,
    myWorkEnabled: host.capabilities.myWork === true,
    loadDefaultIssueCollections: !renderIssueDetail,
    pollIntervalMs,
    notify: (message, kind) => host.notify?.(message, kind),
  })
  const {
    projects,
    myWork,
    projectItems,
    projectMembers,
    project: loadedProject,
    issues: loadedIssues,
    members,
    agents,
    selectedIssue,
    selectedIssueLoad,
    comments,
    assignments,
    executions,
    taskBindings,
    loading,
    error,
  } = state
  const issueUnavailable =
    selectedIssueLoad?.status === 'unavailable' && selectedIssueLoad.issueId === host.location.issueId
  const project = issueUnavailable ? null : loadedProject
  const issues = issueUnavailable ? emptyIssues : loadedIssues
  const openingIssue =
    !selectedIssue && selectedIssueLoad?.issueId === host.location.issueId
      ? selectedIssueLoad
      : null
  const descriptionLoad =
    selectedIssue &&
    (selectedIssue.detail_loaded === false ||
      (selectedIssueLoad?.status === 'failed' && selectedIssueLoad.issueId === selectedIssue.id))
      ? {
          issueId: selectedIssue.id,
          bodyMissing: selectedIssue.detail_loaded === false,
          retry:
            selectedIssueLoad?.status === 'failed' && selectedIssueLoad.issueId === selectedIssue.id
              ? () => void commands.loadSelectedIssue(selectedIssue.id)
              : null,
        }
      : null
  const milestonesEnabled = Boolean(
    api.milestones && project && ['local', 'backend'].includes(project.task_provider)
  )
  const projectViewCatalog = useMemo(
    () =>
      collaborationAppProjectViewCatalog(
        messages,
        milestoneMessages[locale].title,
        milestonesEnabled
      ),
    [messages, locale, milestonesEnabled]
  )
  const projectViewNavigation = useMemo(
    () =>
      !loading && project && String(project.id) === String(host.location.projectId)
        ? resolveCollaborationAppProjectView(project, host.location.view, projectViewCatalog)
        : undefined,
    [loading, project, host.location.projectId, host.location.view, projectViewCatalog]
  )
  const { assignmentsByIssueId, replaceIssueAssignments } = useIssueAssignmentsByIssueId({
    assignmentsApi: api.assignments,
    issues,
    enabled: project !== null && host.location.view === 'table',
  })
  const environmentReadiness = useProjectExecutionEnvironmentReadiness({
    api,
    project,
  })
  const scheduleView = useProjectScheduleViewOptions(project)
  function restoreScheduleOptions() {
    if (!project) return
    void scheduleView
      .restore(async () => {
        const latest = await api.projects.get(project.id)
        if (latest.version > project.version) commands.replaceProject(latest)
      })
      .catch(() => host.notify?.(messages.loadFailed, 'error'))
  }
  const {
    createProjectOpen,
    setCreateProjectOpen,
    issueBoard,
    setIssueBoard,
    createIssueOpen,
    setCreateIssueOpen,
    createIssueDefaults,
    setCreateIssueDefaults,
    settingsSectionId,
    setSettingsSectionId,
    appState,
    archiveIssueTargets,
    archiveIssueBusy,
    archiveIssueError,
    archiveDrawerOpen,
    archivedIssues,
    archiveNextCursor,
    archiveDrawerLoading,
    archiveDrawerError,
    restoringIssueId,
    savingScheduleView,
    saveScheduleView,
    confirmIssueArchive,
    closeIssueArchive,
    loadArchivedIssues,
    openArchiveDrawer,
    closeArchiveDrawer,
    restoreArchivedIssue,
  } = useCollaborationAppState(
    {
      api,
      project,
      projects,
      issues,
      host,
      commands,
      refreshProjectRequestKey,
      messages,
      translate,
      onPrepareIssueArchive,
      acceptProjectOptions: scheduleView.acceptProjectOptions,
      projectViewNavigation,
    },
    createProjectRequestKey
  )
  const canSaveScheduleView =
    project?.project_store === 'local' ||
    project?.access_role === 'Owner' ||
    project?.access_role === 'Maintainer'
  const [issueOpenRequest, setIssueOpenRequest] = useState<{
    issueId: string
    sequence: number
  } | null>(null)
  const openIssue = (next: Parameters<typeof host.navigate>[0] & { issueId: string }) => {
    setIssueOpenRequest(current => ({
      issueId: next.issueId,
      sequence: (current?.sequence ?? 0) + 1,
    }))
    host.navigate(next)
  }
  const requestIssueCreate = () => {
    if (!project) return
    setCreateIssueDefaults(undefined)
    setCreateIssueOpen(true)
  }
  const requestIssueArchive = (issue: CollaborationIssue) => appState.requestIssueArchive([issue])
  const navigateView = (view: CollaborationView) => {
    host.navigate({
      projectId: project?.id ?? null,
      issueId: null,
      view,
      projectSettingsSection: view === 'manage' ? settingsSectionId : null,
    })
  }
  const issueArchiveAvailable = issueArchiveEnabled
  const environmentNotice = project ? (
    <IssueExecutionEnvironmentNotice
      canManage={project.access_role === 'Owner' || project.access_role === 'Maintainer'}
      onOpenEnvironmentSettings={() =>
        host.navigate({
          projectId: project.id,
          issueId: null,
          view: 'manage',
          projectSettingsSection: 'environments',
        })
      }
      readiness={environmentReadiness}
      translate={translate}
    />
  ) : null

  const milestoneFilter = useMilestoneFilter(project?.id, host.location.view, issues)
  const { value: currentMilestoneFilter, filteredIssues } = milestoneFilter
  const milestoneLabels = milestoneMessages[locale]
  const boardMilestones = useMilestones(
    api.milestones,
    project?.id ?? '',
    milestonesEnabled && ['board', 'table'].includes(host.location.view),
    issues.map(issue => `${issue.id}:${issue.version}`).join('|'),
    project ? milestoneVisibilityScope(project) : ''
  )
  const hasHeaderCreateAction =
    host.location.view === 'board' ||
    host.location.view === 'calendar' ||
    host.location.view === 'gantt'
  const milestoneFilterControl =
    milestonesEnabled && project ? (
      <div className="min-w-0 max-w-full shrink-0">
        <MilestonePicker
          api={api.milestones}
          query={boardMilestones}
          projectId={project.id}
          value={currentMilestoneFilter}
          onChange={milestoneFilter.select}
          label={milestoneLabels.title}
          searchLabel={milestoneLabels.search}
          emptyLabel={milestoneLabels.noMatches}
          noneLabel={milestoneLabels.none}
          allLabel={milestoneLabels.all}
          errorLabel={milestoneLabels.error}
          retryLabel={milestoneLabels.retry}
          onMissingValue={milestoneFilter.clear}
          compact
          testId="milestone-filter"
        />
      </div>
    ) : null

  const renderIssueTable = (
    tableIssues: CollaborationIssue[],
    view: CollaborationView,
    tableAssignments: Record<string, CollaborationAssignment[]> = assignmentsByIssueId,
    options: { emptyLabel?: string; milestoneId?: string } = {}
  ) => {
    if (!project) return null
    return (
      <ProjectIssueTable
        issues={tableIssues}
        toolbarAction={view === 'table' ? milestoneFilterControl : null}
        renderBulkActions={
          milestonesEnabled
            ? selected => (
                <MilestoneBulkAction
                  api={api}
                  projectId={project.id}
                  issues={selected}
                  locale={locale}
                  onUpdated={commands.replaceIssue}
                />
              )
            : undefined
        }
        assignmentsByIssueId={tableAssignments}
        emptyLabel={options.emptyLabel ?? messages.noIssues}
        issueLabel={messages.issueTitle}
        statusLabel={messages.issueStatus}
        priorityColumn={{
          label: messages.issuePriority,
          values: issuePriorityLabels(translate),
        }}
        assignmentsLabel={messages.assignments}
        executionLabel={messages.executionStatus}
        translate={translate}
        updatedLabel={messages.updatedAt}
        startAtLabel={messages.startTime}
        dueAtLabel={messages.endTime}
        projectKey={project.project_key}
        searchPlaceholder={messages.searchIssues}
        createLabel={messages.createIssue}
        allLabel={locale === 'zh-CN' ? '全部' : 'All'}
        tagLabel={messages.issueTags}
        actionsLabel={translate('common.actions', '操作')}
        deleteLabel={translate('todo.archive_issue', '归档任务')}
        selectAllLabel={
          locale === 'zh-CN' ? '选择当前筛选结果中的全部任务' : 'Select all visible issues'
        }
        selectIssueLabel={locale === 'zh-CN' ? '选择任务' : 'Select issue'}
        selectedLabel={locale === 'zh-CN' ? '项已选择' : 'selected'}
        batchStatusLabel={locale === 'zh-CN' ? '批量修改状态' : 'Change status'}
        batchApplyLabel={locale === 'zh-CN' ? '应用' : 'Apply'}
        batchDeleteLabel={locale === 'zh-CN' ? '批量归档' : 'Archive selected'}
        availableStatuses={projectStatuses(project, messages, translate).map(status => status.id)}
        onDelete={issueArchiveAvailable ? requestIssueArchive : undefined}
        onBulkDelete={issueArchiveAvailable ? appState.requestIssueArchive : undefined}
        batchFailedLabel={translate(
          'todo.batch_status_failed',
          '部分任务更新失败，请查看以下原因并重试。'
        )}
        onBulkStatusChange={(selectedIssues, status) =>
          bulkIssueStatus(
            selectedIssues,
            issue =>
              commands.updateIssue(
                issue.id,
                { version: issue.version, status },
                { throwOnError: true }
              ),
            error => runnerEnvironmentError(error, translate) ?? messages.saveFailed
          )
        }
        statusName={status =>
          projectStatuses(project, messages, translate).find(candidate => candidate.id === status)
            ?.name ?? status
        }
        onCreate={
          options.milestoneId
            ? () => {
                setCreateIssueDefaults({
                  status: project.board_config?.statuses?.[0]?.id ?? 'inbox',
                  tags: [],
                  parent: null,
                  milestoneId: options.milestoneId,
                  draftScope: `milestone:${options.milestoneId}`,
                })
                setCreateIssueOpen(true)
              }
            : requestIssueCreate
        }
        onOpen={issue =>
          openIssue({
            projectId: project.id,
            issueId: issue.id,
            view,
          })
        }
      />
    )
  }

  if (issueUnavailable) {
    return (
      <section className="collaboration-app" data-testid={collaborationTestIds.root}>
        <div className="collaboration-empty-project" data-testid="issue-unavailable" role="status">
          <div className="collaboration-empty-project-content">
            <h2>{messages.issueUnavailable}</h2>
            <p>{messages.issueUnavailableHint}</p>
            <ControlButton
              type="button"
              variant="outline"
              data-testid="issue-unavailable-home"
              onClick={() => host.navigate({ projectId: null, issueId: null, view: 'board', rootView: 'home' })}
            >
              {messages.projects}
            </ControlButton>
          </div>
        </div>
      </section>
    )
  }

  if (selectedIssue?.invited_only) {
    return (
      <InvitedIssuePanel
        key={selectedIssue.id}
        issue={selectedIssue}
        requestedIssueId={host.location.issueId}
        onViewed={host.onInvitedIssueViewed}
        className="collaboration-app collaboration-app-project issue-drawer-workspace"
        data-testid={collaborationTestIds.root}
      >
        <IssueDescriptionLoadContext.Provider value={descriptionLoad}>
          <IssueDetail
            api={api}
            issue={selectedIssue}
            allIssues={[selectedIssue]}
            comments={comments}
            assignments={assignments}
            messages={messages}
            translate={translate}
            onClose={() => {
              commands.clearSelectedIssue()
              host.navigate({
                ...host.location,
                projectId: null,
                issueId: null,
              })
            }}
            onChange={commands.replaceIssue}
            onRead={commands.confirmIssueRead}
            onCommentsChange={next => commands.replaceComments(selectedIssue.id, next)}
            onConflict={async () => {
              await commands.loadSelectedIssue(selectedIssue.id)
            }}
            onError={() => commands.reportError(messages.loadFailed)}
          />
        </IssueDescriptionLoadContext.Provider>
      </InvitedIssuePanel>
    )
  }

  if (loading) {
    return (
      <ProjectLoadingSkeleton
        testId={collaborationTestIds.root}
        label={messages.loading}
        layout={
          host.location.projectId &&
          (host.location.view === 'board' ||
            host.location.view === 'calendar' ||
            host.location.view === 'gantt')
            ? 'board'
            : 'list'
        }
      />
    )
  }

  return (
    <RuntimeConfigurationProvider api={api} project={project} locale={locale}>
      <BrowserTaskDrafts runtime={api.runtime}>
        <section
          className={`collaboration-app${project ? ' collaboration-app-project issue-drawer-workspace' : ''}`}
          data-testid={collaborationTestIds.root}
        >
          {error && (
            <div className="collaboration-alert" role="alert" data-testid="collaboration-error">
              {error}
            </div>
          )}
          {openingIssue ? (
            <IssueDescriptionLoadNotice
              className="collaboration-alert"
              translate={translate}
              retry={
                openingIssue.status === 'failed'
                  ? () => void commands.loadSelectedIssue(openingIssue.issueId)
                  : null
              }
            />
          ) : null}
          {!project && host.capabilities.myWork === true && host.location.rootView === 'my-work' ? (
            <MyWorkAdapter
              items={myWork}
              locale={locale}
              onBack={() =>
                host.navigate({
                  projectId: null,
                  issueId: null,
                  view: 'board',
                  rootView: 'home',
                })
              }
              onSelectItem={item =>
                openIssue({
                  projectId: item.cloud_project_id,
                  issueId: item.id,
                  view: 'board',
                })
              }
            />
          ) : !project ? (
            <WorkspaceProjectsHomeAdapter
              projects={projects}
              projectItems={projectItems}
              projectMembers={projectMembers}
              myWork={host.capabilities.myWork === true ? myWork : []}
              onCreateProject={() => setCreateProjectOpen(true)}
              onSelectProject={nextProject =>
                host.navigate({
                  projectId: nextProject.id,
                  issueId: null,
                  view: 'board',
                })
              }
              onManageProject={nextProject =>
                host.navigate({
                  projectId: nextProject.id,
                  issueId: null,
                  view: 'manage',
                })
              }
              onOpenMyWork={
                host.capabilities.myWork === true
                  ? () =>
                      host.navigate({
                        projectId: null,
                        issueId: null,
                        view: 'board',
                        rootView: 'my-work',
                      })
                  : undefined
              }
              onUnavailable={() => commands.reportError(messages.capabilitiesUnavailable)}
              locale={locale}
            />
          ) : (
            <CollaborationProjectViewShell
              project={project}
              view={host.location.view}
              labels={projectViewCatalog.labels}
              extensions={[
                {
                  ...projectViewCatalog.extensions.milestones,
                  content:
                    host.location.view === 'milestones' ? (
                      <MilestonesPage
                        key={project.id}
                        api={api}
                        project={project}
                        issues={issues}
                        locale={locale}
                        {...milestonePageProps(milestoneFilter, project.id, commands)}
                        onOpenArchive={issueArchiveAvailable ? openArchiveDrawer : undefined}
                        renderIssues={(linkedIssues, linkedAssignments, emptyLabel, milestoneId) =>
                          renderIssueTable(linkedIssues, 'milestones', linkedAssignments, {
                            emptyLabel,
                            milestoneId,
                          })
                        }
                      />
                    ) : null,
                },
                {
                  ...projectViewCatalog.extensions.calendar,
                  content: (
                    <ProjectCalendarView
                      issues={issues}
                      locale={locale}
                      statuses={projectStatuses(project, messages, translate)}
                      viewOptions={scheduleView.options}
                      hasPersonalViewOptions={scheduleView.hasPersonalOverride}
                      savingProjectViewOptions={savingScheduleView}
                      onViewOptionsChange={scheduleView.changeOptions}
                      onResetViewOptions={restoreScheduleOptions}
                      onSaveProjectViewOptions={canSaveScheduleView ? saveScheduleView : undefined}
                      onOpen={issue =>
                        openIssue({
                          projectId: project.id,
                          issueId: issue.id,
                          view: 'calendar',
                        })
                      }
                      onSchedule={async (issue, range) => {
                        await commands.updateIssue(issue.id, {
                          version: issue.version,
                          startAt: range.startAt,
                          dueAt: range.dueAt,
                        })
                      }}
                    />
                  ),
                },
                {
                  ...projectViewCatalog.extensions.gantt,
                  content: (
                    <ProjectGanttView
                      issues={issues}
                      locale={locale}
                      statuses={projectStatuses(project, messages, translate)}
                      viewOptions={scheduleView.options}
                      hasPersonalViewOptions={scheduleView.hasPersonalOverride}
                      savingProjectViewOptions={savingScheduleView}
                      onViewOptionsChange={scheduleView.changeOptions}
                      onResetViewOptions={restoreScheduleOptions}
                      onSaveProjectViewOptions={canSaveScheduleView ? saveScheduleView : undefined}
                      onOpen={issue =>
                        openIssue({
                          projectId: project.id,
                          issueId: issue.id,
                          view: 'gantt',
                        })
                      }
                      onSchedule={async (issue, range) => {
                        await commands.updateIssue(issue.id, {
                          version: issue.version,
                          startAt: range.startAt,
                          dueAt: range.dueAt,
                        })
                      }}
                    />
                  ),
                },
              ]}
              testIds={projectViewCatalog.testIds}
              switcherAriaLabel={messages.title}
              compactSwitcherIcon={<span aria-hidden="true">▾</span>}
              onViewChange={view => navigateView(view as CollaborationView)}
              assistantOpen={false}
              backAction={
                showProjectBack ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className="relative z-10 mr-2 flex h-8 items-center rounded-lg px-2 text-sm text-text-secondary hover:bg-muted hover:text-text-primary"
                    data-testid="collaboration-project-back"
                    onClick={() =>
                      host.navigate({
                        projectId: null,
                        issueId: null,
                        view: 'board',
                      })
                    }
                    aria-label={messages.back}
                  >
                    ←
                  </ControlButton>
                ) : undefined
              }
              embedded
              hasCreateAction={hasHeaderCreateAction}
              sidebarCollapsed={false}
              compactTitle={project.name}
              title={
                <span className="collaboration-project-heading">
                  <strong>{project.name}</strong>
                  <small>
                    {locale === 'zh-CN' ? '协作项目' : 'Collaboration project'} · {members.length}{' '}
                    {locale === 'zh-CN' ? '位成员' : 'members'}
                  </small>
                </span>
              }
              titleIcon={
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-indigo-500/10 text-xs font-semibold text-indigo-600">
                  {project.project_key.slice(0, 2)}
                </span>
              }
              renderRightActions={({ actionRefs, showLabels }) => (
                <>
                  {host.renderProjectHeaderAction?.(project)}
                  {hasHeaderCreateAction &&
                    project.project_store === 'backend' &&
                    canDelegateIssueInProject(project) &&
                    api.projects.createMemberDispatch && (
                      <ProjectMemberDispatch
                        key={JSON.stringify([project.id, project.current_user_id])}
                        projectId={project.id}
                        locale={locale}
                        members={members}
                        dispatch={api.projects.createMemberDispatch}
                        onCreated={issueId => {
                          openIssue({ projectId: project.id, issueId, view: host.location.view })
                          void commands.loadProjectSnapshot(project.id, { invalidate: true })
                        }}
                      />
                    )}
                  {hasHeaderCreateAction ? (
                    <ControlButton
                      variant="primary"
                      ref={actionRefs.add}
                      type="button"
                      className="relative z-10 ml-2 flex h-8 items-center gap-1.5 whitespace-nowrap rounded-lg bg-text-primary px-3 text-sm font-medium text-background"
                      data-testid={collaborationTestIds.createIssue}
                      aria-label={messages.createIssue}
                      onClick={requestIssueCreate}
                    >
                      <span aria-hidden="true">＋</span>
                      {showLabels ? messages.createIssue : null}
                    </ControlButton>
                  ) : null}
                  {host.projectActions?.map(action => (
                    <ControlButton
                      variant="outline"
                      type="button"
                      className="relative z-10 ml-2 flex h-8 items-center gap-1.5 rounded-lg border border-border bg-background px-3 text-sm text-text-primary hover:bg-muted"
                      data-testid={action.testId}
                      aria-label={action.label}
                      key={action.id}
                      onClick={() => action.invoke(project)}
                    >
                      {action.renderIcon?.()}
                      {showLabels ? action.label : null}
                    </ControlButton>
                  ))}
                </>
              )}
              slots={{
                board: (
                  <div className="relative flex min-h-0 min-w-0 flex-1">
                    <ProjectBoardAdapter
                      projectApi={api.projects}
                      onProjectMigrated={commands.replaceProject}
                      participationUserId={participationUserId}
                      isIssueRunning={isIssueRunning}
                      parentGroupingEnabled={parentGroupingEnabled}
                      emptyState={
                        <div
                          className="collaboration-empty-project"
                          data-testid="collaboration-empty-project"
                        >
                          <div className="collaboration-empty-project-content">
                            <span className="collaboration-empty-project-icon">◇</span>
                            <span className="collaboration-empty-project-progress">
                              {messages.emptyProjectProgress}
                            </span>
                            <h2>{messages.emptyProjectTitle}</h2>
                            <p>{messages.emptyProjectHint}</p>
                            <ControlButton
                              variant="unstyled"
                              type="button"
                              className="collaboration-primary-button"
                              data-testid="collaboration-empty-project-create"
                              onClick={requestIssueCreate}
                            >
                              {messages.createIssue}
                            </ControlButton>
                            <div className="collaboration-empty-project-flow">
                              {[
                                [
                                  messages.emptyProjectStepIssue,
                                  messages.emptyProjectStepIssueHint,
                                ],
                                [
                                  messages.emptyProjectStepAssign,
                                  messages.emptyProjectStepAssignHint,
                                ],
                                [
                                  messages.emptyProjectStepDeliver,
                                  messages.emptyProjectStepDeliverHint,
                                ],
                              ].map(([title, hint]) => (
                                <div key={title}>
                                  <strong>{title}</strong>
                                  <small>{hint}</small>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      }
                      filterAction={milestoneFilterControl}
                      toolbarAction={host.renderBoardToolbarAction?.(project)}
                      onMarkRead={issue => void commands.markIssueRead(issue)}
                      runtime={api.runtime}
                      previewDisabled={Boolean(selectedIssue)}
                      translate={translate}
                      agents={agents ?? []}
                      boardError={error}
                      project={project}
                      issues={filteredIssues}
                      allIssues={issues}
                      milestones={boardMilestones.items}
                      onOpenChildren={milestoneFilter.openChildren}
                      onCurrentParentIdChange={milestoneFilter.changeParent}
                      members={members ?? []}
                      statuses={projectStatuses(project, messages, translate)}
                      taskBindings={taskBindings}
                      labels={{
                        noIssues: messages.noIssues,
                        noPriority: translate('todo.priority_none', '无优先级'),
                        search: messages.searchIssues,
                        groupBy: messages.groupBy,
                        groupStatus: messages.groupStatus,
                        groupPriority: messages.groupPriority,
                        groupAssignee: messages.groupAssignee,
                        groupTag: messages.groupTag,
                        unassigned: messages.unassigned,
                        noTag: messages.noTag,
                      }}
                      onOpen={(issue, board) => {
                        setIssueBoard(
                          board
                            ? {
                                issueId: issue.id,
                                projectId: project.id,
                                board,
                              }
                            : null
                        )
                        openIssue({
                          projectId: project.id,
                          issueId: issue.id,
                          view: 'board',
                        })
                      }}
                      onMove={async (issue, mutation) => {
                        await executeStandardCloudBoardMutation({
                          item: issue,
                          mutation,
                          commands: {
                            update: async (target, input) => {
                              const updated = await commands.updateIssue(
                                target.id,
                                {
                                  version: target.version,
                                  position: input.position,
                                  ...(input.status !== undefined ? { status: input.status } : {}),
                                  ...(input.priority !== undefined
                                    ? {
                                        priority: input.priority as CollaborationIssue['priority'],
                                      }
                                    : {}),
                                  ...(input.tags !== undefined ? { tags: input.tags } : {}),
                                  ...(input.assignee_user_id !== undefined
                                    ? {
                                        assigneeUserId: input.assignee_user_id,
                                      }
                                    : {}),
                                  ...(input.assignee_agent_id !== undefined
                                    ? {
                                        assigneeAgentId: input.assignee_agent_id,
                                      }
                                    : {}),
                                  ...(input.assignee_team_id !== undefined
                                    ? {
                                        assigneeTeamId: input.assignee_team_id,
                                      }
                                    : {}),
                                },
                                { throwOnError: true }
                              )
                              if (!updated) throw new Error(messages.saveFailed)
                              return updated
                            },
                            assign: async (target, assignment) => {
                              const updated = await commands.assignIssue(
                                String(project.id),
                                target.id,
                                {
                                  version: target.version,
                                  ...assignment,
                                }
                              )
                              if (!updated) throw new Error(messages.saveFailed)
                              return updated
                            },
                            refreshOrder: async target => {
                              await commands.loadProjectSnapshot(target.cloud_project_id, {
                                invalidate: true,
                                throwOnError: true,
                              })
                            },
                          },
                        })
                      }}
                      onCreateIssue={requestIssueCreate}
                      onCreateUnmatchedIssue={defaults => {
                        setCreateIssueDefaults(defaults)
                        setCreateIssueOpen(true)
                      }}
                      onDeleteIssue={issueArchiveAvailable ? requestIssueArchive : undefined}
                      onArchiveCompleted={
                        issueArchiveAvailable ? appState.requestIssueArchive : undefined
                      }
                      onOpenArchive={issueArchiveAvailable ? openArchiveDrawer : undefined}
                      onSaveViews={async (boardViews, settings) => {
                        await saveProjectBoardViews({
                          api: api.projects,
                          projectId: project.id,
                          version: project.version,
                          config: boardViews,
                          settings,
                          accept: commands.replaceProject,
                          translate,
                        })
                      }}
                      renderIssueCard={
                        renderBoardIssueCard
                          ? context =>
                              renderBoardIssueCard({
                                ...context,
                                onMarkRead: async () => {
                                  await commands.markIssueRead(context.issue)
                                },
                              })
                          : undefined
                      }
                    />
                  </div>
                ),
                table: (
                  <div className="collaboration-project-content">
                    {renderIssueTable(filteredIssues, 'table')}
                  </div>
                ),
                files: (
                  <div className="collaboration-project-content">
                    <CollaborationFilesAdapter api={api} project={project} locale={locale} />
                  </div>
                ),
                manage: renderCollaborationAppSettings({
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
                }),
              }}
            />
          )}
          {renderCollaborationAppCreateDialogs({
            api,
            project,
            host,
            commands,
            locale,
            allIssues: issues,
            environmentNotice,
            environmentReadiness: environmentReadiness.kind,
            messages,
            translate,
            normalizePastedFiles,
            createProjectOpen,
            setCreateProjectOpen,
            createIssueOpen,
            setCreateIssueOpen,
            createIssueDefaults,
          })}
          {selectedIssue && project ? (
            <IssueDescriptionLoadContext.Provider value={descriptionLoad}>
              {renderIssueDetail ? (
                renderIssueDetail({
                  commentBoard:
                    issueBoard?.issueId === selectedIssue.id && issueBoard.projectId === project.id
                      ? issueBoard.board
                      : undefined,
                  api,
                  project,
                  issue: selectedIssue,
                  allIssues: issues,
                  assignments,
                  taskBindings: taskBindings.filter(
                    binding => binding.issueId === selectedIssue.id
                  ),
                  defaultAssistant: host.defaultAssistant,
                  onClose: () => {
                    commands.clearSelectedIssue()
                    host.navigate({
                      projectId: project.id,
                      issueId: null,
                      view: host.location.view,
                    })
                  },
                  onChange: commands.replaceIssue,
                  onRead: commands.confirmIssueRead,
                  onOpenRelatedIssue: related => {
                    if (
                      related.can_view_detail === false ||
                      related.cloud_project_id !== project.id
                    )
                      return
                    openIssue({
                      projectId: project.id,
                      issueId: related.id,
                      view: host.location.view,
                    })
                  },
                  onAddChild: canEditCollaborationIssue(selectedIssue)
                    ? () => {
                        setCreateIssueDefaults({
                          status: projectStatuses(project, messages, translate)[0]?.id ?? 'inbox',
                          tags: [],
                          draftScope: `child:${selectedIssue.id}`,
                          parent: selectedIssue,
                        })
                        setCreateIssueOpen(true)
                      }
                    : undefined,
                  onCreateTask: onCreateTask
                    ? () => onCreateTask(project, selectedIssue)
                    : undefined,
                  onDelete:
                    issueArchiveAvailable && canEditCollaborationIssue(selectedIssue)
                      ? () => requestIssueArchive(selectedIssue)
                      : undefined,
                })
              ) : (
                <IssueDetail
                  openRequestKey={
                    issueOpenRequest?.issueId === selectedIssue.id
                      ? String(issueOpenRequest.sequence)
                      : undefined
                  }
                  commentBoard={
                    issueBoard?.issueId === selectedIssue.id && issueBoard.projectId === project.id
                      ? issueBoard.board
                      : undefined
                  }
                  api={api}
                  project={project}
                  issue={selectedIssue}
                  allIssues={issues}
                  comments={comments}
                  assignments={assignments}
                  executions={executions}
                  members={members}
                  agents={agents}
                  defaultAssistant={host.defaultAssistant}
                  messages={messages}
                  translate={translate}
                  normalizePastedFiles={normalizePastedFiles}
                  onClose={() => {
                    commands.clearSelectedIssue()
                    host.navigate({
                      projectId: project.id,
                      issueId: null,
                      view: host.location.view,
                    })
                  }}
                  onChange={commands.replaceIssue}
                  onRead={commands.confirmIssueRead}
                  onCommentsChange={nextComments =>
                    commands.replaceComments(selectedIssue.id, nextComments)
                  }
                  onAssignmentsChange={nextAssignments => {
                    commands.replaceAssignments(selectedIssue.id, nextAssignments)
                    replaceIssueAssignments(selectedIssue.id, nextAssignments)
                  }}
                  onCreateTask={
                    onCreateTask ? () => onCreateTask(project, selectedIssue) : undefined
                  }
                  onDelete={
                    issueArchiveAvailable && canEditCollaborationIssue(selectedIssue)
                      ? () => requestIssueArchive(selectedIssue)
                      : undefined
                  }
                  onConflict={commands.refreshSelectedIssue}
                  onError={() => commands.reportError(messages.saveFailed)}
                />
              )}
            </IssueDescriptionLoadContext.Provider>
          ) : null}
          {renderCollaborationAppArchiveDialogs({
            archiveIssueTargets,
            archiveIssueBusy,
            archiveIssueError,
            archiveDrawerOpen,
            archivedIssues,
            archiveNextCursor,
            archiveDrawerLoading,
            archiveDrawerError,
            restoringIssueId,
            confirmIssueArchive,
            closeIssueArchive,
            loadArchivedIssues,
            closeArchiveDrawer,
            restoreArchivedIssue,
            issues,
            translate,
          })}
        </section>
      </BrowserTaskDrafts>
    </RuntimeConfigurationProvider>
  )
}
