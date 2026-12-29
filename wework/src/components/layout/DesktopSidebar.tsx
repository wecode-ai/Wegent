import { OpenWorkspacePageAction } from '@/features/workspace-tabs/OpenWorkspacePageAction'
import { buildRuntimeTaskRoute } from '@/lib/navigation'
import { AssistantNavigationBadge, DesktopViewNavigation } from './DesktopViewNavigation'
import { SidebarSearchButton } from './SidebarSearchButton'
import { SidebarTools } from './SidebarTools'
import { SidebarToolContext } from './sidebarToolContext'
import { StandInSidebar } from '@/features/todo/StandInSidebar'
import { useUnifiedWorkspace } from '@/features/workspace-tabs/useUnifiedWorkspace'
import { SidebarTaskRenameProvider } from './SidebarTaskRename'
import type { RuntimeSidebarDelegationGroup } from './runtimeSidebarDelegationTree'
import { SidebarDeviceList } from './SidebarDeviceList'
import { useSidebarDeviceLabels, useTaskDeviceActions } from './useSidebarDevices'
import { getSidebarDeviceIndex, indexSidebarTasks, orderSidebarGroups } from './sidebarDeviceGroups'
import { standaloneTaskTargets } from '@/lib/workbench-device'
import { memo, useMemo, useRef, useState, type ReactNode } from 'react'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Archive, FolderPlus, Plus, UserRound } from 'lucide-react'
import {
  DesktopSidebarArchiveDialogs,
  DesktopSidebarProjectEditDialogs,
  DesktopSidebarReleaseNotesDialog,
  DesktopSidebarStandaloneDialog,
} from './DesktopSidebarDialogs'
import { DesktopSidebarProjectCreateMenu } from './DesktopSidebarProjectCreateMenu'

import { ActionMenu } from '@/components/common/ActionMenu'

import { Tooltip } from '@/components/ui/tooltip'

import { getRuntimeTaskReminderItemKey } from '@/features/workbench/runtimeTaskReminders'
import { getRuntimeTaskThreadId } from '@/features/workbench/workbenchRuntimeHelpers'

import { navigateTo } from '@/lib/navigation'
import { isElectronRuntime } from '@/lib/runtime-environment'
import { cn } from '@/lib/utils'

import { getRuntimeProjectSidebarStateKey } from '@/lib/runtime-project-state'
import { SidebarWorklistsScroll } from './SidebarWorklistsScroll'

import { DesktopSidebarAccount } from './DesktopSidebarAccount'
import { DesktopSidebarFrame } from './DesktopSidebarFrame'
import {
  DesktopSidebarHeader,
  DesktopSidebarNavItem,
  DesktopSidebarSectionHeader,
} from './DesktopSidebarPrimitives'
import { DesktopSidebarPrioritySection } from './DesktopSidebarPrioritySection'
import { DesktopSidebarTaskViewControlWithAttention } from './DesktopSidebarTaskViewControl'
import { DesktopWindowControls } from './DesktopWindowControls'
import { SidebarSortableList } from './SidebarSortableList'
import { getWorkbenchPaneKey } from './workbenchPaneIdentity'

import { runtimeSidebarScrollMetrics } from '@/features/workbench/runtimeSidebarDiagnostics'
import { isRuntimeTaskSelected } from './runtimeTaskSidebarHelpers'
import {
  EMPTY_SIDEBAR_LOCAL_TASK_PREVIEW,
  getNextSidebarLocalTaskVisibleLimit,
  getSidebarLocalTaskPreview,
} from './sidebarLocalTaskPreview'

import { SIDEBAR_HEADER_ICON_BUTTON_CLASS } from './paneHeaderStyles'
import {
  getDesktopSidebarStorageScope,
  getRuntimeTaskSortableId,
  getRuntimeTaskSplitGroup,
} from './desktopSidebarHelpers'
import { DesktopSidebarProjectList } from './DesktopSidebarProjectList'
import type { SidebarProject } from './sidebarDeviceGroups'
import { ProjectItem } from './DesktopSidebarProjectItem'
import { RuntimeTaskRow } from './DesktopSidebarTaskRow'
import { SidebarDelegatedTaskGroup } from './SidebarDelegatedTaskGroup'
import type { DesktopSidebarProps } from './desktopSidebarTypes'
import { LocalHarnessSessionRow, SidebarReleaseNotesCard } from './DesktopSidebarWidgets'
import { useDesktopSidebarModel } from './useDesktopSidebarModel'

const delegationGroupId = (group: RuntimeSidebarDelegationGroup) => group.key

export const DesktopSidebar = memo(function DesktopSidebar(props: DesktopSidebarProps) {
  // Keep tool dialogs mounted independently of the collapsible controls and worklist.
  const [toolDialog, setToolDialog] = useState<ReactNode>(null)
  return (
    <SidebarTaskRenameProvider
      scope={getDesktopSidebarStorageScope(props.user)}
      onRename={props.onRenameRuntimeTask}
    >
      <DesktopSidebarContent props={props} setToolDialog={setToolDialog} />
      {toolDialog}
    </SidebarTaskRenameProvider>
  )
})

