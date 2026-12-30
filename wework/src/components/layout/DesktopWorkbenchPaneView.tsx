import { useStableEvent } from '@/features/workbench/useStableEvent'
import { getProcessingAnchor } from '@/components/chat/blocks/subagentPresentation'
import { ResumedAvatarContext, SubagentOverviewProvider } from '@wegent/collaboration/conversation'
import { createDesktopWorkbenchPaneChrome } from './desktopWorkbenchPaneChrome'
import { DesktopWorkbenchConversationView } from './DesktopWorkbenchConversationView'
import { AttachmentPreviewContext } from '@/components/chat/AttachmentPreviewContext'
import { ImageEditProvider } from '@/components/chat/image-preview/ImageEditContext'
import { useImageEditSubmission } from './useImageEditSubmission'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { requestWindowClose } from '@/desktop/runtimeTaskCloseGuard'
import { WEWORK_CLOSE_WORKSPACE_EVENT } from '@/lib/keybindings'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import { memo, useCallback, useState, useRef, type CSSProperties, type Ref } from 'react'
import { RIGHT_PANEL_VAR_TRANSITION_CLASS } from './desktopWorkbenchMainHelpers'
import {
  SubagentConversationPanel,
  SubagentOverviewPanel,
} from '@/components/chat/SubagentConversationPanel'
import { DeliveryDialog } from '@/features/delivery/DeliveryDialog'
import type { WorkspaceSessionApi } from '@/features/workbench/workbenchServices'
import { getWorkbenchDeviceNamesById } from '@/lib/workbench-device'
import { cn } from '@/lib/utils'
import {
  BottomWorkspacePanel,
  type BottomWorkspacePanelHandle,
} from './workspace-panels/BottomWorkspacePanel'
import { RightPanelResizeHandle } from './workspace-panels/RightPanelResizeHandle'
import { RightWorkspacePanel } from './workspace-panels/RightWorkspacePanel'
import { RightWorkspaceToggle } from './workspace-panels/WorkspacePanelActions'
import { RightWorkspacePanelMotion } from './workspace-panels/RightWorkspacePanelMotion'
import { CloudIssueLinkContext } from '@/components/chat/CloudIssueLinkContext'
import { ProjectIssueContextPanel } from '@/features/todo/ProjectIssueContextPanel'
import { weworkIssueScheme } from '@wegent/collaboration/weworkLinks'
import { WorkItemContextPanel } from '@/features/todo/WorkItemContextPanel'
import { TaskBoardAssociationDialog } from '@/features/todo/TaskBoardAssociationDialog'
import { LocalRuntimeNotice } from '@/features/local-runtime/LocalRuntimeNotice'
import {
  TITLEBAR_ACTIONS_PORTAL_ID,
  TITLEBAR_RIGHT_PANEL_PORTAL_ID,
  WORKBENCH_SPLIT_ACTIONS_PORTAL_ID,
  WorkbenchMainHeaderPortal,
  WorkbenchPaneHeaderActionsPortal,
} from '@/components/topnav/TitlebarActionsPortal'
import {
  usePortalTargetRef,
  useWorkbenchHeaderVisible,
  useWorkspaceTabPortalTargetId,
} from '@/components/topnav/workspaceTabPortalOwnership'
import { DesktopTopBar } from './DesktopTopBar'
import { TaskForkDialog } from './TaskForkDialog'
import { TransientNotice } from '@/components/common/TransientNotice'
import { type BottomPanelRenderContext } from './desktopWorkbenchPaneTypes'
import { TaskSupervisorControl } from './TaskSupervisorControl'
import { HarnessSessionPickerDialog } from './HarnessSessionPickerDialog'
import type { WorkspaceAddMenuItem } from './workspace-panels/WorkspaceAddMenu'
import type { useDesktopWorkbenchPaneModel } from './useDesktopWorkbenchPaneModel'
const MemoizedBottomWorkspacePanel = memo(function MemoizedBottomWorkspacePanel({
  ref,
  panelKey,
  open,
  active,
  paneVisible,
  context,
  workspaceSessionApi,
  showWorkbenchBackground,
  workspaceActions,
  onRequestClose,
  onTerminalTabsEmpty,
}: {
  ref?: Ref<BottomWorkspacePanelHandle>
  panelKey: string
  // An absent entry means this workspace has never opened the panel.
  open: boolean | undefined
  active: boolean
  paneVisible: boolean
  context: BottomPanelRenderContext
  workspaceSessionApi?: WorkspaceSessionApi
  showWorkbenchBackground: boolean
  workspaceActions?: WorkspaceAddMenuItem[]
  onRequestClose: (key: string) => void
  onTerminalTabsEmpty: () => void
}) {
  const closePanel = useCallback(() => onRequestClose(panelKey), [onRequestClose, panelKey])

  return (
    <BottomWorkspacePanel
      ref={ref}
      open={open}
      active={active && paneVisible}
      testIdsEnabled={active && paneVisible}
      currentProject={context.currentProject}
      devices={context.devices}
      workspaceTarget={context.workspaceTarget}
      preferLocalTerminal={context.preferLocalTerminal}
      terminalContextTitle={context.terminalContextTitle}
      workspaceSessionApi={workspaceSessionApi}
      showWorkbenchBackground={showWorkbenchBackground}
      workspaceActions={workspaceActions}
      onRequestClose={closePanel}
      onTerminalTabsEmpty={onTerminalTabsEmpty}
    />
  )
})
export function DesktopWorkbenchPaneView({
  model,
  renderAssistantContent,
}: {
  model: ReturnType<typeof useDesktopWorkbenchPaneModel>
  renderAssistantContent?: (
    rightWorkspaceAction: import('react').ReactNode
  ) => import('react').ReactNode
}) {
  const headerVisible = useWorkbenchHeaderVisible('task', model.workbenchVisible)
  const splitActionsPortalId = useWorkspaceTabPortalTargetId(WORKBENCH_SPLIT_ACTIONS_PORTAL_ID)
  const rightPanelPortalId = useWorkspaceTabPortalTargetId(TITLEBAR_RIGHT_PANEL_PORTAL_ID)
  const titlebarActionsPortalId = useWorkspaceTabPortalTargetId(TITLEBAR_ACTIONS_PORTAL_ID)
  const splitActionsPortalRef = usePortalTargetRef(splitActionsPortalId)
  const rightPanelPortalRef = usePortalTargetRef(rightPanelPortalId)
  const titlebarActionsPortalRef = usePortalTargetRef(titlebarActionsPortalId)
  const {
    paneTaskTitle,
    topBarLeftContent,
    showPageTopBar,
    topRightActions,
    desktopMainHeaderContent,
    paneHeaderActions,
  } = createDesktopWorkbenchPaneChrome(model, {
    splitActionsPortalId,
    splitActionsPortalRef,
    rightPanelPortalId,
    rightPanelPortalRef,
    titlebarActionsPortalId,
    titlebarActionsPortalRef,
  })
  const assistantSurface = renderAssistantContent !== undefined
  const imageEditSubmission = useImageEditSubmission({
    enabled:
      model.paneContext.paneVisible &&
      !model.paneContext.issueExecutionReadOnly &&
      !model.composerDisabled,
    scope: model.paneContext.paneSession.scopeKey,
    upload: model.paneContext.services.attachmentApi?.uploadAttachment,
    submit: model.submitPaneInput,
    addDraftAttachment: model.paneContext.projectChat.addExistingAttachmentForScope,
    deleteAttachment: model.paneContext.services.attachmentApi?.deleteAttachment,
    replaceImageAttachment: model.paneContext.projectChat.replaceImageAttachmentForScope,
    releaseDraftAttachment: model.paneContext.projectChat.releaseAttachmentForScope,
    getDraftAttachment: model.getDraftAttachment,
  })
  const {
    workbenchVisible,
    sidebarCollapsed,
    sidebarResizing,
    presentation,
    workspaceSessionApi,
    localHarnessSessions,
    onLocalHarnessSessionExit,
    paneDeviceModels,
    harnessSessionPickerTarget,
    setHarnessSessionPickerTarget,
    setTurnNavigationPortalTarget,
    fileOpenError,
    setFileOpenError,
    additionalHarnessError,
    setAdditionalHarnessError,
    pendingSupervisorConfig,
    supervisorDialogScopeKey,
    setSupervisorDialogTaskKey,
    supervisorDialogOpen,
    browserTransferSourceLabels,
    setRightPanelExpanded,
    setTemporaryChatAddresses,
    setFileWorkspaceDirty,
    subagentOverview,
    selectedSubagentBlock,
    selectedSubagentTranscript,
    bottomPanelOpenByKey,
    openFileRequest,
    forkDialogOpen,
    setForkDialogOpen,
    rightPanelPlanContent,
    paneIsBusy,
    hasMainBackground,
    closeRightPanelTab,
    retargetFileTab,
    paneContext: {
      paneActive,
      paneVisible,
      paneHeaderActionsPortalId,
      splitMode,
      appPreferences,
      background,
      state,
      workspaceFileApi,
      forkCurrentRuntimeTask,
      prepareDeviceWorkspace,
      deleteDeviceWorkspace,
      getDeviceHomeDirectory,
      getProjectWorkspaceRoot,
      listDeviceDirectories,
      createDeviceDirectory,
      services,
      openRuntimeTask,
      t,
      currentRuntimeTask,
      currentProject,
      paneSession,
      runtimeWork,
      currentRuntimeConversationSource,
      currentProjectSpaceRuntimeTask,
      runtimeTaskTitle,
      workbenchTitle,
      activeDeliveryItem,
      associateRuntimeTaskWithExistingItem,
      associateRuntimeTaskWithNewItem,
      boundCloudItem,
      boundCloudProject,
      boundProjectSpaceApi,
      clearCloudActionNotice,
      closeTaskBoardAssociation,
      clearTodoBindingError,
      closeDeliveryDialog,
      cloudActionNotice,
      deliveryDialogOpen,
      finishDelivery,
      openBoundProjectSpaceTask,
      projectSpaceContextRetryAction,
      taskBoardAssociation,
      todoBindingError,
      workItemContextAvailable,
      issueExecutionReadOnly,
      supervisor,
      workspaceProject,
      workspaceTarget,
      workspaceTargetError,
      loadEnvironmentDiff,
      devices,
    },
    conversationActions: { setTaskSupervisor, clearTaskSupervisor, runTaskSupervisorNow },
    panelResources: { temporaryChatInitialInputsRef },
    panelSnapshot: {
      rightPanelOpen,
      rightPanelExpanded,
      rightPanelExtensionTabs,
      temporaryChatAddresses,
      fileTabs,
      reviewState,
      browserStates,
      closedBrowserTabs,
    },
    paneLayout: {
      rightWorkspacePanelRef,
      isDesktop,
      setWorkbenchMainRef,
      handleRightSplitResizeStart,
      handleRightSplitResizeKeyDown,
      rightPanelMinWidth,
      rightPanelMaxWidth,
      rightPanelTransitionDisabled,
      rightPanelPresent,
      rightPanelSlideOpen,
      rightPanelSettled,
      rightPanelMotionActive,
      rightPanelTargetPx,
      rightPanelLayoutExpanded,
      rightPanelClosedFlowWidth,
      rightPanelEnvFlowRatio,
      rightPanelEnvSlideRatio,
      finishRightPanelReveal,
      finishRightPanelClosePrep,
      finishRightPanelEnter,
      finishRightPanelExit,
      setEnvironmentInfoPanelRef,
      environmentInfoDocked,
      environmentInfoPanelExpanded,
      environmentInfoPanelVisible,
      chatColumnWidth,
      chatColumnMaxWidth,
      rightPanelShellWidth,
      rightPanelInnerWidth,
      temporaryChatAvailable,
      canBrowseFiles,
      effectiveRightPanelTabs,
      effectiveRightPanelView,
      shouldRenderRightPanel,
    },
    fileActions: {
      openAttachment,
      selectReviewView,
      selectFilesView,
      selectFileWorkspaceTarget,
      openFileTab,
      handleFileWorkspaceSelectionChange,
      openWorkspaceFileFromMessage,
      applyReviewPatch,
      refreshReview,
      reviewViewOptions,
    },
    workspaceTargets: {
      fileWorkspaceTargets,
      fileWorkspaceTarget,
      initialFileWorkspaceSelection,
      workspacePanelTarget,
      workspacePanelPrefersLocalTerminal,
      bottomPanelWorkspaceKey,
      bottomPanelContextsToRender,
    },
    harnessActions: {
      startAdditionalHarnessSession,
      harnessSessionPickerOptions,
      rightHarnessWorkspaceActions,
      bottomHarnessWorkspaceActions,
    },
    panelActions: {
      backgroundTerminals,
      openSubagentConversation,
      openSubagentOverview,
      rightWorkspaceExtensionScope,
      addSmartAppDevelopmentPlugin,
      selectRightPanelTab,
      reopenClosedBrowserTab,
      togglePinBrowserTab,
      closeOtherBrowserTabs,
      closeBrowserTabsToRight,
      selectTerminalView,
      selectChatView,
      selectPlanView,
      closeBottomPanelContext,
      handleTerminalTabsEmpty,
    },
    browserActions: {
      updateBrowserState,
      reloadSmartAppDevelopmentPreview,
      verifySmartAppDevelopmentPreview,
      selectBrowserView,
    },
  } = model
  const subagentsVisible = rightPanelOpen && effectiveRightPanelView === 'subagents'
  const [subagentFocus, setSubagentFocus] = useState<{ activityId: string }>()
  if (!subagentsVisible && subagentFocus) setSubagentFocus(undefined)
  const target = subagentFocus && subagentOverview.focusTarget(subagentFocus.activityId)
  const focusRequest = target && subagentFocus ? { ...target, request: subagentFocus } : undefined
  const openOverviewAt = useStableEvent((activityId: string) => {
    setSubagentFocus({ activityId })
    openSubagentOverview()
  })
  const referencedIssue = model.referencedCloudIssue
  const bottomPanelRef = useRef<BottomWorkspacePanelHandle>(null)

  useDOMEvent<CustomEvent<string | null>>(
    'window',
    WEWORK_CLOSE_WORKSPACE_EVENT,
    event => {
      if (event.defaultPrevented) return
      if (rightPanelOpen) {
        event.preventDefault()
        if (effectiveRightPanelView === 'launcher') model.panelActions.toggleRightPanel()
        else
          model.panelActions.navigateRightWorkspace(
            () => void closeRightPanelTab(effectiveRightPanelView)
          )
      } else if (!assistantSurface && model.workspaceTargets.bottomPanelOpen) {
        event.preventDefault()
        bottomPanelRef.current?.closeActiveTab()
      } else if (
        event.detail !== null &&
        event.detail === model.paneContext.workspaceTabId &&
        isDesktop &&
        presentation === 'workbench' &&
        getDesktopWindowLabel() === 'main' &&
        !assistantSurface &&
        !splitMode &&
        !model.paneContext.isBootstrapping &&
        !model.activeLocalHarnessSession
      ) {
        event.preventDefault()
        if (model.hasConversation) model.paneContext.startNewChat()
        else void requestWindowClose()
      }
    },
    { enabled: paneActive && paneVisible && workbenchVisible }
  )

  const content = (
    <main
      ref={setWorkbenchMainRef}
      className={cn(
        'absolute inset-x-0 bottom-0 flex min-w-0 flex-1 flex-col overflow-hidden',
        hasMainBackground ? 'bg-background/20' : 'bg-background',
        'transition-[margin] duration-[300ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none',
        sidebarResizing && 'transition-none',
        'top-0',
        !isDesktop &&
          presentation !== 'popout' &&
          'mt-1.5 rounded-xl border border-border/60 shadow-[0_3px_16px_rgba(0,0,0,0.04)]'
      )}
    >
      {/* Portals escape the hidden cached pane, so only the visible active pane may own the header. */}
      {!assistantSurface &&
      desktopMainHeaderContent &&
      paneActive &&
      headerVisible &&
      !splitMode ? (
        <WorkbenchMainHeaderPortal>{desktopMainHeaderContent}</WorkbenchMainHeaderPortal>
      ) : null}
      {paneHeaderActionsPortalId && paneVisible && workbenchVisible ? (
        <WorkbenchPaneHeaderActionsPortal targetId={paneHeaderActionsPortalId}>
          {paneHeaderActions}
        </WorkbenchPaneHeaderActionsPortal>
      ) : null}
      <>
        {!assistantSurface && !isDesktop && presentation !== 'popout' && (
          <div
            data-testid="workspace-panel-floating-actions"
            className="pointer-events-auto absolute right-8 top-1.5 z-popover flex shrink-0 items-center gap-1"
          >
            {topRightActions}
          </div>
        )}
        {!assistantSurface && showPageTopBar && (
          <DesktopTopBar
            testId="workbench-topbar"
            className={cn(
              'absolute left-0 top-0 z-chrome h-11 overflow-visible border-b border-border/50 pr-7',
              background.imagePath && background.inTopBar ? 'bg-background/20' : 'bg-background/95',
              isDesktop && sidebarCollapsed ? 'pl-[14rem]' : 'pl-4',
              'transition-none'
            )}
            style={{ maxWidth: chatColumnMaxWidth, width: chatColumnWidth }}
            left={topBarLeftContent}
            leftClassName={cn('min-w-0 gap-2', isDesktop ? 'contents' : 'max-w-[calc(100%-12rem)]')}
          />
        )}
        {!assistantSurface && paneTaskTitle}
      </>
      {paneActive && paneVisible && workbenchVisible && <LocalRuntimeNotice />}
      <div className="relative flex min-h-0 flex-1 overflow-visible">
        <div
          data-testid="desktop-workbench-conversation-layout"
          className={cn(
            'relative flex min-h-0 min-w-0',
            rightPanelTargetPx ? 'flex-1' : 'flex-none'
          )}
          style={
            rightPanelTargetPx
              ? undefined
              : { maxWidth: chatColumnMaxWidth, width: chatColumnWidth }
          }
        >
          <div
            ref={setTurnNavigationPortalTarget}
            data-testid="message-turn-navigation-overlay"
            className={cn(
              'pointer-events-none absolute inset-x-0 bottom-0 z-popover',
              showPageTopBar ? 'top-11' : 'top-0'
            )}
          />
          {renderAssistantContent ? (
            renderAssistantContent(
              <RightWorkspaceToggle
                open={rightPanelOpen}
                onToggle={model.panelActions.toggleRightPanel}
                className="h-11 w-11 md:h-8 md:w-8"
              />
            )
          ) : (
            <CloudIssueLinkContext.Provider value={model.openCloudIssue}>
              <SubagentOverviewProvider
                visible={subagentsVisible}
                open={openOverviewAt}
                resumed={subagentOverview.resumed}
              >
                <DesktopWorkbenchConversationView model={model} showPageTopBar={showPageTopBar} />
              </SubagentOverviewProvider>
            </CloudIssueLinkContext.Provider>
          )}
        </div>
        <div
          data-testid="right-workspace-panel-motion-host"
          data-right-panel-motion-host={rightPanelTargetPx ? 'true' : undefined}
          className={cn(
            rightPanelTargetPx
              ? 'relative flex h-full min-h-0 shrink-0 overflow-visible'
              : 'contents',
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
          <aside
            data-testid="environment-info-panel-container"
            data-docked={environmentInfoDocked}
            inert={environmentInfoPanelVisible && !environmentInfoPanelExpanded}
            className={cn(
              'absolute inset-y-0 flex w-0 flex-col overflow-hidden transition-none',
              environmentInfoPanelExpanded && rightPanelTargetPx ? 'right-full' : 'right-0',
              environmentInfoPanelExpanded
                ? 'z-popover w-[320px] overflow-visible'
                : environmentInfoPanelVisible
                  ? 'pointer-events-none z-chrome w-[320px] overflow-visible'
                  : 'z-popover',
              showPageTopBar && 'pt-11'
            )}
            style={
              environmentInfoPanelExpanded &&
              !rightPanelTargetPx &&
              rightPanelPresent &&
              !rightPanelLayoutExpanded
                ? { right: rightPanelShellWidth }
                : environmentInfoPanelVisible && !environmentInfoPanelExpanded && rightPanelTargetPx
                  ? {
                      transform:
                        rightPanelEnvSlideRatio > 0
                          ? `translateX(calc(var(--right-panel-w) * -${rightPanelEnvSlideRatio}))`
                          : undefined,
                      opacity: 'calc(1 - var(--right-panel-p))',
                    }
                  : undefined
            }
          >
            <div
              ref={setEnvironmentInfoPanelRef}
              className={cn(
                'relative right-3 w-[300px] min-h-0 self-end',
                environmentInfoPanelVisible && 'flex-1'
              )}
            />
          </aside>
          {rightPanelOpen && rightPanelSettled && !rightPanelExpanded && (
            <RightPanelResizeHandle
              testId="right-workspace-resize-handle"
              ariaLabel={t('workbench.resize_right_workspace_panel')}
              controlsId="right-workspace-panel-shell"
              width={rightPanelTargetPx ?? undefined}
              minWidth={rightPanelMinWidth}
              maxWidth={rightPanelMaxWidth}
              onPointerDown={handleRightSplitResizeStart}
              onKeyDown={handleRightSplitResizeKeyDown}
            />
          )}
          <RightWorkspacePanelMotion
            open={rightPanelOpen}
            slideOpen={rightPanelSlideOpen}
            present={rightPanelPresent}
            settled={rightPanelSettled}
            useMotionVar={Boolean(rightPanelTargetPx)}
            expanded={rightPanelLayoutExpanded}
            width={rightPanelShellWidth}
            innerWidth={rightPanelInnerWidth}
            closedFlowWidth={rightPanelClosedFlowWidth}
            envFlowRatio={rightPanelEnvFlowRatio}
            transitionDisabled={rightPanelTransitionDisabled}
            showWorkbenchBackground={hasMainBackground}
            onRevealReady={finishRightPanelReveal}
            onCloseReady={finishRightPanelClosePrep}
            onEnterComplete={finishRightPanelEnter}
            onExitComplete={finishRightPanelExit}
          >
            {shouldRenderRightPanel ? (
              <RightWorkspacePanel
                ref={rightWorkspacePanelRef}
                showWorkbenchBackground={hasMainBackground && !rightPanelExpanded}
                visible={paneVisible && workbenchVisible && rightPanelPresent}
                renderTabsInAppTitlebar={
                  presentation === 'workbench' && !assistantSurface && !splitMode
                }
                expanded={rightPanelExpanded}
                activeView={effectiveRightPanelView}
                openTabs={effectiveRightPanelTabs}
                allowTemporaryChat={temporaryChatAvailable}
                currentProject={workspaceProject}
                canBrowseFiles={canBrowseFiles}
                currentRuntimeTask={currentRuntimeConversationSource}
                projectChatOverride={model.paneContext.paneProjectChat}
                devices={devices}
                workspaceTarget={workspacePanelTarget}
                fileWorkspaceTarget={fileWorkspaceTarget}
                fileWorkspaceTargets={fileWorkspaceTargets}
                preferLocalTerminal={workspacePanelPrefersLocalTerminal}
                terminalContextTitle={workbenchTitle}
                workspaceActions={rightHarnessWorkspaceActions}
                harnessSessions={localHarnessSessions}
                workspaceSessionApi={workspaceSessionApi}
                workspaceFileApi={workspaceFileApi}
                openFileRequest={openFileRequest}
                initialFileSelection={initialFileWorkspaceSelection}
                fileTabs={fileTabs}
                onOpenFileTab={openFileTab}
                onRetargetFileTab={retargetFileTab}
                workspaceTargetError={
                  openFileRequest?.target || openFileRequest?.attachment
                    ? null
                    : workspaceTargetError
                }
                review={reviewState}
                planContent={rightPanelPlanContent}
                backgroundTerminals={backgroundTerminals}
                subagentPanel={
                  selectedSubagentBlock ? (
                    <ResumedAvatarContext.Provider value={subagentOverview.resumed}>
                      <SubagentConversationPanel
                        block={selectedSubagentBlock}
                        onBack={() => openOverviewAt(getProcessingAnchor(selectedSubagentBlock))}
                        onOpenSubagent={openSubagentConversation}
                        onOpenWorkspaceFile={openWorkspaceFileFromMessage}
                        transcriptMessages={selectedSubagentTranscript?.messages}
                        transcriptLoading={selectedSubagentTranscript?.loading}
                        transcriptError={selectedSubagentTranscript?.error}
                      />
                    </ResumedAvatarContext.Provider>
                  ) : (
                    <SubagentOverviewPanel
                      turns={subagentOverview.turns}
                      focusRequest={focusRequest}
                      onSelect={openSubagentConversation}
                    />
                  )
                }
                extensionTabs={rightPanelExtensionTabs}
                extensionScope={rightWorkspaceExtensionScope}
                workItemPanel={
                  referencedIssue ? (
                    <ProjectIssueContextPanel
                      projectId={referencedIssue.projectId}
                      issueId={referencedIssue.issueId}
                      store="backend"
                      url={weworkIssueScheme(referencedIssue.projectId, referencedIssue.issueId)}
                      address={currentRuntimeConversationSource ?? undefined}
                      active={paneVisible && workbenchVisible && rightPanelOpen}
                      showOpenBoard
                    />
                  ) : workItemContextAvailable &&
                    currentProjectSpaceRuntimeTask &&
                    boundCloudProject &&
                    boundCloudItem &&
                    boundProjectSpaceApi ? (
                    <WorkItemContextPanel
                      key={`${boundCloudProject.id}:${boundCloudItem.id}:${boundCloudItem.version}:${currentProjectSpaceRuntimeTask.deviceId}:${currentProjectSpaceRuntimeTask.taskId}`}
                      api={boundProjectSpaceApi}
                      services={services}
                      project={boundCloudProject}
                      item={boundCloudItem}
                      currentTask={currentProjectSpaceRuntimeTask}
                      currentUserId={state.user?.id}
                      localProjects={state.projects}
                      deviceNamesById={getWorkbenchDeviceNamesById(state.devices)}
                      onOpenBoard={openBoundProjectSpaceTask}
                      onOpenTask={openRuntimeTask}
                    />
                  ) : null
                }
                browserStates={browserStates}
                browserTransferSourceLabels={browserTransferSourceLabels}
                onBrowserStateChange={updateBrowserState}
                onBrowserPanelRequest={model.onBrowserPanelRequest}
                onReloadSmartAppDevelopmentPreview={reloadSmartAppDevelopmentPreview}
                onAddSmartAppDevelopmentPlugin={addSmartAppDevelopmentPlugin}
                onVerifySmartAppDevelopmentPreview={verifySmartAppDevelopmentPreview}
                codeCommentCount={paneSession.codeCommentContexts.length}
                codeCommentContexts={paneSession.codeCommentContexts}
                browserAnnotationCommand={paneSession.browserAnnotationCommand}
                reviewViewOptions={reviewViewOptions}
                canOpenReview={Boolean(loadEnvironmentDiff && workspaceTarget)}
                onAttachBrowserImage={paneSession.handleFileSelect}
                onAddCodeComment={paneSession.addCodeComment}
                onReplaceBrowserCodeComments={paneSession.replaceBrowserCodeComments}
                onRemoveBrowserCodeComments={paneSession.removeBrowserCodeComments}
                onFileDirtyChange={setFileWorkspaceDirty}
                onFileSelectionChange={handleFileWorkspaceSelectionChange}
                onSelectFileWorkspaceTarget={selectFileWorkspaceTarget}
                onSelectReview={selectReviewView}
                onSelectTerminal={selectTerminalView}
                onSelectBrowser={selectBrowserView}
                onSelectFiles={selectFilesView}
                onSelectChat={selectChatView}
                onSelectPlan={selectPlanView}
                onSelectTab={selectRightPanelTab}
                onCloseTab={closeRightPanelTab}
                canReopenClosedBrowserTab={closedBrowserTabs.length > 0}
                onReopenClosedBrowserTab={reopenClosedBrowserTab}
                onTogglePinBrowserTab={togglePinBrowserTab}
                onCloseOtherBrowserTabs={closeOtherBrowserTabs}
                onCloseBrowserTabsToRight={closeBrowserTabsToRight}
                onHarnessSessionExit={onLocalHarnessSessionExit}
                onRefreshReview={reviewState.reloadDiff ? refreshReview : undefined}
                onOpenWorkspaceFile={openWorkspaceFileFromMessage}
                onOpenReviewSourceFile={(path, lineStart, lineEnd) =>
                  void openWorkspaceFileFromMessage(path, { lineStart, lineEnd })
                }
                onApplyReviewPatch={
                  reviewState.reviewMode === 'unstaged' || reviewState.reviewMode === 'staged'
                    ? applyReviewPatch
                    : undefined
                }
                onRestoreConversation={() => setRightPanelExpanded(false)}
                onForwardToMainComposer={
                  !assistantSurface &&
                  !model.paneContext.isBootstrapping &&
                  !model.activeLocalHarnessSession
                    ? model.addSelectionToConversation
                    : undefined
                }
                getChatInitialInput={tab => temporaryChatInitialInputsRef.current.get(tab)}
                getChatInitialAddress={tab => temporaryChatAddresses[tab]}
                onChatAddressChange={(tab, address) => {
                  setTemporaryChatAddresses(current => {
                    if (!address) {
                      if (!current[tab]) return current
                      const next = { ...current }
                      delete next[tab]
                      return next
                    }
                    if (
                      current[tab]?.taskId === address.taskId &&
                      current[tab]?.deviceId === address.deviceId
                    ) {
                      return current
                    }
                    return { ...current, [tab]: address }
                  })
                }}
              />
            ) : rightPanelPresent ? (
              <div className="h-full w-full" aria-hidden="true" />
            ) : null}
          </RightWorkspacePanelMotion>
        </div>
      </div>
      {!assistantSurface &&
        bottomPanelContextsToRender.map(context => {
          const active = context.key === bottomPanelWorkspaceKey
          return (
            <MemoizedBottomWorkspacePanel
              key={context.key}
              ref={active ? bottomPanelRef : null}
              panelKey={context.key}
              open={bottomPanelOpenByKey[context.key]}
              active={active}
              paneVisible={paneVisible && workbenchVisible}
              context={context}
              workspaceSessionApi={workspaceSessionApi}
              showWorkbenchBackground={hasMainBackground}
              workspaceActions={bottomHarnessWorkspaceActions}
              onRequestClose={closeBottomPanelContext}
              onTerminalTabsEmpty={handleTerminalTabsEmpty}
            />
          )
        })}
      <>
        <HarnessSessionPickerDialog
          open={harnessSessionPickerTarget !== null}
          options={harnessSessionPickerOptions}
          onClose={() => setHarnessSessionPickerTarget(null)}
          onSelect={(harnessId, model) =>
            startAdditionalHarnessSession(harnessId, harnessSessionPickerTarget ?? 'main', model)
          }
        />
        {forkDialogOpen && currentRuntimeTask && (
          <TaskForkDialog
            key={currentRuntimeTask.taskId}
            source={currentRuntimeTask}
            runtimeWork={runtimeWork}
            currentProject={currentProject}
            devices={devices}
            requiresStop={paneIsBusy}
            onOpenChange={setForkDialogOpen}
            onStopCurrentResponse={() => paneSession.pauseCurrentResponse()}
            onPrepareDeviceWorkspace={prepareDeviceWorkspace}
            onDeleteDeviceWorkspace={deleteDeviceWorkspace}
            onGetDeviceHomeDirectory={getDeviceHomeDirectory}
            onGetProjectWorkspaceRoot={getProjectWorkspaceRoot}
            onListDeviceDirectories={listDeviceDirectories}
            onCreateDeviceDirectory={createDeviceDirectory}
            onFork={async target => {
              await forkCurrentRuntimeTask(target, {
                source: currentRuntimeTask,
              })
            }}
          />
        )}
        <TaskSupervisorControl
          open={supervisorDialogOpen && !issueExecutionReadOnly}
          supervisor={supervisor}
          initialConfig={pendingSupervisorConfig}
          defaultModelSelection={appPreferences?.preferences.supervisorModelSelection ?? null}
          defaultIntervalSeconds={appPreferences?.preferences.supervisorIntervalSeconds ?? 30}
          defaultInstructions={appPreferences?.preferences.supervisorPrinciples ?? ''}
          models={paneDeviceModels}
          onOpenChange={open =>
            setSupervisorDialogTaskKey(
              open && !issueExecutionReadOnly ? supervisorDialogScopeKey : null
            )
          }
          onSet={setTaskSupervisor}
          onClear={clearTaskSupervisor}
          onRunNow={currentRuntimeTask ? runTaskSupervisorNow : undefined}
        />
        <TransientNotice
          message={additionalHarnessError}
          tone="error"
          onClear={() => setAdditionalHarnessError(null)}
        />
        <TransientNotice
          message={fileOpenError}
          tone="error"
          onClear={() => setFileOpenError(null)}
        />
        <TransientNotice
          message={todoBindingError}
          tone="error"
          onClear={clearTodoBindingError}
          action={projectSpaceContextRetryAction}
        />
        <TransientNotice message={cloudActionNotice} onClear={clearCloudActionNotice} />
        <TaskBoardAssociationDialog
          key={
            taskBoardAssociation
              ? `board-association-${taskBoardAssociation.project.project_store}:${taskBoardAssociation.project.id}`
              : 'board-association-closed'
          }
          project={taskBoardAssociation?.project ?? null}
          currentProject={boundCloudProject}
          items={taskBoardAssociation?.items ?? []}
          loading={taskBoardAssociation?.loading ?? false}
          pending={taskBoardAssociation?.pending ?? false}
          onClose={closeTaskBoardAssociation}
          onCreate={associateRuntimeTaskWithNewItem}
          onSelect={associateRuntimeTaskWithExistingItem}
        />
        {deliveryDialogOpen && activeDeliveryItem && currentRuntimeTask && boundProjectSpaceApi && (
          <DeliveryDialog
            item={activeDeliveryItem}
            runtimeTask={currentRuntimeTask}
            runtimeTaskTitle={runtimeTaskTitle}
            transcript={paneSession.transcript}
            deliveryApi={boundProjectSpaceApi}
            onCancel={closeDeliveryDialog}
            onDelivered={finishDelivery}
          />
        )}
      </>
    </main>
  )
  if (assistantSurface)
    return (
      <>
        {content}
        {model.panelActions.panelActionDialogs}
      </>
    )

  return (
    <AttachmentPreviewContext.Provider value={openAttachment}>
      <ImageEditProvider actions={imageEditSubmission} scope={paneSession.scopeKey}>
        {content}
      </ImageEditProvider>
      {model.panelActions.panelActionDialogs}
    </AttachmentPreviewContext.Provider>
  )
}
