import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createElement } from 'react'
import { act, render, renderHook } from '@testing-library/react'
import { RoutingHarness } from './workspaceTabsTestHarness'
import { fixedWorkspaceTabPreference } from './fixedWorkspaceTabs'
import type { WorkspaceTabsContextValue } from './workspaceTabsContextValue'
import { persistWorkspaceTabs, workspaceTabRoute, createWorkspaceRouteTab } from './workspaceTabs'
import { namedWorkspaceTab, useNamedWorkspaceTab } from './workspaceTabTitles'
import { createWorkspaceTabsSession } from './workspaceTabsSession'
import { labels } from './workspaceTabsTestLabels'
import { SmartAppWindows } from '../../../electron/src/host/smart-app-windows'
import { WorkspaceTabsProvider } from './WorkspaceTabsContext'
import { useWorkspaceTabs, useWorkspaceTabsSession } from './workspaceTabsContextValue'
import { useHarnessAppTabState } from '../harness-apps/harnessAppLaunchState'
import { createHarnessAppLaunchActor } from '../harness-apps/harnessAppLaunchActor'
import { harnessAppsApi } from '@/api/local/harnessApps'
import { openWorkspaceTabWindow, WORKSPACE_TAB_RETURN_PREFIX } from './workspaceWindow'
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

  test('protects an acknowledged return from a queued close but stops before a normal reopen', async () => {
    const main = 1
    const windows = new SmartAppWindows()
    windows.setMainReady(true)
    const stopped: boolean[] = []
    const stop = vi.spyOn(harnessAppsApi, 'stop').mockImplementation(async (id, mode) => {
      stopped.push(mode === 'unused' && windows.cleaningUnused(id))
    })
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async (apps: [string, string[]][], active: string | null) =>
        windows.restore(main, apps, active),
      smartAppWindow: async (action: string, id: string, tabId?: string) => {
        if (action === 'retain') return windows.retainForLaunch(main, id, tabId)
        if (action === 'release') return windows.release(main, id) && windows.claimCleanup(id)
        if (action === 'cleaned') return windows.cleaned(id)
        throw new Error('Unexpected window operation: ' + action)
      },
    })
    const original = window.location.href
    const contentRoute = '/app/harness-canvas'
    const drain = () => runHarnessAppRuntimeOperation('canvas', async () => {})
    let workspace!: WorkspaceTabsContextValue
    const view = render(
      createElement(RoutingHarness, {
        restoreSessionTabs: false,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    )
    const open = () =>
      act(() => {
        workspace.openTab('auxiliary', { contentRoute })
      })
    const closeWhileBusy = async (reopen: () => void) => {
      const gate = Promise.withResolvers<void>()
      const busy = runHarnessAppRuntimeOperation('canvas', () => gate.promise)
      try {
        act(() => workspace.closeTab(workspace.activeTabId))
        reopen()
      } finally {
        gate.resolve()
        await busy
        await drain()
      }
    }
    try {
      open()
      await drain()
      for (const source of [2, 3]) {
        const previous = stopped.length
        windows.retainForLaunch(source, 'canvas')
        const incoming = createWorkspaceRouteTab('auxiliary', contentRoute, 'Returned')
        const key = WORKSPACE_TAB_RETURN_PREFIX + incoming.id
        const newValue = JSON.stringify(incoming)
        await closeWhileBusy(() => {
          localStorage.setItem(key, newValue)
          act(() => {
            window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
          })
          expect(workspace.activeTabId).toBe(incoming.id)
          expect(localStorage.getItem(key)).toBeNull()
          expect(windows.close(source)).toEqual([])
        })
        expect(stopped).toHaveLength(previous)
        expect(windows.owners('canvas')).toEqual(new Set([main]))
        await closeWhileBusy(open)
        expect(stopped.slice(previous)).toEqual([true])
      }
    } finally {
      view.unmount()
      await Promise.resolve()
      await drain()
      stop.mockRestore()
      vi.unstubAllGlobals()
      window.history.replaceState(null, '', original)
    }
  })

  test('reserves a returned pin only on an explicit transfer, even when preferences arrive first', async () => {
    const windows = new SmartAppWindows()
    const main = 1
    windows.retainPreview(4, 'canvas', 'preview')
    const exclusive = () => windows.exclusivePreview(4, 'canvas', 'preview')
    const drain = () =>
      Promise.all(['canvas', 'other'].map(id => runHarnessAppRuntimeOperation(id, async () => {})))
    const released: [string, string[]][][] = []
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async (apps: [string, string[]][], active: string | null) => {
        windows.setMainReady(true)
        windows.restore(main, apps, active)
      },
      forgetSmartAppTabs: async (tabs: [string, string[]][]) => {
        windows.forgetTabs(main, tabs)
        released.push(tabs)
      },
      smartAppWindow: async (action: string, id: string, detail?: string) => {
        if (action === 'retain' && typeof detail === 'string')
          return windows.retainForLaunch(main, id, detail)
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
        const second = createWorkspaceRouteTab('auxiliary', other.contentRoute, 'Second')
        const previous = released.length
        session.dispatch({ type: 'receive', tab: temporary })
        session.dispatch({ type: 'open', tab: sibling })
        session.dispatch({ type: 'select', tabId: task.id })
        session.dispatch({ type: 'close', tabId: temporary.id, fallback: task })
        await drain()
        expect(released.slice(previous)).toEqual([[['canvas', [temporary.id]]]])
        expect(exclusive()).toBe(false)
        session.dispatch({
          type: 'restoreClosed',
          restored: temporary,
          originalTabId: temporary.id,
        })
        session.dispatch({ type: 'open', tab: other })
        session.dispatch({ type: 'open', tab: second })
        session.dispatch({ type: 'select', tabId: task.id })
        await drain()
        session.dispatch({
          type: 'closeTabs',
          activeTab: task,
          closingIds: new Set([temporary.id, other.id]),
        })
        await drain()
        expect(released).toHaveLength(previous + 2)
        expect(new Map(released.at(-1))).toEqual(
          new Map([
            ['canvas', [temporary.id]],
            ['other', [other.id]],
          ])
        )
        expect(windows.owners('other')).toEqual(new Set([main]))
        expect(exclusive()).toBe(false)
        session.dispatch({
          type: 'closeTabs',
          activeTab: task,
          closingIds: new Set([sibling.id, second.id]),
        })
        await drain()
        expect(windows.owners('other')).toBeUndefined()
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
    const url = 'https://example.test/'
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof globalThis.fetch>(async (_, init) => {
        const { capability, params } = JSON.parse(String(init?.body))
        if (capability !== 'smartApps.list' || params.installationId !== 'canvas')
          throw new Error('Unexpected launch operation')
        return Response.json({
          ok: true,
          result: [{ id: 'canvas', state: 'running', webUrl: url }],
        })
      })
    )
    const activate = async () => {
      const actor = createHarnessAppLaunchActor('canvas')
      try {
        await act(async () => {
          actor.observe({
            services: { localHarnessModelApi: {} },
            modelOptions: [],
            projectChat: { isModelCatalogReady: true },
            t: (key: string) => key,
          } as Parameters<typeof actor.observe>[0])
          await drain()
        })
      } finally {
        actor.dispose()
      }
    }
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', {
      desktopHost: 'electron',
      desktopWindowLabel: 'workspace-example',
    })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async (apps: [string, string[]][], active: string | null) =>
        windows.restore(2, apps, active),
      onSmartAppStopped: (listener: typeof notify) => {
        notify = listener
        return () => {}
      },
      smartAppWindow: async (action: string, id: string, tabId?: string) => {
        if (action === 'confirm-stop') return windows.confirmStop(2, id) ? 'stopped' : null
        if (action === 'release') {
          windows.release(2, id)
          return false
        }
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
        expect(visits).toHaveLength(2 * cycle - 1)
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
        await activate()
        expect(result.current.state.installation?.webUrl).toBe(url)
        await drain()
        expect(visits.at(-1)).toBe(canvas.id)
        expect(windows.owners('canvas')).toEqual(new Set([2]))
        act(() => {
          result.current.tabs.selectTab(task.id)
          result.current.tabs.closeTab(canvas.id)
        })
      }
      act(() => result.current.tabs.selectTab(pin.id))
      await drain()
      for (const resume of ['button', 'select']) {
        const previous = visits.length
        await act(async () => {
          windows.stopOwners('canvas')
          await drain()
        })
        expect(result.current.state.launch?.status).toBe('stopped')
        windows.retainPreview(1, 'canvas', 'preview')
        act(() => {
          if (resume === 'button') result.current.state.launch?.retry()
          else {
            result.current.tabs.selectTab(task.id)
            result.current.tabs.selectTab(pin.id)
          }
        })
        await drain()
        // A missing catalog must not reclaim a stopped pin before it can launch.
        expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(true)
        await activate()
        expect(windows.exclusivePreview(1, 'canvas', 'preview')).toBe(false)
        expect(result.current.state.installation?.webUrl).toBe(url)
        expect(visits.slice(previous)).toEqual([pin.id])
        expect(result.current.state.launch).toBeNull()
        expect(windows.owners('canvas')).toEqual(new Set([2]))
      }
    } finally {
      unmount()
      await Promise.resolve()
      await drain()
      vi.unstubAllGlobals()
      window.history.replaceState({}, '', original)
    }
  })

  test('keeps the live title when pin settings arrive late, but not after a cold restore', async () => {
    const pinned = createWorkspaceRouteTab('auxiliary', '/app/harness-example', 'Pinned', {
      id: 'canvas',
      fixed: true,
    })
    const pin = fixedWorkspaceTabPreference(pinned)
    const original = window.location.href
    let workspace!: WorkspaceTabsContextValue
    const windowWith = (fixedTabs: (typeof pinned)[], restoreSessionTabs = true) =>
      createElement(RoutingHarness, {
        fixedTabs,
        restoreSessionTabs,
        onContextValue: (value: WorkspaceTabsContextValue) => {
          workspace = value
        },
      })
    const request = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }))
    vi.stubGlobal('fetch', request)
    vi.stubGlobal('__WEWORK_RUNTIME_CONFIG__', { desktopHost: 'electron' })
    vi.stubGlobal('weworkElectronLifecycle', {
      restoreSmartAppWindows: async () => {},
      smartAppWindow: async () => false,
    })
    window.history.replaceState(null, '', workspaceTabRoute(pinned))
    try {
      for (const { title, late } of [
        { title: 'Sketch', late: true },
        { title: 'Final', late: false },
      ]) {
        const main = render(windowWith([pinned], false))
        expect(workspace.activeTab).toEqual(pinned)
        act(() => workspace.updateTab(pinned.id, { title }))
        const incoming = namedWorkspaceTab(workspace.activeTab)
        expect(incoming.title).toBe(title)
        expect(window.location.search).toContain('workspaceTabTitle=' + title)
        const moved = {
          ...fixedWorkspaceTabPreference(incoming, pin),
          windowLabel: 'context-test',
        }
        expect(moved.title).toBe('Pinned')
        await openWorkspaceTabWindow(incoming, { label: moved.windowLabel })
        const { capability, params } = JSON.parse(String(request.mock.lastCall?.[1]?.body))
        expect(capability).toBe('window.openWorkspace')
        main.unmount()
        const reloaded = render(windowWith([pinned], false))
        expect(workspace.activeTab).toEqual(pinned)
        reloaded.unmount()

        window.history.replaceState(null, '', params.route)
        const detached = render(windowWith(late ? [] : [pinned]))
        if (late) detached.rerender(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(incoming)
        expect(fixedWorkspaceTabPreference(workspace.activeTab, moved)).toEqual(pin)
        if (!late) {
          act(() => workspace.updateTab(pinned.id, { title: 'Edited' }))
          expect(window.location.search).toContain('workspaceTabTitle=Edited')
        }
        const returning = namedWorkspaceTab(workspace.activeTab)
        detached.unmount()

        // Reload the exact same entry after a move or a subsequent local rename.
        const restored = render(windowWith([]))
        restored.rerender(windowWith([pinned]))
        expect(workspace.activeTab).toEqual(pinned)
        restored.unmount()

        const returned = render(windowWith(late ? [] : [pinned], false))
        const key = WORKSPACE_TAB_RETURN_PREFIX + returning.id
        const newValue = JSON.stringify(returning)
        request.mockResolvedValueOnce(
          Response.json({ ok: true, result: { fixedWorkspaceTabs: [moved] } })
        )
        localStorage.setItem(key, newValue)
        await act(async () => {
          window.dispatchEvent(new StorageEvent('storage', { key, newValue }))
        })
        expect(localStorage.getItem(key)).toBeNull()
        returned.rerender(windowWith([pinned], false))
        expect(workspace.activeTab).toEqual(returning)
        returned.unmount()
      }
    } finally {
      await Promise.resolve()
      await runHarnessAppRuntimeOperation('example', async () => {})
      vi.unstubAllGlobals()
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
