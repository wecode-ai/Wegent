import type { CSSProperties, RefCallback } from 'react'
import { findHarnessLaunchPolicy } from '@/providers'
import { SubagentEnvironmentSummary } from '@/components/chat/SubagentConversationPanel'
import {
  TITLEBAR_ACTIONS_PORTAL_ID,
  TITLEBAR_RIGHT_PANEL_PORTAL_ID,
  WORKBENCH_SPLIT_ACTIONS_PORTAL_ID,
} from '@/components/topnav/TitlebarActionsPortal'
import { rightPanelTitlebarWidth } from '@/components/topnav/useRightPanelTitlebarRef'
import { Tooltip } from '@/components/ui/tooltip'
import { DshMenuActions } from '@/features/dsh-runtime/DshMenuActions'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Archive, ArrowLeftRight, X } from 'lucide-react'
import { BackgroundTerminalsSummary } from './BackgroundTerminalsSummary'
import { ConversationHeaderTitle } from './ConversationHeaderTitle'
import { PANE_HEADER_BUTTON_CLASS } from './paneHeaderStyles'
import { DesktopWindowControls } from './DesktopWindowControls'
import { RIGHT_PANEL_VAR_TRANSITION_CLASS } from './desktopWorkbenchMainHelpers'
import { MacOSTitleBarDragRegion } from './MacOSTitleBarDragRegion'
import type { useDesktopWorkbenchPaneModel } from './useDesktopWorkbenchPaneModel'
import { EnvironmentInfoPopover } from './EnvironmentInfoPopover'
import {
  WorkspacePanelToggles,
  WorkspaceTargetActions,
} from './workspace-panels/WorkspacePanelActions'
import { WorkspaceToolbarExtensions } from './workspace-panels/WorkspaceToolbarExtensions'
export interface DesktopWorkbenchPaneChromePortalTargets {
  splitActionsPortalId: string
  splitActionsPortalRef?: RefCallback<HTMLDivElement>
  rightPanelPortalId: string
  rightPanelPortalRef?: RefCallback<HTMLDivElement>
  titlebarActionsPortalId: string
  titlebarActionsPortalRef?: RefCallback<HTMLDivElement>
}

