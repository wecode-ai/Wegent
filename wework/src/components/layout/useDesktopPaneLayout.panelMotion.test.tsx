import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { useDesktopPaneLayout } from './useDesktopPaneLayout'

const mocked = vi.hoisted(() => ({
  workbenchWidth: 1158,
  rightSplitChatWidth: 503,
}))

vi.mock('@wegent/collaboration/dom-events', () => ({
  useElementWidth: () => [mocked.workbenchWidth, () => () => {}] as const,
}))

vi.mock('./workspace-panels/useResizableWorkspacePanel', async importOriginal => {
  const actual =
    await importOriginal<typeof import('./workspace-panels/useResizableWorkspacePanel')>()
  return {
    ...actual,
    useResizableRightSplitChat: () => ({
      width: mocked.rightSplitChatWidth,
      resizing: false,
      handleResizeStart: vi.fn(),
    }),
  }
})

type LayoutSnapshot = ReturnType<typeof useDesktopPaneLayout>

function createHarness() {
  let latest!: LayoutSnapshot
  function Harness({
    rightPanelOpen,
    environmentInfoPinned = true,
  }: {
    rightPanelOpen: boolean
    environmentInfoPinned?: boolean
  }) {
    latest = useDesktopPaneLayout({
      workbenchVisible: true,
      sidebarResizing: false,
      onEnvironmentInfoVisibilityChange: vi.fn(),
      activeLocalHarnessSession: null,
      paneActive: true,
      paneVisible: true,
      paneId: 'pane-1',
      environmentInfoPinned,
      environmentInfoOverlayOpen: false,
      currentRuntimeTask: { deviceId: 'dev-1', taskId: 'task-1' },
      workItemContextAvailable: false,
      workspaceProject: null,
      workspaceTarget: null,
      supervisorDialogScopeKey: 'scope-1',
      setSupervisorDialogTaskKey: vi.fn(),
      rightPanelOpen,
      rightPanelExpanded: false,
      rightPanelView: 'browser:1',
      rightPanelTabs: ['browser:1'],
      selectedWorkspaceFile: null,
      fileTabs: {},
      setRightPanelOpen: vi.fn(),
      setRightPanelExpanded: vi.fn(),
      openFileRequest: null,
    })
    return null
  }
  return { Harness, read: () => latest }
}

afterEach(() => {
  mocked.workbenchWidth = 1158
  mocked.rightSplitChatWidth = 503
  vi.restoreAllMocks()
})

describe('useDesktopPaneLayout right panel motion locking', () => {
  test('keeps closed geometry during open Commit 1, switches at Commit 2, and reveals closed width immediately on close slide', () => {
    const { Harness, read } = createHarness()
    const { rerender } = render(<Harness rightPanelOpen={false} />)

    // Closed steady state with docked 320px environment panel
    expect(read().chatViewportLockedWidth).toBeNull()
    expect(read().environmentInfoPanelExpanded).toBe(true)
    expect(read().environmentInfoPanelSpacerActive).toBe(true)
    expect(read().rightTitlebarActionsWidth).toBe('5rem')

    // Open Commit 1 (slideOpen=false): panel prepares offscreen without snapping chat or titlebar
    rerender(<Harness rightPanelOpen />)
    expect(read().rightPanelPresent).toBe(true)
    expect(read().rightPanelSlideOpen).toBe(false)
    expect(read().chatViewportLockedWidth).toBeNull()
    expect(read().environmentInfoPanelExpanded).toBe(true)
    expect(read().environmentInfoPanelSpacerActive).toBe(true)
    expect(read().rightTitlebarActionsWidth).toBe('5rem')

    // Open Commit 2 (slideOpen=true): chat locks to open width as panel begins sliding
    act(() => read().finishRightPanelReveal())
    expect(read().rightPanelSlideOpen).toBe(true)
    expect(read().rightPanelSettled).toBe(false)
    expect(read().chatViewportLockedWidth).toBe(503)
    expect(read().environmentInfoPanelExpanded).toBe(false)
    expect(read().environmentInfoPanelSpacerActive).toBe(false)
    expect(read().rightTitlebarActionsWidth).toBe('7rem')

    // Open settled: releases lock with identical 503px layout
    act(() => read().finishRightPanelEnter())
    expect(read().rightPanelSettled).toBe(true)
    expect(read().chatViewportLockedWidth).toBeNull()
    expect(read().rightTitlebarActionsWidth).toBe('7rem')

    // Close Commit 1 (open=false, slideOpen=true): holds open width while preparing docked chrome
    rerender(<Harness rightPanelOpen={false} />)
    expect(read().rightPanelPresent).toBe(true)
    expect(read().rightPanelSlideOpen).toBe(true)
    expect(read().chatViewportLockedWidth).toBe(503)
    expect(read().environmentInfoPanelSpacerActive).toBe(false)
    expect(read().rightTitlebarActionsWidth).toBe('5rem')

    // Close Commit 2 (open=false, slideOpen=false): locks to full closed viewport width + 320px spacer
    // immediately so the departing panel uncovers the final layout without an end-of-close pop
    act(() => read().finishRightPanelClosePrep())
    expect(read().rightPanelSlideOpen).toBe(false)
    expect(read().rightPanelSettled).toBe(false)
    expect(read().chatViewportLockedWidth).toBe(1158)
    expect(read().environmentInfoPanelSpacerActive).toBe(true)

    // Mid-flight reopen during close switches cleanly back to open width
    rerender(<Harness rightPanelOpen />)
    expect(read().rightPanelSlideOpen).toBe(true)
    expect(read().chatViewportLockedWidth).toBe(503)
    expect(read().environmentInfoPanelSpacerActive).toBe(false)

    // Mid-flight close during open switches cleanly back to closed width
    rerender(<Harness rightPanelOpen={false} />)
    expect(read().rightPanelSlideOpen).toBe(false)
    expect(read().chatViewportLockedWidth).toBe(1158)
    expect(read().environmentInfoPanelSpacerActive).toBe(true)

    // Close settled: releases lock with identical 1158px + 320px spacer layout
    act(() => read().finishRightPanelExit())
    expect(read().rightPanelPresent).toBe(false)
    expect(read().rightPanelSettled).toBe(true)
    expect(read().chatViewportLockedWidth).toBeNull()
    expect(read().environmentInfoPanelExpanded).toBe(true)
    expect(read().environmentInfoPanelSpacerActive).toBe(true)
  })
})