const DesktopSidebarContent = memo(function DesktopSidebarContent({
  props,
  setToolDialog,
}: {
  props: DesktopSidebarProps
  setToolDialog: (dialog: ReactNode) => void
}) {
  const model = useDesktopSidebarModel(props)
  const worklistScrollTop = useRef(0)
  const {
    nowMs,
    containerTestId,
    collapsed,
    onPointerEnter,
    onPointerLeave,
    resizing,
    sidebarWidth,
    onToggleSidebar,
    onOpenSearch,
    t,
    selectedTaskViewAction,
    onToggleMyWork,
    taskView,
    priorityFilterActive,
    priorityAttentionIndex,
    priorityFilterShortcut,
    collapseReadShortcut,
    collapsedReadTaskKeys,
    selectTaskViewAction,
    collapseReadTaskView,
    togglePriorityTaskView,
    expandReadTaskView,
    onNewChat,
    onOpenStandIn,
    activeItem,
    sidebarWorklistsScrollRef,
    sidebarScrolled,
    paneDragOutsideSidebar,
    preserveLockedScrollPosition,
    sidebarScrollDiagnosticsRef,
    currentRuntimeTask,
    currentRuntimeTaskKey,
    currentRuntimeTaskRowVisible,
    runtimeWorkLoad,
    setSidebarScrolled,
    devices,
    sidebarNavigation,
    cloudWorkStatus,
    onAddRemoteDevice,
    onSelectStandaloneDevice,
    onOpenSettings,
    runtimeWorkLoadStatus,
    priorityView,
    priorityShowPinned,
    setPriorityShowPinned,
    onMarkRuntimeTaskRead,
    unreadPriorityTaskItems,
    onArchiveRuntimeTask,
    markAllPriorityTasksRead,
    openPriorityArchiveDialog,
    isArchivingPriority,
    splitGroupMemberships,
    visibleUnreadRuntimeTaskKeys,
    getRuntimeProjectStatus,
    onOpenRuntimeTask,
    onSetRuntimeTaskPinned,
    setRuntimeTaskPinnedOptimistically,
    pinnedTaskItems,
    pinnedProjects,
    visiblePinnedTaskItems,
    runningTaskKeys,
    waitingTaskKeys,
    taskTimeRange,
    onSelectTaskTimeRange,
    localChatTaskVisibleLimit,
    onShowMoreLocalChatTasks,
    onCollapseLocalChatTasks,
    localTasksCollapsed,
    onToggleLocalTasksCollapsed,
    onSetRuntimeProjectPinned,
    sidebarStateDeviceId,
    displayedExpandedProjectIds,
    localHarnessSessionsByProjectId,
    activeLocalHarnessSessionId,
    handleToggleProject,
    onStartNewProjectChat,
    onRemoveProject,
    onCreatePermanentWorktree,
    onReorderRuntimeProjects,
    onSetRuntimeProjectAppearance,
    onReorderRuntimeProjectTasks,
    openProjectEditor,
    onArchiveProjectConversations,
    onOpenLocalHarnessSession,
    onCloseLocalHarnessSession,
    displayedProjectsExpanded,
    sidebarProjects,
    setProjectsExpanded,
    onArchiveProjectsConversations,
    projectSectionArchiveCount,
    isArchivingProjectSection,
    setArchiveSectionMode,
    showOfflineDeviceItems,
    setShowOfflineDeviceItems,
    openProjectCreateDialog,
    projectCreateDialogOpen,
    showEmptyProjectCreateAction,
    regularSortableProjects,
    projectGroups,
    groupTasksByDevice,
    setGroupTasksByDevice,
    groupProjectsByDevice,
    setGroupProjectsByDevice,
    displayedChatsExpanded,
    standaloneLocalHarnessSessions,
    chatTaskItemsWithPinState,
    handleToggleChats,
    onArchiveChatConversations,
    chatSectionArchiveCount,
    isArchivingChatSection,
    onStartStandaloneChat,
    regularChatTaskItems,
    regularChatDelegationGroups,
    hasDelegatedChatGroups,
    projectDelegationGroupsById,
    expandedDelegationKeys,
    onToggleDelegationParent,
    onActivateDelegationParent,
    onActivateDelegationChild,
    installedReleaseNotes,
    setReleaseNotesDialogOpen,
    appUpdate,
    user,
    onLogout,
    settingsMenuRef,
    hideResizeHandle,
    handleResizeStart,
  } = model

  const unified = useUnifiedWorkspace()
  const search = onOpenSearch && <SidebarSearchButton onClick={onOpenSearch} />
  const taskViewProps = {
    action: selectedTaskViewAction,
    boardAvailable: Boolean(onToggleMyWork),
    boardActive: taskView === 'default-work-items',
    priorityActive: priorityFilterActive,
    attentionIndex: priorityAttentionIndex,
    unreadTaskKeys: visibleUnreadRuntimeTaskKeys,
    priorityShortcut: priorityFilterShortcut,
    collapseReadShortcut,
    hasCollapsedReadConversations: collapsedReadTaskKeys.size > 0,
    onSelect: selectTaskViewAction,
    onRun:
      selectedTaskViewAction === 'collapse-read'
        ? collapseReadTaskView
        : selectedTaskViewAction === 'board'
          ? () => onToggleMyWork?.()
          : togglePriorityTaskView,
    onExpandReadConversations: expandReadTaskView,
  }
  const newTask = (
    <DesktopSidebarNavItem
      icon={Plus}
      label={t('workbench.new_task')}
      testId="new-chat-button"
      onClick={onNewChat}
    />
  )

  const deviceIndex = getSidebarDeviceIndex(devices)
  const hasLocalSessions = standaloneLocalHarnessSessions.length > 0
  const taskTargets = standaloneTaskTargets(devices)
  const taskIndex = useMemo(
    () =>
      priorityFilterActive
        ? null
        : indexSidebarTasks(regularChatDelegationGroups, deviceIndex, hasLocalSessions),
    [priorityFilterActive, regularChatDelegationGroups, deviceIndex, hasLocalSessions]
  )
  const taskGroups = useMemo(
    () => (taskIndex ? orderSidebarGroups(taskIndex, taskTargets, deviceIndex) : []),
    [taskIndex, taskTargets, deviceIndex]
  )
  const localTaskGroup = taskGroups.find(group => group.local)
  const localTaskPreview = useMemo(
    () =>
      localTaskGroup
        ? getSidebarLocalTaskPreview(
            localTaskGroup.items,
            localChatTaskVisibleLimit,
            currentRuntimeTask,
            runningTaskKeys,
            waitingTaskKeys
          )
        : EMPTY_SIDEBAR_LOCAL_TASK_PREVIEW,
    [
      currentRuntimeTask,
      localChatTaskVisibleLimit,
      localTaskGroup,
      runningTaskKeys,
      waitingTaskKeys,
    ]
  )
  const displayedTaskGroups = useMemo(
    () =>
      localTaskGroup
        ? taskGroups.map(group =>
            group === localTaskGroup ? { ...group, items: localTaskPreview.visibleGroups } : group
          )
        : taskGroups,
    [localTaskGroup, localTaskPreview.visibleGroups, taskGroups]
  )
  const showTaskGroups = taskGroups.length > 1 || taskTargets.size > 0
  const taskLabels = useSidebarDeviceLabels(
    'task',
    taskGroups,
    devices,
    props.registeredDeviceNames,
    showTaskGroups
  )
  const taskActions = useTaskDeviceActions(
    taskGroups,
    taskLabels,
    taskTargets,
    onStartStandaloneChat
  )
  const localTaskFooter =
    localTaskGroup && (localTaskPreview.hasHiddenTasks || localTaskPreview.canCollapse) ? (
      <div
        className="sidebar-row ml-6 flex items-center gap-2"
        data-testid="local-runtime-task-controls"
      >
        {localTaskPreview.hasHiddenTasks && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="runtime-chat-tasks-expand"
            aria-controls={`task-device-items-${localTaskGroup.deviceId}`}
            onClick={() =>
              onShowMoreLocalChatTasks(
                getNextSidebarLocalTaskVisibleLimit(
                  localTaskGroup.items,
                  localChatTaskVisibleLimit,
                  currentRuntimeTask,
                  runningTaskKeys,
                  waitingTaskKeys
                )
              )
            }
            className="flex h-full items-center rounded-md px-2 text-left text-base leading-5 text-[rgb(var(--color-sidebar-text-muted))] hover:bg-[rgb(var(--color-sidebar-hover))] hover:text-[rgb(var(--color-sidebar-text-secondary))]"
          >
            {t('workbench.show_more', '显示更多')}
          </ControlButton>
        )}
        {localTaskPreview.canCollapse && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="runtime-chat-tasks-collapse"
            aria-controls={`task-device-items-${localTaskGroup.deviceId}`}
            onClick={onCollapseLocalChatTasks}
            className="flex h-full items-center rounded-md px-2 text-left text-base leading-5 text-[rgb(var(--color-sidebar-text-muted))] hover:bg-[rgb(var(--color-sidebar-hover))] hover:text-[rgb(var(--color-sidebar-text-secondary))]"
          >
            {t('workbench.show_less', '收起')}
          </ControlButton>
        )}
      </div>
    ) : null
  const renderProject = ({ project, runtimeProjectWork }: SidebarProject, grouped = false) => (
    <ProjectItem
      nowMs={nowMs}
      project={project}
      groupedByDevice={grouped}
      expanded={displayedExpandedProjectIds.has(project.id)}
      localHarnessSessions={localHarnessSessionsByProjectId.get(project.id) ?? []}
      activeLocalHarnessSessionId={activeLocalHarnessSessionId}
      devices={devices}
      runtimeProjectWork={runtimeProjectWork}
      runtimeProjectStatus={getRuntimeProjectStatus(runtimeProjectWork)}
      currentRuntimeTask={currentRuntimeTask}
      splitGroupMemberships={splitGroupMemberships}
      unreadTaskKeys={visibleUnreadRuntimeTaskKeys}
      collapsedReadTaskKeys={collapsedReadTaskKeys}
      showDeviceMarker={false}
      sidebarStateDeviceId={sidebarStateDeviceId}
      onToggleProject={handleToggleProject}
      onStartNewProjectChat={onStartNewProjectChat}
      onRemoveProject={onRemoveProject}
      onCreatePermanentWorktree={onCreatePermanentWorktree}
      onSetRuntimeProjectPinned={onSetRuntimeProjectPinned}
      onSetRuntimeProjectAppearance={onSetRuntimeProjectAppearance}
      onReorderRuntimeProjectTasks={onReorderRuntimeProjectTasks}
      onSetRuntimeTaskPinned={
        onSetRuntimeTaskPinned ? setRuntimeTaskPinnedOptimistically : undefined
      }
      onRenameProject={openProjectEditor}
      onOpenRuntimeTask={onOpenRuntimeTask}
      onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
      onArchiveRuntimeTask={onArchiveRuntimeTask}
      projectArchives={model.projectArchives}
      onArchiveProjectConversations={onArchiveProjectConversations}
      onOpenLocalHarnessSession={onOpenLocalHarnessSession}
      onCloseLocalHarnessSession={onCloseLocalHarnessSession}
      delegationGroups={projectDelegationGroupsById.get(project.id)}
      expandedDelegationKeys={expandedDelegationKeys}
      onToggleDelegationParent={onToggleDelegationParent}
      onActivateDelegationParent={onActivateDelegationParent}
      onActivateDelegationChild={onActivateDelegationChild}
    />
  )
  const services = useMemo(
    () => ({
      activeItem,
      sidebarNavigation,
      devices,
      cloudWorkStatus,
      onOpenSettings,
      onSelectStandaloneDevice,
      onAddRemoteDevice,
      user,
      onLogout,
      setToolDialog,
    }),
    [
      activeItem,
      sidebarNavigation,
      devices,
      cloudWorkStatus,
      onOpenSettings,
      onSelectStandaloneDevice,
      onAddRemoteDevice,
      user,
      onLogout,
      setToolDialog,
    ]
  )
  const sidebar = (
    <DesktopSidebarFrame
      containerTestId={containerTestId}
      width={sidebarWidth}
      collapsed={collapsed}
      resizing={resizing}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onResizeStart={hideResizeHandle ? undefined : handleResizeStart}
    >
      <div className="h-full select-none overflow-hidden">
        <div
          className={cn(
            'relative flex h-full flex-col px-1 max-md:max-w-[calc(100dvw-3rem)]',
            !unified && 'max-md:pt-2'
          )}
          style={{ width: sidebarWidth }}
        >
          {unified && activeItem === 'stand-in' ? (
            !collapsed && <StandInSidebar searchAction={search} />
          ) : (
            <>
              {unified ? (
                !collapsed && (
                  <DesktopViewNavigation
                    view={activeItem === 'chat' ? 'task' : null}
                    menuActions={
                      activeItem === 'chat'
                        ? close => (
                            <OpenWorkspacePageAction
                              close={close}
                              contentRoute={() =>
                                currentRuntimeTask
                                  ? buildRuntimeTaskRoute(currentRuntimeTask)
                                  : undefined
                              }
                            />
                          )
                        : undefined
                    }
                    searchAction={search}
                    action={
                      <>
                        {newTask}
                        <DesktopSidebarTaskViewControlWithAttention {...taskViewProps} />
                      </>
                    }
                  />
                )
              ) : (
                <>
                  <DesktopSidebarHeader
                    actionsTestId="desktop-sidebar-header-actions"
                    actions={
                      <>
                        {onToggleSidebar && (
                          <DesktopWindowControls
                            sidebarCollapsed={false}
                            onToggleSidebar={onToggleSidebar}
                            buttonClassName={SIDEBAR_HEADER_ICON_BUTTON_CLASS}
                          />
                        )}
                        {search}
                        <DesktopSidebarTaskViewControlWithAttention {...taskViewProps} />
                      </>
                    }
                  />
                  <nav>
                    {newTask}
                    {(isElectronRuntime() || onOpenStandIn) && (
                      <DesktopSidebarNavItem
                        icon={UserRound}
                        label={t('standIn.title')}
                        testId="personal-stand-in-button"
                        badge={<AssistantNavigationBadge />}
                        selected={activeItem === 'stand-in'}
                        onClick={onOpenStandIn ?? (() => navigateTo('/stand-in'))}
                      />
                    )}
                  </nav>
                </>
              )}

              <SidebarWorklistsScroll
                viewportRef={sidebarWorklistsScrollRef}
                scrollTopRef={worklistScrollTop}
                scrolled={sidebarScrolled}
                locked={paneDragOutsideSidebar}
                onScroll={event => {
                  const viewport = event.currentTarget
                  const scrollLocked = preserveLockedScrollPosition(event)
                  sidebarScrollDiagnosticsRef.current.record(
                    () =>
                      runtimeSidebarScrollMetrics(
                        viewport,
                        currentRuntimeTask
                          ? document.querySelector(
                              `[data-testid="runtime-local-task-row-${currentRuntimeTask.taskId}"]`
                            )
                          : null
                      ),
                    {
                      taskId: currentRuntimeTask?.taskId ?? null,
                      taskKey: currentRuntimeTaskKey,
                      rowVisible: currentRuntimeTaskRowVisible,
                      loadPhase: runtimeWorkLoad?.phase ?? null,
                      scrollLocked,
                    }
                  )
                  if (scrollLocked) return
                  setSidebarScrolled(viewport.scrollTop > 0)
                }}
              >
                {!unified && (
                  <SidebarTools
                    placement="list"
                    view={activeItem === 'stand-in' ? 'assistant' : 'task'}
                  />
                )}
                {priorityFilterActive && runtimeWorkLoadStatus}
                {priorityFilterActive ? (
                  <DesktopSidebarPrioritySection
                    priorityItems={priorityView.priorityItems}
                    pinnedItems={priorityView.pinnedItems}
                    recentGroups={priorityView.recentGroups}
                    getTaskKey={item => getRuntimeTaskSortableId(item.workspace, item.task)}
                    showPinned={priorityShowPinned}
                    onTogglePinned={() => setPriorityShowPinned(showPinned => !showPinned)}
                    canMarkAllAsRead={
                      Boolean(onMarkRuntimeTaskRead) && unreadPriorityTaskItems.length > 0
                    }
                    canArchivePriority={
                      !isArchivingPriority &&
                      Boolean(onArchiveRuntimeTask) &&
                      priorityView.priorityItems.length > 0
                    }
                    onMarkAllAsRead={markAllPriorityTasksRead}
                    onArchivePriority={openPriorityArchiveDialog}
                    renderTaskItem={item => (
                      <RuntimeTaskRow
                        nowMs={nowMs}
                        workspace={item.workspace}
                        devices={devices}
                        task={item.task}
                        projectName={item.projectName}
                        selected={
                          getRuntimeTaskSplitGroup(splitGroupMemberships, item.workspace, item.task)
                            ?.active ||
                          isRuntimeTaskSelected(currentRuntimeTask, item.workspace, item.task)
                        }
                        splitGroup={getRuntimeTaskSplitGroup(
                          splitGroupMemberships,
                          item.workspace,
                          item.task
                        )}
                        unread={visibleUnreadRuntimeTaskKeys.has(
                          getRuntimeTaskReminderItemKey(item.workspace, item.task)
                        )}
                        priorityReason={item.reason ?? undefined}
                        priorityLayout
                        indentClassName="pl-2"
                        showDeviceMarker={false}
                        stateDeviceId={item.projectStateDeviceId}
                        onOpenRuntimeTask={onOpenRuntimeTask}
                        onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                        onArchiveRuntimeTask={onArchiveRuntimeTask}
                        onSetRuntimeTaskPinned={
                          onSetRuntimeTaskPinned ? setRuntimeTaskPinnedOptimistically : undefined
                        }
                      />
                    )}
                  />
                ) : (
                  <>
                    {(pinnedTaskItems.length > 0 || pinnedProjects.length > 0) && (
                      <section data-testid="sidebar-pinned-section">
                        <div
                          data-testid="sidebar-pinned-section-header"
                          className="sidebar-section-heading"
                        >
                          {t('workbench.pinned')}
                        </div>
                        {visiblePinnedTaskItems.length > 0 && (
                          <SidebarSortableList
                            testId="pinned-runtime-task-sortable-list"
                            accessibleLabel={t('workbench.pinned') + ' · ' + t('workbench.chats')}
                            items={visiblePinnedTaskItems}
                            getId={({ workspace, task }) =>
                              getRuntimeTaskSortableId(workspace, task)
                            }
                            getLabel={({ task }) => task.title}
                            getExternalDragData={({ workspace, task }) => ({
                              paneKey: getWorkbenchPaneKey({
                                currentRuntimeTask: {
                                  deviceId: workspace.deviceId,
                                  taskId: task.taskId,
                                },
                                currentProject: null,
                              }),
                              title: task.title,
                            })}
                            canDrag={({ task }) =>
                              Boolean(getRuntimeTaskThreadId(task) && onSetRuntimeTaskPinned)
                            }
                            onMove={async (moved, before) => {
                              const movedThreadId = getRuntimeTaskThreadId(moved.task)
                              if (!movedThreadId || !onSetRuntimeTaskPinned) {
                                throw new Error('Pinned task ordering is unavailable')
                              }
                              const movedDeviceId =
                                moved.projectWork?.project.stateDeviceId || moved.workspace.deviceId
                              const beforeDeviceId =
                                before?.projectWork?.project.stateDeviceId ||
                                before?.workspace.deviceId
                              if (beforeDeviceId && beforeDeviceId !== movedDeviceId) {
                                throw new Error(
                                  'Pinned tasks from different devices cannot be reordered'
                                )
                              }
                              await onSetRuntimeTaskPinned({
                                deviceId: movedDeviceId,
                                threadId: movedThreadId,
                                pinned: true,
                                beforeThreadId: before ? getRuntimeTaskThreadId(before.task) : null,
                              })
                            }}
                            renderItem={({ workspace, task, projectWork }) => (
                              <RuntimeTaskRow
                                nowMs={nowMs}
                                workspace={workspace}
                                devices={devices}
                                task={task}
                                projectName={projectWork?.project.name}
                                selected={
                                  getRuntimeTaskSplitGroup(splitGroupMemberships, workspace, task)
                                    ?.active ||
                                  isRuntimeTaskSelected(currentRuntimeTask, workspace, task)
                                }
                                splitGroup={getRuntimeTaskSplitGroup(
                                  splitGroupMemberships,
                                  workspace,
                                  task
                                )}
                                unread={visibleUnreadRuntimeTaskKeys.has(
                                  getRuntimeTaskReminderItemKey(workspace, task)
                                )}
                                marked
                                indentClassName="pl-2"
                                showDeviceMarker={false}
                                stateDeviceId={
                                  projectWork?.project.stateDeviceId || workspace.deviceId
                                }
                                onOpenRuntimeTask={onOpenRuntimeTask}
                                onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                                onSetRuntimeTaskPinned={
                                  onSetRuntimeTaskPinned
                                    ? setRuntimeTaskPinnedOptimistically
                                    : undefined
                                }
                                onArchiveRuntimeTask={onArchiveRuntimeTask}
                              />
                            )}
                          />
                        )}
                        {pinnedProjects.length > 0 && (
                          <SidebarSortableList
                            testId="pinned-runtime-project-sortable-list"
                            accessibleLabel={
                              t('workbench.pinned') + ' · ' + t('workbench.projects')
                            }
                            items={pinnedProjects}
                            getId={({ project }) => `project:${project.id}`}
                            getLabel={({ project }) => project.name}
                            canDrag={({ runtimeProjectWork }) =>
                              Boolean(runtimeProjectWork?.project.key && onSetRuntimeProjectPinned)
                            }
                            onMove={async (moved, before) => {
                              const movedProject = moved.runtimeProjectWork?.project
                              const beforeProject = before?.runtimeProjectWork?.project
                              const deviceId =
                                sidebarStateDeviceId ||
                                movedProject?.stateDeviceId ||
                                moved.runtimeProjectWork?.deviceWorkspaces[0]?.deviceId
                              if (!movedProject || !deviceId || !onSetRuntimeProjectPinned) {
                                throw new Error('Pinned project ordering is unavailable')
                              }
                              await onSetRuntimeProjectPinned({
                                deviceId,
                                projectKey: getRuntimeProjectSidebarStateKey(movedProject),
                                pinned: true,
                                beforeProjectKey: beforeProject
                                  ? getRuntimeProjectSidebarStateKey(beforeProject)
                                  : null,
                              })
                            }}
                            renderItem={renderProject}
                          />
                        )}
                      </section>
                    )}
                    <section>
                      <div>
                        <DesktopSidebarSectionHeader
                          title={t('workbench.sidebar_project_spaces', '项目空间')}
                          expanded={displayedProjectsExpanded}
                          hasContent={sidebarProjects.length > 0}
                          toggleTestId="projects-section-toggle"
                          iconTestId="projects-section-chevron-right"
                          onToggle={() => setProjectsExpanded(expanded => !expanded)}
                        >
                          <ActionMenu
                            ariaLabel={t('workbench.project_list_actions', '项目列表操作')}
                            testId="projects-section-menu"
                            items={[
                              {
                                label: t('workbench.archive_all_chats', '归档所有聊天'),
                                icon: Archive,
                                testId: 'projects-section-archive-all-chats',
                                disabled:
                                  !onArchiveProjectsConversations ||
                                  projectSectionArchiveCount === 0 ||
                                  isArchivingProjectSection,
                                onSelect: () => setArchiveSectionMode('projects'),
                              },
                              ...(projectGroups.length > 1
                                ? [
                                    {
                                      label: t('workbench.group_by_device'),
                                      testId: 'projects-section-group-by-device',
                                      checked: groupProjectsByDevice,
                                      onSelect: () => setGroupProjectsByDevice(grouped => !grouped),
                                    },
                                  ]
                                : []),
                              {
                                label: t(
                                  'workbench.show_offline_device_items',
                                  '显示离线设备中的项目和任务'
                                ),
                                testId: 'projects-section-show-offline-device-items',
                                checked: showOfflineDeviceItems,
                                onSelect: () => setShowOfflineDeviceItems(visible => !visible),
                              },
                            ]}
                            density="dense"
                            unstyledTrigger
                            triggerClassName="sidebar-icon-action"
                          />
                          <Tooltip
                            label={t('workbench.new_project', '新建项目')}
                            testId="projects-create-button-tooltip"
                          >
                            <ControlButton
                              variant="unstyled"
                              type="button"
                              aria-label={t('workbench.new_project', '新建项目')}
                              data-testid="projects-create-button"
                              onClick={event => {
                                event.stopPropagation()
                                openProjectCreateDialog(event)
                              }}
                              className="sidebar-icon-action"
                              aria-expanded={projectCreateDialogOpen}
                            >
                              <FolderPlus className="h-4 w-4" />
                            </ControlButton>
                          </Tooltip>
                        </DesktopSidebarSectionHeader>
                      </div>
                      <DesktopSidebarProjectCreateMenu {...model.projectCreateMenu} />
                      {displayedProjectsExpanded && (
                        <>
                          {showEmptyProjectCreateAction && (
                            <DesktopSidebarNavItem
                              icon={Plus}
                              label={t('workbench.new_project', '新建项目')}
                              testId="projects-empty-create-button"
                              onClick={openProjectCreateDialog}
                            />
                          )}
                          {sidebarProjects.length > 0 && (
                            <DesktopSidebarProjectList
                              projects={regularSortableProjects}
                              groups={projectGroups}
                              devices={devices}
                              registeredDeviceNames={props.registeredDeviceNames}
                              groupByDevice={groupProjectsByDevice}
                              sidebarStateDeviceId={sidebarStateDeviceId}
                              onReorder={onReorderRuntimeProjects}
                              renderProject={renderProject}
                            />
                          )}
                        </>
                      )}
                    </section>

                    <section data-testid="runtime-chat-section">
                      <DesktopSidebarSectionHeader
                        title={t('workbench.tasks')}
                        expanded={displayedChatsExpanded}
                        hasContent={
                          (groupTasksByDevice && showTaskGroups) ||
                          standaloneLocalHarnessSessions.length > 0 ||
                          chatTaskItemsWithPinState.length > 0
                        }
                        toggleTestId="runtime-chat-section-toggle"
                        iconTestId="runtime-chat-section-chevron-right"
                        onToggle={handleToggleChats}
                      >
                        <ActionMenu
                          ariaLabel={t('workbench.chat_list_actions', '对话列表操作')}
                          testId="runtime-chat-section-menu"
                          items={[
                            {
                              label: t('workbench.archive_all_chats', '归档所有聊天'),
                              icon: Archive,
                              testId: 'runtime-chat-section-archive-all-chats',
                              disabled:
                                !onArchiveChatConversations ||
                                chatSectionArchiveCount === 0 ||
                                isArchivingChatSection,
                              onSelect: () => setArchiveSectionMode('chats'),
                            },
                            ...(showTaskGroups
                              ? [
                                  {
                                    label: t('workbench.group_by_device'),
                                    testId: 'runtime-chat-section-group-by-device',
                                    checked: groupTasksByDevice,
                                    onSelect: () => setGroupTasksByDevice(grouped => !grouped),
                                  },
                                ]
                              : []),
                            {
                              label: t('workbench.task_time_range', '时间范围'),
                              testId: 'runtime-chat-section-time-range',
                              children: [
                                {
                                  label: t('workbench.all_time', '全部时间'),
                                  testId: 'runtime-chat-section-time-range-all',
                                  checked: taskTimeRange === 'all',
                                  onSelect: () => onSelectTaskTimeRange('all'),
                                },
                                {
                                  label: t('workbench.recent_10_days', '最近 10 天'),
                                  testId: 'runtime-chat-section-time-range-recent-10-days',
                                  checked: taskTimeRange === 'recent-10-days',
                                  onSelect: () => onSelectTaskTimeRange('recent-10-days'),
                                },
                              ],
                            },
                          ]}
                          density="dense"
                          unstyledTrigger
                          triggerClassName="sidebar-icon-action"
                        />
                        {!groupTasksByDevice && (
                          <ActionMenu
                            ariaLabel={
                              taskActions.items.length
                                ? t('workbench.new_task')
                                : t('workbench.standalone_chat_device_unavailable')
                            }
                            testId="runtime-chat-section-new-chat-button"
                            icon={Plus}
                            items={taskActions.items}
                            disabled={!taskActions.items.length}
                            density="dense"
                            unstyledTrigger
                            triggerClassName="sidebar-icon-action"
                          />
                        )}
                      </DesktopSidebarSectionHeader>
                      {runtimeWorkLoadStatus}
                      {displayedChatsExpanded && (
                        <div className="pb-2">
                          {standaloneLocalHarnessSessions.length === 0 &&
                          regularChatTaskItems.length === 0 &&
                          !(groupTasksByDevice && showTaskGroups) ? (
                            runtimeWorkLoad && props.runtimeWork == null ? null : (
                              <div
                                data-testid="runtime-chat-empty"
                                className="sidebar-row flex items-center rounded-md px-2 text-xs text-[rgb(var(--color-sidebar-text-muted))]"
                              >
                                {taskTimeRange === 'recent-10-days'
                                  ? t('workbench.no_recent_tasks', '最近 10 天暂无任务')
                                  : chatTaskItemsWithPinState.some(({ task }) => !task.pinned)
                                    ? t('workbench.read_conversations_collapsed', '已读会话已收起')
                                    : t('workbench.no_chats', '暂无会话')}
                              </div>
                            )
                          ) : (
                            <SidebarDeviceList
                              kind="task"
                              testId="runtime-chat-task-sortable-list"
                              items={regularChatDelegationGroups}
                              groups={displayedTaskGroups}
                              labels={taskLabels}
                              actions={taskActions.byDevice}
                              groupByDevice={groupTasksByDevice}
                              localRows={standaloneLocalHarnessSessions.map(session => (
                                <LocalHarnessSessionRow
                                  key={session.sessionId}
                                  session={session}
                                  selected={activeLocalHarnessSessionId === session.sessionId}
                                  onOpen={onOpenLocalHarnessSession}
                                  onClose={onCloseLocalHarnessSession}
                                />
                              ))}
                              localFooter={localTaskFooter}
                              localGroupCollapse={{
                                collapsed: localTasksCollapsed,
                                onToggle: onToggleLocalTasksCollapsed,
                              }}
                              renderList={(items, key, label) => (
                                <SidebarSortableList
                                  testId={`task-list-${key}`}
                                  handleTestIdPrefix="runtime-chat-task-sortable-list"
                                  accessibleLabel={[t('workbench.chats'), label]
                                    .filter(Boolean)
                                    .join(' · ')}
                                  items={items}
                                  getId={delegationGroupId}
                                  getLabel={group => group.parent.task.title}
                                  getExternalDragData={({ parent: { workspace, task } }) => ({
                                    paneKey: getWorkbenchPaneKey({
                                      currentRuntimeTask: {
                                        deviceId: workspace.deviceId,
                                        taskId: task.taskId,
                                      },
                                      currentProject: null,
                                    }),
                                    title: task.title,
                                  })}
                                  canDrag={({ parent: { task } }) =>
                                    Boolean(
                                      getRuntimeTaskThreadId(task) && onReorderRuntimeProjectTasks
                                    )
                                  }
                                  onMove={async (moved, before) => {
                                    const movedThreadId = getRuntimeTaskThreadId(moved.parent.task)
                                    if (!movedThreadId || !onReorderRuntimeProjectTasks) {
                                      throw new Error('Runtime task ordering is unavailable')
                                    }
                                    if (
                                      before &&
                                      before.parent.workspace.deviceId !==
                                        moved.parent.workspace.deviceId
                                    ) {
                                      throw new Error(
                                        'Tasks from different devices cannot be reordered together'
                                      )
                                    }
                                    const hiddenAnchor =
                                      !before && key === localTaskGroup?.deviceId
                                        ? localTaskPreview.dropAnchorGroup?.parent.task
                                        : undefined
                                    const beforeThreadId =
                                      (before
                                        ? getRuntimeTaskThreadId(before.parent.task)
                                        : null) ||
                                      (hiddenAnchor ? getRuntimeTaskThreadId(hiddenAnchor) : null)
                                    await onReorderRuntimeProjectTasks({
                                      deviceId: moved.parent.workspace.deviceId,
                                      projectKey: 'chats',
                                      threadId: movedThreadId,
                                      beforeThreadId,
                                      insertAtEnd: beforeThreadId === null,
                                    })
                                  }}
                                  renderItem={group => {
                                    if (group.children.length > 0) {
                                      return (
                                        <SidebarDelegatedTaskGroup
                                          group={group}
                                          expanded={expandedDelegationKeys.has(group.key)}
                                          onToggleExpand={onToggleDelegationParent}
                                          onActivateParent={onActivateDelegationParent}
                                          onActivateChild={onActivateDelegationChild}
                                          nowMs={nowMs}
                                          devices={devices}
                                          projectName={null}
                                          currentRuntimeTask={currentRuntimeTask}
                                          splitGroupMemberships={splitGroupMemberships}
                                          unreadTaskKeys={visibleUnreadRuntimeTaskKeys}
                                          showDeviceMarker={false}
                                          plainRowIndentClassName={
                                            hasDelegatedChatGroups ? 'pl-8' : 'pl-2'
                                          }
                                          onOpenRuntimeTask={onOpenRuntimeTask}
                                          onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                                          onArchiveRuntimeTask={onArchiveRuntimeTask}
                                          onSetRuntimeTaskPinned={
                                            onSetRuntimeTaskPinned
                                              ? setRuntimeTaskPinnedOptimistically
                                              : undefined
                                          }
                                        />
                                      )
                                    }
                                    const { workspace, task } = group.parent
                                    return (
                                      <RuntimeTaskRow
                                        nowMs={nowMs}
                                        workspace={workspace}
                                        devices={devices}
                                        task={task}
                                        projectName={null}
                                        selected={
                                          getRuntimeTaskSplitGroup(
                                            splitGroupMemberships,
                                            workspace,
                                            task
                                          )?.active ||
                                          isRuntimeTaskSelected(currentRuntimeTask, workspace, task)
                                        }
                                        splitGroup={getRuntimeTaskSplitGroup(
                                          splitGroupMemberships,
                                          workspace,
                                          task
                                        )}
                                        unread={visibleUnreadRuntimeTaskKeys.has(
                                          getRuntimeTaskReminderItemKey(workspace, task)
                                        )}
                                        indentClassName={hasDelegatedChatGroups ? 'pl-8' : 'pl-2'}
                                        showDeviceMarker={false}
                                        stateDeviceId={workspace.deviceId}
                                        onOpenRuntimeTask={onOpenRuntimeTask}
                                        onMarkRuntimeTaskRead={onMarkRuntimeTaskRead}
                                        onArchiveRuntimeTask={onArchiveRuntimeTask}
                                        onSetRuntimeTaskPinned={
                                          onSetRuntimeTaskPinned
                                            ? setRuntimeTaskPinnedOptimistically
                                            : undefined
                                        }
                                      />
                                    )
                                  }}
                                />
                              )}
                            />
                          )}
                        </div>
                      )}
                    </section>
                  </>
                )}
              </SidebarWorklistsScroll>
            </>
          )}

          {installedReleaseNotes && (
            <SidebarReleaseNotesCard
              releaseNotes={installedReleaseNotes}
              onOpen={() => setReleaseNotesDialogOpen(true)}
              onDismiss={() => {
                setReleaseNotesDialogOpen(false)
                appUpdate?.dismissInstalledReleaseNotes()
              }}
            />
          )}

          <DesktopSidebarAccount
            trailingActions={unified ? <SidebarTools placement="account" /> : undefined}
            user={user}
            onOpenSettings={onOpenSettings}
            onLogout={onLogout}
            containerRef={settingsMenuRef}
          />

          <DesktopSidebarReleaseNotesDialog {...model.releaseNotesDialog} />

          <DesktopSidebarStandaloneDialog {...model.standaloneDialog} />
          <DesktopSidebarArchiveDialogs {...model.archiveDialogs} />
          <DesktopSidebarProjectEditDialogs {...model.projectEditDialogs} />
        </div>
      </div>
    </DesktopSidebarFrame>
  )
  return <SidebarToolContext value={services}>{sidebar}</SidebarToolContext>
})
