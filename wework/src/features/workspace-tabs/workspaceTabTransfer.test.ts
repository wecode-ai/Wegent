import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createElement } from 'react'
import { act, render, renderHook } from '@testing-library/react'
import { RoutingHarness } from './workspaceTabsTestHarness'
import { fixedWorkspaceTabPreference } from './fixedWorkspaceTabs'
import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'
import { persistWorkspaceTabs, workspaceTabRoute, createWorkspaceRouteTab } from './workspaceTabs'
import { useNamedWorkspaceTab } from './workspaceTabTitles'
import { createWorkspaceTabsSession } from './workspaceTabsSession'
import { labels } from './workspaceTabsTestLabels'
import { SmartAppWindows } from '../../../electron/src/host/smart-app-windows'
import { WorkspaceTabsProvider } from './WorkspaceTabsContext'
import { useWorkspaceTabs, useWorkspaceTabsSession } from './workspaceTabsContextValue'
import { useHarnessAppTabState } from '../harness-apps/harnessAppLaunchState'
import {
  releaseUnusedRuntimes,
  runHarnessAppRuntimeOperation,
} from '../harness-apps/harnessAppRuntimeOperations'
import {
  clearStagedWorkspaceTabTransfer,
  consumeWorkspaceTabTransfer,
  publishWorkspaceTabTransferState,
  stageWorkspaceTabTransfer,
} from './workspaceTabTransfer'