export function createDesktopWorkbenchPaneChrome(
  model: ReturnType<typeof useDesktopWorkbenchPaneModel>,
  portalTargets: DesktopWorkbenchPaneChromePortalTargets = {
    splitActionsPortalId: WORKBENCH_SPLIT_ACTIONS_PORTAL_ID,
    rightPanelPortalId: TITLEBAR_RIGHT_PANEL_PORTAL_ID,
    titlebarActionsPortalId: TITLEBAR_ACTIONS_PORTAL_ID,
  }
) {
  const {
    presentation,
    sidebarCollapsed,
    workspaceSessionApi,
    onSidebarCollapsedChange,
    activeLocalHarnessSession,
    onLocalHarnessSessionClose,
    supervisorFeatureAvailable,
    subagentOverview,
    setForkDialogOpen,
    currentRuntimeProvider,
    branchNameApi,
    generateBranchName,
    paneContext: {
      experimentalFeaturesEnabled,
      background,
      forkCurrentRuntimeTask,
      startNewChat,
      t,
      currentRuntimeTask,
      currentProject,
      currentRuntimeProjectWork,
      paneKey,
      runtimeTaskSummary,
      currentRuntimeConversationSource,
      workbenchTitle,
      activeDeliveryItem,
      boundCloudItem,
      boundCloudProject,
      boundProjectSpaceApi,
      openDelivery,
      issueExecutionReadOnly,
      supervisor,
      workspaceTarget,
      environmentInfo,
      conversationSummaryIsGitRepository,
      refreshEnvironmentInfo,
      commitEnvironmentChanges,
      commitAndPushEnvironmentChanges,
      pushEnvironmentChanges,
      listEnvironmentBranches,
      checkoutEnvironmentBranch,
      createEnvironmentBranch,
      devices,
      paneSession,
    },
    conversationActions: { runTaskSupervisorNow },
    paneLayout: {
      canBrowseFiles,
      isDesktop,
      environmentInfoPanelElement,
      environmentInfoDocked,
      environmentInfoOpen,
      environmentInfoPanelVisible,
      setEnvironmentInfoOpen,
      openSupervisorDialog,
      paneTitleWidth,
      rightPanelShellWidth,
      rightPanelInnerWidth,
      rightPanelPresent,
      rightPanelSlideOpen,
      rightPanelMotionActive,
      rightPanelTargetPx,
      rightPanelLayoutExpanded,
    },
    fileActions: {
      selectFilesView,
      openDefaultEnvironmentChangesReview,
      openWorkspaceFileFromMessage,
    },
    panelSnapshot: { rightPanelOpen, rightPanelExpanded },
    workspaceTargets: { bottomPanelOpen },
    panelActions: {
      runningBackgroundTerminals,
      openBackgroundTerminal,
      stopBackgroundTerminals,
      openSubagentOverview,
      toggleRightPanel,
      toggleRightPanelExpanded,
      toggleBottomPanel,
    },
  } = model
  const rightPanelVisible = rightPanelOpen && rightPanelSlideOpen
  const panelChromeActions = (
    <WorkspacePanelToggles
      rightPanelOpen={rightPanelOpen}
      showRightPanelExpand={rightPanelVisible}
      rightPanelExpanded={rightPanelExpanded}
      bottomPanelOpen={bottomPanelOpen}
      onToggleRightPanel={toggleRightPanel}
      onToggleRightPanelExpanded={toggleRightPanelExpanded}
      onToggleBottomPanel={toggleBottomPanel}
    />
  )
  if (presentation === 'focused' && !model.paneContext.splitMode) {
    const title = runtimeTaskSummary?.title || workbenchTitle || t('workbench.workspace_tab_task')
    const showPanelControls = rightPanelOpen || bottomPanelOpen
    return {
      desktopMainHeaderContent:
        workbenchTitle || showPanelControls ? (
          <>
            <div className="electron-titlebar-drag-region flex h-full min-w-0 flex-1 items-center">
              <span className="truncate" title={title}>
                {title}
              </span>
            </div>
            {showPanelControls && (
              <div className="electron-titlebar-interactive-region flex shrink-0 items-center gap-1">
                {panelChromeActions}
              </div>
            )}
          </>
        ) : undefined,
      showPageTopBar: false,
      topBarLeftContent: undefined,
      paneTaskTitle: undefined,
      topRightActions: undefined,
      paneHeaderActions: undefined,
    }
  }
  const mainHeaderEnvironmentAction = currentRuntimeTask ? (
    <EnvironmentInfoPopover
      key={environmentInfoDocked || environmentInfoPanelVisible ? 'docked' : 'floating'}
      info={environmentInfo}
      isGitRepository={conversationSummaryIsGitRepository}
      transcript={paneSession.transcript}
      popoverContainer={environmentInfoPanelElement}
      docked={environmentInfoDocked || environmentInfoPanelVisible}
      open={environmentInfoOpen || environmentInfoPanelVisible}
      onOpenChange={setEnvironmentInfoOpen}
      handoffSegments={model.handoffSegments}
      loadHandoffSegments={model.refreshHandoffSegments}
      handoffTaskKey={JSON.stringify([currentRuntimeTask.deviceId, currentRuntimeTask.taskId])}
      footer={
        subagentOverview.total > 0 || runningBackgroundTerminals.length > 0 ? (
          <div className="flex flex-col gap-3">
            <SubagentEnvironmentSummary
              counts={subagentOverview.counts}
              total={subagentOverview.total}
              onOpen={openSubagentOverview}
            />
            <BackgroundTerminalsSummary
              terminals={runningBackgroundTerminals}
              onOpen={openBackgroundTerminal}
              onStop={stopBackgroundTerminals}
            />
          </div>
        ) : undefined
      }
      devices={devices}
      onRetry={workspaceTarget ? model.paneContext.retryEnvironmentInfo : undefined}
      onRefresh={
        (model.paneContext.runtimeTaskSummary?.handoffCount ?? 0) > 0 ||
        model.handoffSegments.length > 0
          ? async () => {
              await Promise.all([refreshEnvironmentInfo?.(), model.refreshHandoffSegments()])
            }
          : refreshEnvironmentInfo
      }
      onCommitChanges={commitEnvironmentChanges}
      onCommitAndPushChanges={commitAndPushEnvironmentChanges}
      onPushChanges={pushEnvironmentChanges}
      onListBranches={listEnvironmentBranches}
      onCheckoutBranch={checkoutEnvironmentBranch}
      onCreateBranch={createEnvironmentBranch}
      onGenerateBranchName={branchNameApi ? generateBranchName : undefined}
      branchNameSource={workbenchTitle ?? undefined}
      onOpenChangesReview={openDefaultEnvironmentChangesReview}
      onOpenWorkspaceFile={openWorkspaceFileFromMessage}
      onDeliver={boundProjectSpaceApi && activeDeliveryItem ? openDelivery : undefined}
      todoLabel={
        boundCloudItem ? `${boundCloudItem.id} · ${boundCloudItem.title}` : boundCloudProject?.name
      }
      supervisor={supervisorFeatureAvailable ? supervisor : null}
      onConfigureSupervisor={
        !issueExecutionReadOnly && supervisorFeatureAvailable && supervisor
          ? openSupervisorDialog
          : undefined
      }
      onRunSupervisorNow={
        !issueExecutionReadOnly && supervisorFeatureAvailable && supervisor
          ? runTaskSupervisorNow
          : undefined
      }
    />
  ) : null
  const mainHeaderProjectAction = (
    <WorkspaceTargetActions
      currentProject={currentProject}
      devices={devices}
      workspaceTarget={workspaceTarget}
      workspaceSessionApi={workspaceSessionApi}
      onBrowseFiles={canBrowseFiles ? selectFilesView : undefined}
    />
  )
  const workspacePanelActions = !isDesktop ? (
    <>
      <WorkspaceToolbarExtensions
        currentProject={currentProject}
        environmentInfo={environmentInfo}
        workspaceTarget={workspaceTarget}
      />
      {mainHeaderEnvironmentAction}
      {mainHeaderProjectAction}
      {panelChromeActions}
    </>
  ) : null
  const conversationToolbarExtensions = currentRuntimeTask ? (
    <DshMenuActions
      args={{
        deviceId: currentRuntimeTask.deviceId,
        taskId: currentRuntimeTask.taskId,
        workspacePath: currentRuntimeConversationSource?.workspacePath,
      }}
      buttonClassName={PANE_HEADER_BUTTON_CLASS}
      location="conversation.toolbar"
    />
  ) : null
  const workspaceToolbarExtensions = (
    <>
      {conversationToolbarExtensions}
      <WorkspaceToolbarExtensions
        currentProject={currentProject}
        environmentInfo={environmentInfo}
        workspaceTarget={workspaceTarget}
      />
    </>
  )
  const conversationHeaderTitle =
    currentRuntimeConversationSource && runtimeTaskSummary && !activeLocalHarnessSession ? (
      <ConversationHeaderTitle
        key={paneKey}
        title={runtimeTaskSummary.title}
        displayTitle={workbenchTitle ?? runtimeTaskSummary.title}
        address={currentRuntimeConversationSource}
        projectWork={currentRuntimeProjectWork}
      />
    ) : (
      <span className="block min-w-0 truncate">{workbenchTitle}</span>
    )
  const paneTaskTitle =
    workbenchTitle && !isDesktop ? (
      <div
        data-testid="workbench-pane-task-title"
        className={cn(
          'pointer-events-none absolute left-0 top-0 z-chrome flex h-11 min-w-0 truncate items-center pr-7 text-sm font-medium leading-none text-text-primary',
          sidebarCollapsed ? 'pl-[14rem]' : 'pl-3',
          'transition-none'
        )}
        style={{ width: paneTitleWidth }}
      >
        {conversationHeaderTitle}
      </div>
    ) : undefined
  const topBarLeftActions = !isDesktop ? (
    sidebarCollapsed ? (
      <DesktopWindowControls
        sidebarCollapsed
        onToggleSidebar={() => onSidebarCollapsedChange(false)}
        onNewChat={startNewChat}
      />
    ) : (
      <DesktopWindowControls
        sidebarCollapsed={false}
        onToggleSidebar={() => onSidebarCollapsedChange(true)}
      />
    )
  ) : undefined
  const topBarLeftContent = topBarLeftActions ? <>{topBarLeftActions}</> : undefined
  const canForkCurrentRuntimeTask = Boolean(
    !issueExecutionReadOnly &&
    experimentalFeaturesEnabled &&
    currentRuntimeTask &&
    currentRuntimeProvider.capabilities.supportsTaskFork &&
    forkCurrentRuntimeTask
  )
  const forkTaskButton = canForkCurrentRuntimeTask ? (
    <Tooltip label={t('workbench.task_fork_button')} side="bottom" align="end">
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="fork-runtime-task-button"
        className={PANE_HEADER_BUTTON_CLASS}
        aria-label={t('workbench.task_fork_button')}
        onClick={() => setForkDialogOpen(true)}
      >
        <ArrowLeftRight />
      </ControlButton>
    </Tooltip>
  ) : undefined
  const closeHarnessButton =
    activeLocalHarnessSession &&
    findHarnessLaunchPolicy(activeLocalHarnessSession.harnessId)?.supportsArchiveSessionButton ? (
      <Tooltip label={t('workbench.archive_harness', '归档编码会话')} side="bottom" align="end">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={
            activeLocalHarnessSession.isPrimary
              ? 'central-harness-archive-button'
              : 'central-harness-close-button'
          }
          className={PANE_HEADER_BUTTON_CLASS}
          aria-label={t('workbench.archive_harness', '归档编码会话')}
          onClick={() => {
            void onLocalHarnessSessionClose(activeLocalHarnessSession.sessionId)
          }}
        >
          <Archive />
        </ControlButton>
      </Tooltip>
    ) : activeLocalHarnessSession && !activeLocalHarnessSession.isPrimary ? (
      <Tooltip label={t('workbench.close_harness', '关闭编码工具')} side="bottom" align="end">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="central-harness-close-button"
          className={PANE_HEADER_BUTTON_CLASS}
          aria-label={t('workbench.close_harness', '关闭编码工具')}
          onClick={() => {
            void onLocalHarnessSessionClose(activeLocalHarnessSession.sessionId)
          }}
        >
          <X />
        </ControlButton>
      </Tooltip>
    ) : undefined
  const mainHeaderActions = activeLocalHarnessSession ? (
    <>
      {workspaceToolbarExtensions}
      {closeHarnessButton}
    </>
  ) : (
    <>
      {forkTaskButton}

      {workspaceToolbarExtensions}
      {mainHeaderProjectAction}
      {mainHeaderEnvironmentAction}
    </>
  )
  const topRightActions = isDesktop ? (
    <>{panelChromeActions}</>
  ) : activeLocalHarnessSession ? (
    <>
      {closeHarnessButton}
      {workspacePanelActions}
    </>
  ) : (
    <>
      {forkTaskButton}

      {workspacePanelActions}
    </>
  )
  const panelHeaderWidth = rightPanelTargetPx
    ? rightPanelTitlebarWidth('var(--right-panel-w)')
    : rightPanelShellWidth
  // Desktop adds one gap between controls and two at the edges (2px before, 6px after).
  const toggleCount = rightPanelVisible ? 3 : 2
  const rightTitlebarActionsWidth = `calc(${toggleCount} * var(--panel-button-size) + ${toggleCount + 1} * var(--panel-button-gap))`
  const desktopMainHeaderContent = isDesktop ? (
    <div className="relative flex h-full min-w-0 flex-1 items-center overflow-hidden [--panel-button-size:theme(spacing.11)] [--panel-button-gap:0px] md:[--panel-button-size:theme(spacing.7)] md:[--panel-button-gap:theme(spacing.1)]">
      <MacOSTitleBarDragRegion className="absolute inset-0 z-0 h-full w-full" />
      {sidebarCollapsed && (
        // The 36px control strip and 8px title inset place the first two icons on a 32px pitch.
        <div
          data-testid="workbench-main-header-left-controls"
          className="electron-titlebar-interactive-region relative z-0 flex h-full shrink-0 items-center pl-1.5 pr-0.5"
        >
          <DesktopWindowControls
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={() => onSidebarCollapsedChange(!sidebarCollapsed)}
            buttonClassName={PANE_HEADER_BUTTON_CLASS}
          />
        </div>
      )}
      {workbenchTitle ? (
        <div
          data-testid="workbench-pane-task-title"
          className={cn(
            'pointer-events-none relative z-0 flex h-full min-w-0 flex-1 items-center truncate text-base font-medium leading-none text-text-primary transition-none',
            !rightPanelPresent && 'max-md:min-w-[3.25rem]',
            sidebarCollapsed ? 'pl-2' : 'pl-3'
          )}
        >
          {conversationHeaderTitle}
        </div>
      ) : (
        <div className="min-w-0 flex-1" />
      )}
      <div
        data-testid="titlebar-main-actions"
        className={cn(
          'electron-titlebar-interactive-region relative z-0 flex h-full min-w-0 items-center overflow-x-auto scrollbar-none md:gap-1 md:pr-1.5',
          rightPanelExpanded && 'invisible'
        )}
      >
        <div
          ref={portalTargets.splitActionsPortalRef}
          id={portalTargets.splitActionsPortalId}
          data-testid="workbench-split-actions"
          className="flex h-full shrink-0 items-center"
        />
        {mainHeaderActions}
      </div>
      <div
        data-right-panel-motion-host={rightPanelTargetPx ? 'true' : undefined}
        className={cn(
          rightPanelTargetPx ? 'relative flex h-full shrink-0 items-center' : 'contents',
          rightPanelTargetPx &&
            (rightPanelMotionActive ? RIGHT_PANEL_VAR_TRANSITION_CLASS : 'transition-none')
        )}
        style={
          rightPanelTargetPx
            ? ({
                '--right-panel-w': rightPanelSlideOpen ? `${rightPanelTargetPx}px` : '0px',
                '--right-panel-p': rightPanelSlideOpen ? '1' : '0',
              } as CSSProperties)
            : undefined
        }
      >
        <div
          aria-hidden="true"
          className="shrink-0"
          style={{
            width: rightPanelPresent
              ? `max(${rightTitlebarActionsWidth}, ${panelHeaderWidth})`
              : rightTitlebarActionsWidth,
          }}
        />
        <div
          data-testid="titlebar-right-workspace-zone"
          className={cn(
            'pointer-events-none absolute right-0 top-0 z-chrome flex h-full min-w-0 items-center overflow-hidden',
            !rightPanelPresent && 'invisible'
          )}
          style={{
            width: rightPanelPresent ? panelHeaderWidth : '0px',
          }}
          aria-hidden={!rightPanelVisible}
          inert={!rightPanelVisible}
        >
          <div
            ref={portalTargets.rightPanelPortalRef}
            id={portalTargets.rightPanelPortalId}
            data-testid="titlebar-right-panel"
            className={cn(
              'pointer-events-none flex h-full shrink-0 items-center [contain:style]',
              background.imagePath && background.inTopBar ? 'bg-transparent' : 'bg-background/95',
              !rightPanelLayoutExpanded && 'border-l border-border/60'
            )}
            style={{
              width: rightPanelTargetPx
                ? rightPanelTitlebarWidth(rightPanelInnerWidth)
                : rightPanelInnerWidth,
              paddingRight: rightTitlebarActionsWidth,
            }}
          />
        </div>
      </div>
      <div
        ref={portalTargets.titlebarActionsPortalRef}
        id={portalTargets.titlebarActionsPortalId}
        data-testid="titlebar-actions"
        className={cn(
          'electron-titlebar-interactive-region pointer-events-auto absolute top-0 z-chrome flex h-full items-center justify-end gap-[var(--panel-button-gap)] md:pr-1.5 [&>button]:w-[var(--panel-button-size)]',
          !(background.imagePath && background.inTopBar) && 'bg-background',
          'transition-none'
        )}
        style={{
          right: '0px',
          width: rightTitlebarActionsWidth,
        }}
      >
        {topRightActions}
      </div>
    </div>
  ) : undefined
  const paneHeaderActions = activeLocalHarnessSession ? (
    <>
      {workspaceToolbarExtensions}
      {closeHarnessButton}
    </>
  ) : (
    <>
      {forkTaskButton}

      {workspaceToolbarExtensions}
      {mainHeaderProjectAction}
      {mainHeaderEnvironmentAction}
      {panelChromeActions}
    </>
  )
  const showPageTopBar =
    presentation !== 'popout' &&
    !isDesktop &&
    (Boolean(topBarLeftContent) || Boolean(paneTaskTitle))
  return {
    showPageTopBar,
    paneTaskTitle,
    topBarLeftContent,
    topRightActions,
    desktopMainHeaderContent,
    paneHeaderActions,
  }
}
export type DesktopWorkbenchPaneRenderModel = ReturnType<typeof useDesktopWorkbenchPaneModel>
