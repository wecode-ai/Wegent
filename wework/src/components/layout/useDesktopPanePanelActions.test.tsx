import { act, fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { normalizeRightWorkspaceBrowserState } from './desktopWorkbenchMainHelpers'
import { createDesktopPaneSidebarService } from './desktopPaneSidebarService'
import { createDesktopPaneWorkspaceStateForPane } from './desktopPaneWorkspaceState'
import { useDesktopPanePanelActions } from './useDesktopPanePanelActions'
import type { RightWorkspacePanelTab } from './workspace-panels/RightWorkspacePanel'
import { rightWorkspaceDshSidebar } from './workspace-panels/rightWorkspaceDshSidebar'

vi.mock('@/lib/embedded-browser', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/embedded-browser')>()),
  closeEmbeddedBrowser: vi.fn(async () => {}),
}))

test.each([
  { tabs: ['review'], selected: 'browser:A', expected: 'review' },
  { tabs: ['review', 'plan'], selected: 'plan', expected: 'plan' },
  { tabs: ['work-item', 'review'], selected: 'work-item', expected: 'review' },
  { tabs: ['review'], selected: 'launcher', expected: 'launcher' },
  { tabs: [], selected: 'browser:A', expected: 'launcher' },
] as const)(
  'uses current tabs when confirming a browser close ($selected to $expected)',
  async ({ tabs, selected, expected }) => {
    const state = createDesktopPaneWorkspaceStateForPane(undefined, {
      'browser:A': normalizeRightWorkspaceBrowserState(
        'browser:A',
        { hasActiveDownload: true },
        'A'
      ),
    })
    state.setRightPanelOpen(true)
    state.setRightPanelExpanded(true)
    state.setRightPanelExtensionTabs({
      'dsh:B': { internalId: 'dsh:B', tab: { id: 'B', type: 'extension', title: 'B' } },
    })
    state.setRightPanelTabs(['browser:A', 'dsh:B', ...tabs])
    state.setRightPanelView('browser:A')
    let workItemContextAvailable = true
    let close!: ReturnType<typeof useDesktopPanePanelActions>['closeRightPanelTab']
    function Harness() {
      const actions = useDesktopPanePanelActions({
        ...state,
        browserStatesRef: {
          get current() {
            return state.getSnapshot().browserStates
          },
        },
        rightPanelExtensionTabsRef: { current: state.getSnapshot().rightPanelExtensionTabs },
        effectiveRightPanelTabs: state.getSnapshot().rightPanelTabs,
        removeRightPanelTab: (tab: RightWorkspacePanelTab) =>
          state.removeRightPanelTab(
            tab,
            candidate => workItemContextAvailable || candidate !== 'work-item'
          ),
        paneMessages: [],
        services: {},
        t: (key: string) => key,
      } as Parameters<typeof useDesktopPanePanelActions>[0])
      close = actions.closeRightPanelTab
      return actions.panelActionDialogs
    }
    render(<Harness />)
    let pending!: Promise<void>
    act(() => {
      pending = close('browser:A')
    })
    const confirm = screen.getByTestId('confirmation-request-confirm')
    const sidebar = createDesktopPaneSidebarService(state)
    sidebar.reconcile({
      active: true,
      scope: { sessionId: 'pane' },
      closeTab: close,
      openTab: state.setRightPanelView,
      openExtensionTab: vi.fn(),
    })
    try {
      rightWorkspaceDshSidebar.closeTab('B')
      if (selected !== 'browser:A') state.setRightPanelView(selected)
      if (selected === 'work-item') workItemContextAvailable = false
    } finally {
      sidebar.suspend()
    }
    await act(async () => {
      fireEvent.click(confirm)
      await pending
    })
    expect(state.getSnapshot()).toMatchObject({
      rightPanelTabs: tabs,
      rightPanelView: expected,
      rightPanelOpen: tabs.length > 0,
      rightPanelExpanded: tabs.length > 0,
    })
    const settled = state.getSnapshot()
    await close('browser:A')
    expect(state.getSnapshot()).toBe(settled)
  }
)