describe('workspace tab transfer state', () => {
  test('holds a native window cleanup batch through the close and a queued reopen', async () => {
    const ids = Array.from({ length: 64 }, (_, i) => 'view-' + i)
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const order: string[] = []
    const close = releaseUnusedRuntimes(ids, async batch => {
      entered.resolve()
      expect(new Set(batch)).toEqual(new Set(ids))
      await resume.promise
      order.push('closed')
    })
    try {
      await entered.promise
      const reopen = runHarnessAppRuntimeOperation(ids[1], async () => {
        order.push('reopened')
      })
      await runHarnessAppRuntimeOperation('sibling', async () => {
        order.push('unrelated')
      })
      expect(order).toEqual(['unrelated'])
      resume.resolve()
      await Promise.all([close, reopen])
      expect(order).toEqual(['unrelated', 'closed', 'reopened'])
    } finally {
      resume.resolve()
      await close
    }
  })

  test('batches busy locks and reopens finished apps while one close is still pending', async () => {
    const ids = Array.from({ length: 64 }, (_, i) => 'canvas-' + i)
    const launched = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const opening = ids.map(id => runHarnessAppRuntimeOperation(id, () => launched.promise))
    const batches: string[][] = []
    const close = releaseUnusedRuntimes(ids, async (batch, finish) => {
      batches.push(batch)
      finish(batch.filter(id => id !== ids[0]))
      if (batch.includes(ids[0])) await resume.promise
    })
    const reopened = new Set<string>()
    const reopen = ids.map(id => runHarnessAppRuntimeOperation(id, async () => reopened.add(id)))
    try {
      launched.resolve()
      await Promise.all(reopen.slice(1))
      expect(batches).toHaveLength(1)
      expect(new Set(batches[0])).toEqual(new Set(ids))
      expect(reopened).toEqual(new Set(ids.slice(1)))
    } finally {
      resume.resolve()
      await Promise.all([...opening, close, ...reopen])
    }
    expect(reopened).toEqual(new Set(ids))
  })

  beforeEach(() => {
    localStorage.clear()
    sessionStorage.clear()
  })

  test('reserves a returned pin only on an explicit transfer, even when preferences arrive first', async () => {
    const windows = new SmartAppWindows()
    const main = 1
    windows.retainPreview(4, 'canvas', 'preview')
    const exclusive = () => windows.exclusivePreview(4, 'canvas', 'preview')
    const drain = () => runHarnessAppRuntimeOperation('canvas', async () => {})
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async (ids: string[], active: string | null) => {
        windows.setMainReady(true)
        windows.restore(main, new Set(ids), active)
      },
      smartAppWindow: async (action: string, id: string) => {
        if (action === 'retain') return windows.retainForLaunch(main, id)
        if (action === 'release') return windows.release(main, id)
        throw new Error('Unexpected window operation: ' + action)
      },
      stopUnusedSmartApps: async (ids: string[], release: boolean) =>
        windows.stopUnused(ids, async () => {}, undefined, release ? main : undefined),
    })
    const task = createWorkspaceRouteTab('task', '/', 'Task', { fixed: true })
    const pin = createWorkspaceRouteTab('auxiliary', '/app/harness-canvas', 'Pinned', {
      fixed: true,
    })
    const options = {
      pathname: '/',
      search: '',
      labels,
      storageScope: 'transfer',
      restoreSessionTabs: false,
      fixedTabs: [task],
    }
    const session = createWorkspaceTabsSession(options)
    const observe = (fixedTabs: typeof options.fixedTabs) =>
      session.observe({ ...options, fixedTabs }).subscribe(() => {})
    let unsubscribe = observe([task])
    try {
      for (const source of [2, 3]) {
        const temporary = createWorkspaceRouteTab('auxiliary', pin.contentRoute, 'Temporary')
        const other = createWorkspaceRouteTab('auxiliary', '/app/harness-other', 'Other')
        session.dispatch({ type: 'open', tab: temporary })
        session.dispatch({ type: 'open', tab: other })
        await drain()
        expect(exclusive()).toBe(false)
        session.dispatch({
          type: 'closeTabs',
          activeTab: task,
          closingIds: new Set([temporary.id, other.id]),
        })
        unsubscribe()
        unsubscribe = observe([task, pin])
        await drain()
        expect(session.getSnapshot().activeTabId).toBe(task.id)
        expect(session.getSnapshot().tabs).toContainEqual(pin)
        expect(exclusive()).toBe(true)

        // A live transfer and a second canvas share a runtime. The passive
        // pin must not hold it after the last visited canvas goes away.
        const sibling = createWorkspaceRouteTab('auxiliary', pin.contentRoute, 'Sibling')
        session.dispatch({ type: 'receive', tab: temporary })
        session.dispatch({ type: 'open', tab: sibling })
        session.dispatch({ type: 'select', tabId: task.id })
        session.dispatch({ type: 'close', tabId: temporary.id, fallback: task })
        await drain()
        expect(exclusive()).toBe(false)
        session.dispatch({ type: 'close', tabId: sibling.id, fallback: task })
        await drain()
        expect(exclusive()).toBe(true)

        windows.retainForLaunch(source, 'canvas')
        session.dispatch({ type: 'receive', tab: pin })
        await drain()
        expect(windows.close(source)).toEqual([])
        expect(exclusive()).toBe(false)
        session.dispatch({ type: 'detach', tabId: pin.id, fallback: task })
        await drain()
        expect(exclusive()).toBe(true)
      }
    } finally {
      unsubscribe()
      await Promise.resolve()
      await drain()
      vi.unstubAllGlobals()
    }
  })

  test('restarts only the selected canvas after stopping fixed tabs in a separate window', async () => {
    const route = '/app/harness-canvas'
    const task = createWorkspaceRouteTab('task', '/', 'Task', { fixed: true })
    const pin = createWorkspaceRouteTab('auxiliary', route, 'Pinned', { fixed: true })
    const fixedTabs = [task, pin]
    const drain = () => runHarnessAppRuntimeOperation('canvas', async () => {})
    let notify!: (id: string, previews: string[]) => void
    const windows = new SmartAppWindows((_, id, previews) => notify(id, previews))
    const visits: string[] = []
    const original = window.location.href
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', {
      desktopHost: 'electron',
      desktopWindowLabel: 'workspace-example',
    })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async (ids: string[], active: string | null) =>
        windows.restore(2, new Set(ids), active),
      onSmartAppStopped: (listener: typeof notify) => {
        notify = listener
        return () => {}
      },
      smartAppWindow: async (action: string, id: string, tabId?: string) => {
        if (action === 'confirm-stop') return windows.confirmStop(2, id) ? 'stopped' : null
        if (action === 'release') return windows.release(2, id)
        if (action !== 'retain') throw new Error('Unexpected window operation: ' + action)
        if (tabId) visits.push(tabId)
        return windows.retainForLaunch(2, id, tabId)
      },
    })
    const { result, unmount } = renderHook(
      () => ({
        tabs: useWorkspaceTabs(),
        session: useWorkspaceTabsSession(),
        state: useHarnessAppTabState('canvas'),
      }),
      {
        wrapper: ({ children }) =>
          createElement(WorkspaceTabsProvider, {
            fixedTabs,
            labels,
            pathname: '/',
            search: '',
            storageScope: 'restart',
            restoreSessionTabs: false,
            children,
          }),
      }
    )
    try {
      for (const cycle of [1, 2]) {
        act(() => {
          result.current.tabs.selectTab(pin.id)
          result.current.tabs.selectTab(task.id)
          result.current.tabs.selectTab(pin.id)
          result.current.tabs.selectTab(task.id)
        })
        await drain()
        expect(visits).toHaveLength(cycle)
        expect(visits.at(-1)).toBe(pin.id)
        await act(async () => {
          windows.stopOwners('canvas')
          await drain()
        })
        expect(result.current.state.launch?.status).toBe('stopped')
        expect(result.current.session.getMountedTabs().ids.has(pin.id)).toBe(true)
        act(() => {
          if (cycle === 1) result.current.tabs.openTab('auxiliary', { contentRoute: route })
          else result.current.tabs.restoreClosedTab()
        })
        const canvas = result.current.tabs.activeTab
        expect(canvas.contentRoute).toBe(route)
        expect(result.current.state.launch).toBeNull()
        expect(result.current.session.getMountedTabs().ids).toEqual(new Set([task.id, canvas.id]))
        act(() => {
          result.current.tabs.selectTab(task.id)
          result.current.tabs.closeTab(canvas.id)
        })
      }
    } finally {
      unmount()
      await Promise.resolve()
      await drain()
      vi.unstubAllGlobals()
      window.history.replaceState({}, '', original)
    }
  })

  test('keeps the live title when pin settings arrive late, but not after a cold restore', () => {
    const pinned = createWorkspaceRouteTab('auxiliary', '/app/harness-example', 'Pinned', {
      id: 'canvas',
      fixed: true,
    })
    const pin = fixedWorkspaceTabPreference(pinned)
    const original = window.location.href
    let workspace!: WorkspaceTabsContextValue
    const windowWith = (fixedTabs: (typeof pinned)[]) =>
      createElement(RoutingHarness, {
        fixedTabs,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    try {
      for (const title of ['Sketch', 'Final']) {
        const incoming = { ...pinned, title }
        const moved = {
          ...fixedWorkspaceTabPreference(incoming, pin),
          windowLabel: 'workspace-canvas',
        }
        expect(moved.title).toBe('Pinned')
        persistWorkspaceTabs('context-test', [incoming], pinned.id)
        window.history.replaceState(null, '', workspaceTabRoute(incoming))
        const detached = render(windowWith([]))
        detached.rerender(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(incoming)
        expect(fixedWorkspaceTabPreference(workspace.activeTab, moved)).toEqual(pin)
        detached.unmount()

        // On restart the host opens the configured route over the last window snapshot.
        window.history.replaceState(null, '', workspaceTabRoute(pinned))
        const restored = render(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(pinned)
        restored.unmount()
      }
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  test('keeps an active canvas when a pinned sibling returns at the same URL', () => {
    const route = '/app/harness-example'
    const current = createWorkspaceRouteTab('auxiliary', route, 'Current', { id: 'current' })
    const pinned = createWorkspaceRouteTab('auxiliary', route, 'Pinned', {
      id: 'pinned',
      fixed: true,
    })
    let workspace!: WorkspaceTabsContextValue
    const windowWith = (fixedTabs: (typeof pinned)[]) =>
      createElement(RoutingHarness, {
        restoreSessionTabs: false,
        fixedTabs,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    const original = window.location.href
    window.history.replaceState(null, '', workspaceTabRoute(current))
    const view = render(windowWith([pinned]))
    try {
      for (const title of ['Sketch', 'Final']) {
        expect(workspace.tabs).toContainEqual(pinned)
        view.rerender(windowWith([]))
        act(() => workspace.detachTab!(pinned.id))
        act(() => workspace.updateTab(current.id, { title }))
        view.rerender(windowWith([pinned]))
        expect(workspace.activeTabId).toBe(current.id)
        expect(workspace.tabs.map(workspaceTabRoute)).toEqual([
          workspaceTabRoute(pinned),
          workspaceTabRoute({ ...current, title }),
        ])
      }
    } finally {
      view.unmount()
      window.history.replaceState(null, '', original)
    }
  })

  test('renames only one canvas without republishing a large window and restores it on reload', () => {
    const tabs = Array.from({ length: 1024 }, (_, index) =>
      createWorkspaceRouteTab('auxiliary', '/app/harness-example', 'Canvas', { id: `tab-${index}` })
    )
    const last = tabs.at(-1)!
    persistWorkspaceTabs('context-test', tabs, tabs[0].id)
    const original = window.location.href
    window.history.replaceState(null, '', workspaceTabRoute(tabs[0]))
    let workspace!: WorkspaceTabsContextValue
    const mount = () =>
      render(
        createElement(RoutingHarness, {
          onContextValue: (value: WorkspaceTabsContextValue) => {
            workspace = value
          },
        })
      )
    const view = mount()
    try {
      const before = workspace
      const active = renderHook(() => useNamedWorkspaceTab(before.activeTab))
      const background = renderHook(() => useNamedWorkspaceTab(before.tabs.at(-1)!))
      for (const title of ['Draft', 'Canvas', 'Draft', 'Canvas', 'Final', 'Final']) {
        act(() => workspace.updateTab(last.id, { title }))
        expect(background.result.current.title).toBe(title)
        expect(active.result.current.title).toBe('Canvas')
        expect(workspace).toBe(before)
      }
      act(() => workspace.updateTab(tabs[0].id, { title: 'Selected' }))
      expect(active.result.current.title).toBe('Selected')
      expect(window.location.search).toContain('workspaceTabTitle=Selected')
      expect(workspace).toBe(before)
      active.unmount()
      background.unmount()
      view.unmount()
      const restored = mount()
      expect(workspace.activeTab.title).toBe('Selected')
      expect(workspace.tabs.at(-1)?.title).toBe('Final')
      act(() => workspace.selectTab(last.id))
      expect(workspace.activeTab.title).toBe('Final')
      expect(window.location.search).toContain('workspaceTabTitle=Final')
      restored.unmount()
    } finally {
      window.history.replaceState(null, '', original)
    }
  })

  test('stages the live tab draft and consumes it exactly once', () => {
    publishWorkspaceTabTransferState('task-1', {
      draftInputByScope: {
        'blank:0': '保留到新窗口的草稿',
      },
    })

    stageWorkspaceTabTransfer('task-1')

    expect(consumeWorkspaceTabTransfer('task-1')).toEqual({
      draftInputByScope: {
        'blank:0': '保留到新窗口的草稿',
      },
    })
    expect(consumeWorkspaceTabTransfer('task-1')).toBeNull()
  })

  test('clears a staged transfer when window creation fails', () => {
    publishWorkspaceTabTransferState('task-2', {
      draftInputByScope: { 'blank:0': 'temporary' },
    })
    stageWorkspaceTabTransfer('task-2')

    clearStagedWorkspaceTabTransfer('task-2')

    expect(consumeWorkspaceTabTransfer('task-2')).toBeNull()
  })

  test.each([null, [], { 'blank:0': null }, { 'blank:0': 1 }])(
    'rejects invalid draft records without applying them',
    draftInputByScope => {
      localStorage.setItem(
        'wework.workspaceTabTransfer.v1:invalid',
        JSON.stringify({ draftInputByScope })
      )
      expect(consumeWorkspaceTabTransfer('invalid')).toBeNull()
    }
  )

  test.each([null, [], { task: 'true' }, { task: 1 }])(
    'rejects invalid goal mode records without applying them',
    goalDraftActiveByScope => {
      localStorage.setItem(
        'wework.workspaceTabTransfer.v1:invalid-goal',
        JSON.stringify({ draftInputByScope: {}, goalDraftActiveByScope })
      )
      expect(consumeWorkspaceTabTransfer('invalid-goal')).toBeNull()
    }
  )
})
