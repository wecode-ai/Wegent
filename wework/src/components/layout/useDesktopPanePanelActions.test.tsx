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
    const browserStatesRef = {
      get current() {
        return state.getSnapshot().browserStates
      },
    }
    let workItemContextAvailable = true
    let close!: ReturnType<typeof useDesktopPanePanelActions>['closeRightPanelTab']
    function Harness() {
      const actions = useDesktopPanePanelActions({
        ...state,
        browserStatesRef,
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

test('supports pinning, reopening closed tabs, and closing other/right unpinned browser tabs', async () => {
  const state = createDesktopPaneWorkspaceStateForPane(undefined, {
    'browser:1': normalizeRightWorkspaceBrowserState(
      'browser:1',
      { url: 'https://one.example/', title: 'One' },
      'browser-1'
    ),
    'browser:2': normalizeRightWorkspaceBrowserState(
      'browser:2',
      { url: 'https://two.example/', title: 'Two', customTitle: 'Custom Two' },
      'browser-2'
    ),
    'browser:3': normalizeRightWorkspaceBrowserState(
      'browser:3',
      { url: 'https://three.example/', title: 'Three' },
      'browser-3'
    ),
  })
  state.setRightPanelOpen(true)
  state.setRightPanelTabs(['review', 'browser:1', 'browser:2', 'browser:3'])
  state.setRightPanelView('browser:2')

  const browserStatesRef = {
    get current() {
      return state.getSnapshot().browserStates
    },
  }
  const openBrowserTab = vi.fn()
  let actionsRef!: ReturnType<typeof useDesktopPanePanelActions>
  function Harness() {
    const snapshot = state.getSnapshot()
    actionsRef = useDesktopPanePanelActions({
      ...state,
      browserStatesRef,
      rightPanelExtensionTabsRef: { current: snapshot.rightPanelExtensionTabs },
      effectiveRightPanelTabs: snapshot.rightPanelTabs,
      removeRightPanelTab: (tab: RightWorkspacePanelTab) =>
        state.removeRightPanelTab(tab, () => true),
      openBrowserTab,
      paneMessages: [],
      services: {},
      t: (key: string) => key,
    } as unknown as Parameters<typeof useDesktopPanePanelActions>[0])
    return actionsRef.panelActionDialogs
  }
  const view = render(<Harness />)

  // Pinning browser:2 moves it to the leading pinned group.
  act(() => {
    actionsRef.togglePinBrowserTab('browser:2')
  })
  view.rerender(<Harness />)
  expect(state.getSnapshot().rightPanelTabs).toEqual([
    'browser:2',
    'review',
    'browser:1',
    'browser:3',
  ])
  expect(state.getSnapshot().browserStates['browser:2']?.pinned).toBe(true)

  // Closing tabs to the right of browser:1 closes browser:3 only (never review or pinned browser:2).
  await act(async () => {
    await actionsRef.closeBrowserTabsToRight('browser:1')
  })
  view.rerender(<Harness />)
  expect(state.getSnapshot().rightPanelTabs).toEqual(['browser:2', 'review', 'browser:1'])
  expect(state.getSnapshot().closedBrowserTabs).toEqual([
    expect.objectContaining({ url: 'https://three.example/', title: 'Three' }),
  ])

  // Closing other tabs from browser:2 closes unpinned browser:1 while keeping review and browser:2.
  await act(async () => {
    await actionsRef.closeOtherBrowserTabs('browser:2')
  })
  view.rerender(<Harness />)
  expect(state.getSnapshot().rightPanelTabs).toEqual(['browser:2', 'review'])
  expect(state.getSnapshot().closedBrowserTabs.map(entry => entry.url)).toEqual([
    'https://three.example/',
    'https://one.example/',
  ])

  // Reopening restores the most recently closed tab (LIFO).
  act(() => {
    actionsRef.reopenClosedBrowserTab()
  })
  expect(openBrowserTab).toHaveBeenCalledWith(
    expect.objectContaining({ url: 'https://one.example/' }),
    undefined,
    expect.objectContaining({ title: 'One' }),
    undefined,
    2
  )
  expect(state.getSnapshot().closedBrowserTabs.map(entry => entry.url)).toEqual([
    'https://three.example/',
  ])
})

test('batch close records live removal indices so LIFO reopen preserves original tab order', async () => {
  const state = createDesktopPaneWorkspaceStateForPane(undefined, {
    'browser:1': normalizeRightWorkspaceBrowserState(
      'browser:1',
      { url: 'https://one.example/', title: 'One' },
      'browser-1'
    ),
    'browser:2': normalizeRightWorkspaceBrowserState(
      'browser:2',
      { url: 'https://two.example/', title: 'Two' },
      'browser-2'
    ),
    'browser:3': normalizeRightWorkspaceBrowserState(
      'browser:3',
      { url: 'https://three.example/', title: 'Three' },
      'browser-3'
    ),
    'browser:4': normalizeRightWorkspaceBrowserState(
      'browser:4',
      { url: 'https://four.example/', title: 'Four' },
      'browser-4'
    ),
  })
  state.setRightPanelOpen(true)
  state.setRightPanelTabs(['browser:1', 'browser:2', 'browser:3', 'browser:4'])
  state.setRightPanelView('browser:1')
  const browserStatesRef = {
    get current() {
      return state.getSnapshot().browserStates
    },
  }
  let nextSeq = 5
  const openBrowserTab = vi.fn(
    (
      request?: { url: string } | null,
      _targetTab?: unknown,
      overrides: Record<string, unknown> = {},
      _after?: unknown,
      insertIndex?: number
    ) => {
      const tab = `browser:${nextSeq++}` as `browser:${string}`
      state.setBrowserStates(current => ({
        ...current,
        [tab]: normalizeRightWorkspaceBrowserState(
          tab,
          { url: request?.url ?? null, ...(overrides as Record<string, never>) },
          tab
        ),
      }))
      state.setRightPanelTabs(current => {
        const at =
          typeof insertIndex === 'number' ? Math.min(insertIndex, current.length) : current.length
        return [...current.slice(0, at), tab, ...current.slice(at)]
      })
      return tab
    }
  )
  let actionsRef!: ReturnType<typeof useDesktopPanePanelActions>
  function Harness() {
    const snapshot = state.getSnapshot()
    actionsRef = useDesktopPanePanelActions({
      ...state,
      browserStatesRef,
      rightPanelExtensionTabsRef: { current: snapshot.rightPanelExtensionTabs },
      effectiveRightPanelTabs: snapshot.rightPanelTabs,
      removeRightPanelTab: (tab: RightWorkspacePanelTab) =>
        state.removeRightPanelTab(tab, () => true),
      openBrowserTab,
      paneMessages: [],
      services: {},
      t: (key: string) => key,
    } as unknown as Parameters<typeof useDesktopPanePanelActions>[0])
    return actionsRef.panelActionDialogs
  }
  render(<Harness />)

  await act(async () => {
    await actionsRef.closeBrowserTabsToRight('browser:1')
  })
  expect(state.getSnapshot().rightPanelTabs).toEqual(['browser:1'])
  expect(state.getSnapshot().closedBrowserTabs.map(entry => [entry.url, entry.index])).toEqual([
    ['https://two.example/', 1],
    ['https://three.example/', 1],
    ['https://four.example/', 1],
  ])

  act(() => {
    actionsRef.reopenClosedBrowserTab()
    actionsRef.reopenClosedBrowserTab()
    actionsRef.reopenClosedBrowserTab()
  })
  expect(
    state
      .getSnapshot()
      .rightPanelTabs.map(tab => state.getSnapshot().browserStates[tab as `browser:${string}`]?.url)
  ).toEqual([
    'https://one.example/',
    'https://two.example/',
    'https://three.example/',
    'https://four.example/',
  ])
})
