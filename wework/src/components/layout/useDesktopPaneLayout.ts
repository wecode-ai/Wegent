import { createDesktopPaneSurfacePort } from './desktopPaneSurfacePort'
import type { DesktopWorkbenchPaneProps } from './desktopWorkbenchMainHelpers'
import { useElementWidth } from '@wegent/collaboration/dom-events'
import { useCallback, useMemo, useRef, useState } from 'react'
import type { WorkspaceFileOpenRequest } from '@/types/workspace-files'
import type {
  RightWorkspacePanelHandle,
  RightWorkspacePanelTab,
} from './workspace-panels/RightWorkspacePanel'
import { isRightWorkspaceExtensionTab } from './workspace-panels/rightWorkspaceDshSidebar'
import {
  RIGHT_SPLIT_MAIN_MIN_WIDTH,
  RIGHT_SPLIT_PANEL_MIN_WIDTH,
  RIGHT_WORKSPACE_COMPACT_PANEL_DEFAULT_WIDTH,
  useResizableRightSplitChat,
} from './workspace-panels/useResizableWorkspacePanel'
import { isDesktopRuntime } from '@/lib/runtime-environment'
import { useWorkbenchPaneEnvironment } from './useWorkbenchPaneEnvironment'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  DOCKED_ENVIRONMENT_INFO_WIDTH,
  MIN_CHAT_COLUMN_WIDTH_FOR_DOCKED_ENVIRONMENT_INFO,
} from './desktopWorkbenchMainHelpers'
import type {
  DesktopPaneWorkspaceState,
  DesktopPaneWorkspaceSnapshot,
} from './desktopPaneWorkspaceState'
import type { Dispatch, SetStateAction } from 'react'
interface Input {
  workbenchVisible: DesktopWorkbenchPaneProps['workbenchVisible']
  sidebarResizing: DesktopWorkbenchPaneProps['sidebarResizing']
  onEnvironmentInfoVisibilityChange: DesktopWorkbenchPaneProps['onEnvironmentInfoVisibilityChange']
  activeLocalHarnessSession: DesktopWorkbenchPaneProps['activeLocalHarnessSession']
  paneActive: boolean
  paneVisible: boolean
  paneId: string
  environmentInfoPinned: boolean
  environmentInfoOverlayOpen: boolean
  currentRuntimeTask: RuntimeTaskAddress | null
  workItemContextAvailable: boolean
  workspaceProject: ReturnType<typeof useWorkbenchPaneEnvironment>['workspaceProject']
  workspaceTarget: ReturnType<typeof useWorkbenchPaneEnvironment>['workspaceTarget']
  supervisorDialogScopeKey: string
  setSupervisorDialogTaskKey: Dispatch<SetStateAction<string | null>>
  rightPanelOpen: boolean
  rightPanelExpanded: boolean
  rightPanelView: DesktopPaneWorkspaceSnapshot['rightPanelView']
  rightPanelTabs: DesktopPaneWorkspaceSnapshot['rightPanelTabs']
  selectedWorkspaceFile: DesktopPaneWorkspaceSnapshot['selectedWorkspaceFile']
  fileTabs: DesktopPaneWorkspaceSnapshot['fileTabs']
  setRightPanelOpen: DesktopPaneWorkspaceState['setRightPanelOpen']
  setRightPanelExpanded: DesktopPaneWorkspaceState['setRightPanelExpanded']
  openFileRequest: WorkspaceFileOpenRequest | null
}
export function useDesktopPaneLayout({
  workbenchVisible,
  sidebarResizing,
  onEnvironmentInfoVisibilityChange,
  activeLocalHarnessSession,
  paneActive,
  paneVisible,
  paneId,
  environmentInfoPinned,
  environmentInfoOverlayOpen,
  currentRuntimeTask,
  workItemContextAvailable,
  workspaceProject,
  workspaceTarget,
  supervisorDialogScopeKey,
  setSupervisorDialogTaskKey,
  rightPanelOpen,
  rightPanelExpanded,
  rightPanelView,
  rightPanelTabs,
  selectedWorkspaceFile,
  fileTabs,
  setRightPanelOpen,
  setRightPanelExpanded,
  openFileRequest,
}: Input) {
  const rightWorkspacePanelRef = useRef<RightWorkspacePanelHandle>(null)
  const isDesktop = isDesktopRuntime()
  const workbenchMainRef = useRef<HTMLElement | null>(null)
  const workbenchScrollRef = useRef<HTMLDivElement | null>(null)
  const workbenchScrollbarRef = useRef<HTMLDivElement | null>(null)
  const conversationSurfaceRef = useRef<HTMLDivElement | null>(null)
  // Pause observation offscreen without switching the retained pane to its
  // unmeasured layout. Reattaching measures the current width before paint.
  const [measuredWidth, observeWidth] = useElementWidth<HTMLElement>()
  const visible = paneVisible && workbenchVisible
  const measureWorkbenchWidth = paneActive && visible ? observeWidth : undefined
  const workbenchContentWidth = measureWorkbenchWidth ? measuredWidth : 0
  const restoreSurfaceScope = useMemo(
    () =>
      createDesktopPaneSurfacePort(
        JSON.stringify([paneActive, paneVisible, activeLocalHarnessSession?.sessionId]),
        paneActive && paneVisible
      ),
    [paneActive, paneVisible, activeLocalHarnessSession?.sessionId]
  )
  const setWorkbenchMainRef = useCallback(
    (element: HTMLElement | null) => {
      workbenchMainRef.current = element
      restoreSurfaceScope(element)
      const stopMeasuring = measureWorkbenchWidth?.(element)
      return () => {
        stopMeasuring?.()
        workbenchMainRef.current = null
      }
    },
    [measureWorkbenchWidth, restoreSurfaceScope]
  )
  const [environmentInfoPanelElement, setEnvironmentInfoPanelRef] = useState<HTMLElement | null>(
    null
  )
  const [rightPanelMotion, setRightPanelMotion] = useState(() => ({
    open: rightPanelOpen,
    retained: rightPanelOpen,
    slideOpen: rightPanelOpen,
    settled: true,
  }))
  const finishRightPanelReveal = useCallback(() => {
    setRightPanelMotion(current =>
      current.open && !current.slideOpen ? { ...current, slideOpen: true } : current
    )
  }, [])
  const finishRightPanelClosePrep = useCallback(() => {
    setRightPanelMotion(current =>
      !current.open && current.slideOpen ? { ...current, slideOpen: false } : current
    )
  }, [])
  const finishRightPanelEnter = useCallback(() => {
    setRightPanelMotion(current =>
      current.open && current.slideOpen && !current.settled
        ? { ...current, settled: true }
        : current
    )
  }, [])
  const finishRightPanelExit = useCallback(() => {
    setRightPanelMotion(current =>
      !current.open && !current.slideOpen && (current.retained || !current.settled)
        ? { ...current, retained: false, settled: true }
        : current
    )
  }, [])
  const closeRightPanel = () => {
    setRightPanelExpanded(false)
    setRightPanelOpen(false)
    setRightPanelMotion({ open: false, retained: false, slideOpen: false, settled: true })
  }
  const compactRightPanelOpen =
    rightPanelView === 'subagents' || isRightWorkspaceExtensionTab(rightPanelView)
  const [lastOpenCompactPanel, setLastOpenCompactPanel] = useState(compactRightPanelOpen)
  if (rightPanelOpen && lastOpenCompactPanel !== compactRightPanelOpen) {
    setLastOpenCompactPanel(compactRightPanelOpen)
  }
  const effectiveCompactRightPanel = rightPanelOpen
    ? compactRightPanelOpen
    : rightPanelMotion.retained && lastOpenCompactPanel
  const {
    width: rightSplitChatWidth,
    resizing: rightSplitResizing,
    handleResizeStart: handleRightSplitResizeStart,
    handleKeyDown: handleRightSplitResizeKeyDown,
  } = useResizableRightSplitChat({
    containerRef: workbenchMainRef,
    onCollapse: closeRightPanel,
    defaultPanelWidth: effectiveCompactRightPanel
      ? RIGHT_WORKSPACE_COMPACT_PANEL_DEFAULT_WIDTH
      : undefined,
  })
  const [lastOpenPanelExpanded, setLastOpenPanelExpanded] = useState(rightPanelExpanded)
  if (rightPanelOpen && lastOpenPanelExpanded !== rightPanelExpanded) {
    setLastOpenPanelExpanded(rightPanelExpanded)
  }
  const temporaryChatAvailable = !activeLocalHarnessSession
  const canBrowseFiles = Boolean(
    workspaceProject ||
    workspaceTarget ||
    selectedWorkspaceFile?.target ||
    openFileRequest?.target ||
    openFileRequest?.attachment ||
    Object.keys(fileTabs).length
  )
  const isRightPanelTabAvailable = useCallback(
    (tab: RightWorkspacePanelTab) =>
      (workItemContextAvailable || tab !== 'work-item') &&
      (canBrowseFiles || tab !== 'files') &&
      (temporaryChatAvailable || !tab.startsWith('chat:')),
    [canBrowseFiles, temporaryChatAvailable, workItemContextAvailable]
  )
  const effectiveRightPanelTabs = useMemo(() => {
    const permittedTabs =
      workItemContextAvailable && canBrowseFiles && temporaryChatAvailable
        ? rightPanelTabs
        : rightPanelTabs.filter(isRightPanelTabAvailable)
    return rightPanelView !== 'launcher' &&
      isRightPanelTabAvailable(rightPanelView) &&
      !permittedTabs.includes(rightPanelView)
      ? [...permittedTabs, rightPanelView]
      : permittedTabs
  }, [
    canBrowseFiles,
    isRightPanelTabAvailable,
    rightPanelTabs,
    rightPanelView,
    temporaryChatAvailable,
    workItemContextAvailable,
  ])
  const effectiveRightPanelView =
    (!temporaryChatAvailable && rightPanelView.startsWith('chat:')) ||
    (!workItemContextAvailable && rightPanelView === 'work-item')
      ? 'launcher'
      : rightPanelView
  const [lastOpenPanelView, setLastOpenPanelView] = useState(effectiveRightPanelView)
  if (rightPanelOpen && lastOpenPanelView !== effectiveRightPanelView) {
    setLastOpenPanelView(effectiveRightPanelView)
  }
  const environmentInfoDockActive =
    Boolean(currentRuntimeTask) &&
    workbenchContentWidth - DOCKED_ENVIRONMENT_INFO_WIDTH >=
      MIN_CHAT_COLUMN_WIDTH_FOR_DOCKED_ENVIRONMENT_INFO
  const environmentInfoDockOpen = environmentInfoDockActive && environmentInfoPinned
  const rightPanelTransitionDisabled =
    sidebarResizing ||
    rightSplitResizing ||
    !paneVisible ||
    !workbenchVisible ||
    (rightPanelOpen ? rightPanelExpanded : lastOpenPanelExpanded)
  const needsReducedMotionCheck =
    !rightPanelTransitionDisabled &&
    (rightPanelMotion.open !== rightPanelOpen ||
      !rightPanelMotion.settled ||
      rightPanelMotion.slideOpen !== rightPanelOpen)
  const prefersReducedMotion =
    needsReducedMotionCheck &&
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  const rightPanelInstant = rightPanelTransitionDisabled || prefersReducedMotion
  if (rightPanelMotion.open !== rightPanelOpen) {
    if (rightPanelOpen) {
      setRightPanelMotion({
        open: true,
        retained: true,
        slideOpen: rightPanelMotion.retained || rightPanelInstant,
        settled: rightPanelInstant,
      })
    } else {
      setRightPanelMotion({
        open: false,
        retained: rightPanelInstant ? false : rightPanelMotion.retained,
        // Align the close clock to the next vsync after Commit 1 prepares docked chrome and deferral.
        slideOpen: !rightPanelInstant && rightPanelMotion.settled && rightPanelMotion.slideOpen,
        settled: rightPanelInstant || !rightPanelMotion.retained,
      })
    }
  } else if (
    rightPanelInstant &&
    (!rightPanelMotion.settled || rightPanelMotion.slideOpen !== rightPanelOpen)
  ) {
    setRightPanelMotion({
      open: rightPanelOpen,
      retained: rightPanelOpen,
      slideOpen: rightPanelOpen,
      settled: true,
    })
  }
  const rightPanelPresent = rightPanelOpen || rightPanelMotion.retained
  const rightPanelSlideOpen = rightPanelInstant ? rightPanelOpen : rightPanelMotion.slideOpen
  const rightPanelSettled = rightPanelInstant || rightPanelMotion.settled
  const rightPanelVisualPresent =
    rightPanelSlideOpen || (!rightPanelOpen && rightPanelMotion.retained)
  const rightPanelLayoutExpanded =
    rightPanelPresent && (rightPanelOpen ? rightPanelExpanded : lastOpenPanelExpanded)
  const rightPanelMotionActive =
    rightPanelPresent &&
    !rightPanelSettled &&
    !rightPanelTransitionDisabled &&
    !rightPanelLayoutExpanded
  // Only panel geometry can reuse a hidden measurement. Docking requires a live width.
  const panelLayoutWidth = !visible && !rightPanelPresent ? measuredWidth : workbenchContentWidth
  const rightPanelTargetPx =
    panelLayoutWidth > 0 && !rightPanelLayoutExpanded
      ? Math.max(RIGHT_SPLIT_PANEL_MIN_WIDTH, Math.round(panelLayoutWidth - rightSplitChatWidth))
      : null
  const chatColumnWidth =
    rightPanelPresent && !rightPanelLayoutExpanded && !rightPanelTargetPx
      ? rightSplitChatWidth
      : '100%'
  const chatColumnMaxWidth =
    rightPanelPresent && !rightPanelLayoutExpanded && !rightPanelTargetPx
      ? `calc(100% - ${RIGHT_SPLIT_PANEL_MIN_WIDTH}px)`
      : '100%'
  const availableChatColumnWidth = rightPanelVisualPresent
    ? rightSplitChatWidth
    : workbenchContentWidth
  const environmentInfoDocked =
    Boolean(currentRuntimeTask) &&
    availableChatColumnWidth - DOCKED_ENVIRONMENT_INFO_WIDTH >=
      MIN_CHAT_COLUMN_WIDTH_FOR_DOCKED_ENVIRONMENT_INFO
  const environmentInfoOpen = environmentInfoDocked
    ? environmentInfoPinned
    : environmentInfoOverlayOpen
  const environmentInfoPanelExpanded = environmentInfoDocked && environmentInfoOpen
  const environmentInfoPanelVisible =
    environmentInfoPanelExpanded ||
    (environmentInfoDockOpen && rightPanelMotionActive && !rightPanelLayoutExpanded)
  const dockedEnvFlowPx =
    !environmentInfoPanelExpanded && !rightPanelLayoutExpanded && environmentInfoDockOpen
      ? DOCKED_ENVIRONMENT_INFO_WIDTH
      : 0
  const rightPanelClosedFlowWidth = dockedEnvFlowPx > 0 ? `${dockedEnvFlowPx}px` : '0px'
  const rightPanelEnvFlowRatio =
    dockedEnvFlowPx > 0 && rightPanelTargetPx ? dockedEnvFlowPx / rightPanelTargetPx : 0
  const rightPanelEnvSlideRatio =
    rightPanelEnvFlowRatio > 0 ? Math.max(0, 1 - rightPanelEnvFlowRatio) : 0
  const setEnvironmentInfoOpen = useCallback(
    (open: boolean) => {
      if (environmentInfoDocked || (environmentInfoPanelVisible && !open)) {
        onEnvironmentInfoVisibilityChange(paneId, { pinned: open })
        return
      }
      onEnvironmentInfoVisibilityChange(paneId, { overlayOpen: open })
    },
    [environmentInfoDocked, environmentInfoPanelVisible, onEnvironmentInfoVisibilityChange, paneId]
  )
  const openSupervisorDialog = useCallback(() => {
    setSupervisorDialogTaskKey(supervisorDialogScopeKey)
    if (!environmentInfoDocked) {
      onEnvironmentInfoVisibilityChange(paneId, { overlayOpen: false })
    }
  }, [
    environmentInfoDocked,
    onEnvironmentInfoVisibilityChange,
    paneId,
    setSupervisorDialogTaskKey,
    supervisorDialogScopeKey,
  ])
  const paneTitleWidth = rightPanelPresent ? chatColumnWidth : '100%'
  const rightPanelWidth = rightPanelLayoutExpanded
    ? '100%'
    : `max(${RIGHT_SPLIT_PANEL_MIN_WIDTH}px, calc(100% - ${rightSplitChatWidth}px))`
  const rightPanelShellWidth = rightPanelWidth
  const rightPanelInnerWidth = rightPanelLayoutExpanded
    ? '100%'
    : rightPanelTargetPx
      ? `${rightPanelTargetPx}px`
      : '100%'
  // Reserve 2px before the group, 28px per button, 4px between peers and 6px at the edge.
  const rightTitlebarActionsWidth = rightPanelOpen && rightPanelSlideOpen ? '6.25rem' : '4.25rem'
  const temporaryChatExpanded =
    temporaryChatAvailable && rightPanelExpanded && rightPanelView.startsWith('chat:')
  const suppressLauncherOnExit =
    !rightPanelOpen &&
    rightPanelPresent &&
    lastOpenPanelView !== 'launcher' &&
    effectiveRightPanelView === 'launcher' &&
    effectiveRightPanelTabs.length === 0
  const shouldRenderRightPanel =
    (rightPanelPresent && !suppressLauncherOnExit) || effectiveRightPanelTabs.length > 0
  // Lock the scroller viewport to its destination width only once the slide actually starts so
  // opening does not snap/freeze during Commit 1 and closing reveals the final layout immediately
  // without stalling until transition.finished.
  const chatViewportLockedWidth =
    rightPanelVisualPresent &&
    !rightPanelLayoutExpanded &&
    !rightPanelSettled &&
    rightPanelTargetPx !== null &&
    workbenchContentWidth > rightPanelTargetPx
      ? rightPanelSlideOpen
        ? workbenchContentWidth - rightPanelTargetPx
        : workbenchContentWidth
      : null
  const environmentInfoPanelSpacerActive =
    environmentInfoPanelExpanded ||
    (chatViewportLockedWidth === workbenchContentWidth &&
      !rightPanelOpen &&
      !rightPanelSlideOpen &&
      environmentInfoDockOpen)
  const chatContentResizing = sidebarResizing || rightSplitResizing
  return {
    rightWorkspacePanelRef,
    isDesktop,
    workbenchScrollRef,
    workbenchScrollbarRef,
    conversationSurfaceRef,
    setWorkbenchMainRef,
    environmentInfoPanelElement,
    setEnvironmentInfoPanelRef,
    handleRightSplitResizeStart,
    handleRightSplitResizeKeyDown,
    rightPanelMinWidth: RIGHT_SPLIT_PANEL_MIN_WIDTH,
    rightPanelMaxWidth: Math.max(
      RIGHT_SPLIT_PANEL_MIN_WIDTH,
      Math.round(workbenchContentWidth - RIGHT_SPLIT_MAIN_MIN_WIDTH)
    ),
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
    chatColumnWidth,
    chatColumnMaxWidth,
    chatViewportLockedWidth,
    environmentInfoDocked,
    environmentInfoDockActive,
    environmentInfoDockOpen,
    environmentInfoOpen,
    environmentInfoPanelExpanded,
    environmentInfoPanelSpacerActive,
    environmentInfoPanelVisible,
    setEnvironmentInfoOpen,
    openSupervisorDialog,
    paneTitleWidth,
    rightPanelShellWidth,
    rightPanelInnerWidth,
    rightTitlebarActionsWidth,
    temporaryChatAvailable,
    canBrowseFiles,
    effectiveRightPanelTabs,
    isRightPanelTabAvailable,
    effectiveRightPanelView,
    temporaryChatExpanded,
    shouldRenderRightPanel,
    chatContentResizing,
  }
}
