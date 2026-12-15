import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  DEFAULT_EMBEDDED_BROWSER_LABEL,
  type EmbeddedBrowserOpenRequest,
} from '@/lib/embedded-browser'

const listenMock = vi.hoisted(() => {
  let handler: ((request: EmbeddedBrowserOpenRequest) => void) | null = null
  const unlisten = vi.fn()
  return {
    listen: vi.fn((callback: (request: EmbeddedBrowserOpenRequest) => void) => {
      handler = callback
      return Promise.resolve(unlisten)
    }),
    emit: (request: EmbeddedBrowserOpenRequest) => handler?.(request),
    reset: () => {
      handler = null
      unlisten.mockReset()
    },
    unlisten,
  }
})

vi.mock('@/lib/embedded-browser', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/embedded-browser')>()
  return {
    ...actual,
    listenEmbeddedBrowserOpenRequests: listenMock.listen,
  }
})

import { createDesktopWorkbenchWorkspaceSource } from './desktopWorkbenchWorkspaceSource'

describe('desktopWorkbenchWorkspaceSource deferred browser open routing', () => {
  afterEach(() => {
    vi.useRealTimers()
    listenMock.reset()
    listenMock.listen.mockClear()
  })

  test('refreshes runtime work and delivers a task-scoped open request once the task appears', async () => {
    const source = createDesktopWorkbenchWorkspaceSource()
    const knownPaneKeys = new Set<string>(['runtime:mac:existing-task'])
    const targetPaneKey = 'runtime:mac:stand-in-role-task-new'
    const targetLabel = 'workspace-browser-stand-in-role-task-new'
    const resolvePaneKey = (request: EmbeddedBrowserOpenRequest) =>
      request.baseLabel === targetLabel && knownPaneKeys.has(targetPaneKey) ? targetPaneKey : null

    const listener = vi.fn()
    let unsubscribe = () => {}
    const refreshRuntimeWork = vi.fn(async () => {
      knownPaneKeys.add(targetPaneKey)
      unsubscribe()
      unsubscribe = source
        .observe({
          activePaneKey: 'runtime:mac:existing-task',
          runtimePaneKeysKey: JSON.stringify([...knownPaneKeys]),
          resolveBrowserOpenRequestPaneKey: resolvePaneKey,
          refreshRuntimeWork,
        })
        .subscribe(listener)
    })

    unsubscribe = source
      .observe({
        activePaneKey: 'runtime:mac:existing-task',
        runtimePaneKeysKey: JSON.stringify([...knownPaneKeys]),
        resolveBrowserOpenRequestPaneKey: resolvePaneKey,
        refreshRuntimeWork,
      })
      .subscribe(listener)

    const request: EmbeddedBrowserOpenRequest = {
      id: 'agent-open-1',
      url: 'https://example.test',
      baseLabel: targetLabel,
      targetLabel,
      source: 'agent',
      disposition: 'current-tab',
    }
    listenMock.emit(request)

    await Promise.resolve()
    await Promise.resolve()

    expect(refreshRuntimeWork).toHaveBeenCalledOnce()
    expect(source.getSnapshot().pendingBrowserOpenRequests[targetPaneKey]).toEqual(request)
    unsubscribe()
  })

  test('a deferred flush cannot overwrite a newer request for the same pane', async () => {
    const source = createDesktopWorkbenchWorkspaceSource()
    const pane = 'runtime:mac:new-task'
    const label = 'workspace-browser-new-task'
    const request: EmbeddedBrowserOpenRequest = {
      id: 'deferred',
      url: 'https://example.test/older',
      baseLabel: label,
      source: 'agent',
      disposition: 'current-tab',
    }
    const listener = vi.fn()
    const first = source
      .observe({
        activePaneKey: 'runtime:mac:existing-task',
        runtimePaneKeysKey: '[]',
        resolveBrowserOpenRequestPaneKey: () => null,
      })
      .subscribe(listener)
    listenMock.emit(request)
    const next = source
      .observe({
        activePaneKey: pane,
        runtimePaneKeysKey: JSON.stringify([pane]),
        resolveBrowserOpenRequestPaneKey: () => pane,
      })
      .subscribe(listener)
    const newer = {
      ...request,
      id: 'newer',
      url: 'https://example.test/newer',
      baseLabel: DEFAULT_EMBEDDED_BROWSER_LABEL,
    }
    listenMock.emit(newer)
    expect(source.getSnapshot().pendingBrowserOpenRequests[pane]).toEqual(newer)
    source.markBrowserOpenRequestHandled(pane, newer.id)
    await Promise.resolve()
    expect(source.getSnapshot().pendingBrowserOpenRequests[pane]).toBeUndefined()
    first()
    next()
  })

  test('delivers simultaneous new tabs in order without a stale acknowledgement skipping a tab', () => {
    const source = createDesktopWorkbenchWorkspaceSource()
    const pane = 'blank:1'
    const release = source
      .observe({
        activePaneKey: pane,
        runtimePaneKeysKey: '[]',
        resolveBrowserOpenRequestPaneKey: () => pane,
      })
      .subscribe(vi.fn())
    const open = (id: string) =>
      listenMock.emit({
        id,
        url: 'https://example.test/' + id,
        baseLabel: DEFAULT_EMBEDDED_BROWSER_LABEL,
        targetLabel: id,
        source: 'agent',
        disposition: 'new-tab',
        background: true,
      })
    const pending = () => source.getSnapshot().pendingBrowserOpenRequests[pane]?.id
    open('a')
    open('b')
    open('c')
    expect(pending()).toBe('a')
    source.markBrowserOpenRequestHandled(pane, 'a')
    source.markBrowserOpenRequestHandled(pane, 'a')
    expect(pending()).toBe('b')
    source.markBrowserOpenRequestHandled(pane, 'b')
    expect(pending()).toBe('c')
    source.markBrowserOpenRequestHandled(pane, 'c')
    expect(pending()).toBeUndefined()
    release()
  })

  test('retains separate background tabs until their task becomes available', async () => {
    const source = createDesktopWorkbenchWorkspaceSource()
    const pane = 'runtime:mac:new-task'
    const routing = {
      activePaneKey: pane,
      runtimePaneKeysKey: '[]',
      resolveBrowserOpenRequestPaneKey: () => null,
    }
    const first = source.observe(routing).subscribe(vi.fn())
    for (const id of ['a', 'b'])
      listenMock.emit({
        id,
        url: 'https://example.test/' + id,
        baseLabel: 'workspace-browser-new-task',
        targetLabel: id,
        source: 'agent',
        disposition: 'new-tab',
        background: true,
      })
    const next = source
      .observe({
        ...routing,
        runtimePaneKeysKey: JSON.stringify([pane]),
        resolveBrowserOpenRequestPaneKey: () => pane,
      })
      .subscribe(vi.fn())
    await Promise.resolve()
    expect(source.getSnapshot().pendingBrowserOpenRequests[pane]?.id).toBe('a')
    source.markBrowserOpenRequestHandled(pane, 'a')
    expect(source.getSnapshot().pendingBrowserOpenRequests[pane]?.id).toBe('b')
    first()
    next()
  })

  test('does not defer default-label requests when hidden and prunes expired task requests', async () => {
    vi.useFakeTimers()
    const source = createDesktopWorkbenchWorkspaceSource()
    const refreshRuntimeWork = vi.fn(async () => {})
    const knownPaneKeys = new Set<string>(['runtime:mac:existing-task'])
    const targetPaneKey = 'runtime:mac:stand-in-role-task-expired'
    const targetLabel = 'workspace-browser-stand-in-role-task-expired'
    const resolvePaneKey = (request: EmbeddedBrowserOpenRequest) =>
      request.baseLabel === targetLabel && knownPaneKeys.has(targetPaneKey) ? targetPaneKey : null

    const listener = vi.fn()
    let unsubscribe = source
      .observe({
        activePaneKey: 'runtime:mac:existing-task',
        runtimePaneKeysKey: JSON.stringify([...knownPaneKeys]),
        resolveBrowserOpenRequestPaneKey: resolvePaneKey,
        refreshRuntimeWork,
      })
      .subscribe(listener)

    listenMock.emit({
      id: 'default-open',
      url: 'https://example.test',
      baseLabel: DEFAULT_EMBEDDED_BROWSER_LABEL,
      source: 'agent',
      disposition: 'current-tab',
    })
    expect(refreshRuntimeWork).not.toHaveBeenCalled()

    listenMock.emit({
      id: 'expired-open',
      url: 'https://example.test',
      baseLabel: targetLabel,
      targetLabel,
      source: 'agent',
      disposition: 'current-tab',
    })
    expect(refreshRuntimeWork).toHaveBeenCalledOnce()

    vi.advanceTimersByTime(25_000)
    knownPaneKeys.add(targetPaneKey)
    unsubscribe()
    unsubscribe = source
      .observe({
        activePaneKey: 'runtime:mac:existing-task',
        runtimePaneKeysKey: JSON.stringify([...knownPaneKeys]),
        resolveBrowserOpenRequestPaneKey: resolvePaneKey,
        refreshRuntimeWork,
      })
      .subscribe(listener)

    await Promise.resolve()
    expect(source.getSnapshot().pendingBrowserOpenRequests[targetPaneKey]).toBeUndefined()
    unsubscribe()
  })
})
