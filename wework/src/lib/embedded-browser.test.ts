import { expect, test, vi } from 'vitest'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { createBrowserAgentApprovalSource } from '@/features/notifications/browserAgentApprovalSource'
import { createWorkspaceBrowserSession } from '@/components/layout/workspace-panels/workspaceBrowserSession'
import { createDesktopWorkbenchWorkspaceSource } from '@/components/layout/desktopWorkbenchWorkspaceSource'
import { BrowserOpenTargets } from '../../electron/src/host/browser-open-targets'
import {
  hasPopulatedPassword,
  passwordGuardFor,
  trackFramePasswords,
} from '../../electron/src/browser-password-fields'
import type { BrowserSessionOptions } from '@/components/layout/workspace-panels/workspaceBrowserSessionTypes'

type HostEvent = { type: string; sequence: number; payload: Record<string, unknown> }
const host = vi.hoisted(() => {
  const listeners = new Set<(event: HostEvent) => void>()
  let subscriptionCount = 0
  return {
    get subscriptionCount() {
      return subscriptionCount
    },
    reset() {
      listeners.clear()
      subscriptionCount = 0
    },
    subscribe(listener: (event: HostEvent) => void) {
      listeners.add(listener)
      subscriptionCount += 1
      return () => {
        listeners.delete(listener)
      }
    },
    emit(type: string, payload: Record<string, unknown>) {
      for (const listener of [...listeners]) listener({ type, sequence: 1, payload })
    },
  }
})

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: vi.fn(async () => ({})),
  subscribeDesktopHostEvents: (listener: (event: HostEvent) => void) => host.subscribe(listener),
}))
vi.mock('@/telemetry/client', () => ({ track: vi.fn() }))
vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => true,
  getDesktopWindowLabel: () => 'main',
}))

import {
  listenEmbeddedBrowserFindRequests,
  listenEmbeddedBrowserTabEvents,
} from './embedded-browser'

test('handoff checks revealed fields moved into open shadow trees and same-origin frames', () => {
  const guard = passwordGuardFor(document)
  const host = document.createElement('div')
  const frame = document.createElement('iframe')
  document.body.append(host, frame)
  try {
    const input = document.createElement('input')
    input.type = 'password'
    input.value = 'synthetic-only'
    host.append(input)
    guard.remember(input)
    input.type = 'text'
    const nested = document.createElement('span')
    host.attachShadow({ mode: 'open' }).append(nested)
    nested.attachShadow({ mode: 'open' }).append(input)
    expect(hasPopulatedPassword(document, guard)).toBe(true)
    const child = frame.contentDocument!
    const frameGuard = trackFramePasswords(frame.contentWindow!)
    child.body.append(input)
    expect(hasPopulatedPassword(child, frameGuard)).toBe(true)
    input.value = ''
    expect(hasPopulatedPassword(child, frameGuard)).toBe(false)
    const otp = frame.contentDocument!.createElement('input')
    otp.autocomplete = 'one-time-code'
    otp.value = '123456'
    frame.contentDocument!.body.attachShadow({ mode: 'open' }).append(otp)
    expect(hasPopulatedPassword(child, frameGuard)).toBe(true)
    otp.remove()
    expect(hasPopulatedPassword(child, frameGuard)).toBe(false)
  } finally {
    host.remove()
    frame.remove()
  }
})

test('handoff protects frame-local revealed passwords without carrying IDs across navigation', () => {
  const frame = document.createElement('iframe')
  document.body.append(frame)
  try {
    for (let navigation = 0; navigation < 2; navigation++) {
      if (navigation) frame.src = 'about:blank'
      const frameGuard = trackFramePasswords(frame.contentWindow!)
      const child = frame.contentDocument!
      const input = child.createElement('input')
      input.id = input.name = 'entry'
      input.value = 'synthetic-only'
      child.body.append(input)
      expect(hasPopulatedPassword(child, frameGuard)).toBe(false)
      input.type = 'password'
      input.focus()
      input.type = 'text'
      expect(hasPopulatedPassword(child, frameGuard)).toBe(true)
      input.value = ''
      expect(hasPopulatedPassword(child, frameGuard)).toBe(false)
    }
  } finally {
    frame.remove()
  }
})

test('routes shared task requests once even when another window also knows the task', async () => {
  host.reset()
  const targets = new BrowserOpenTargets()
  const baseLabel = 'workspace-browser-task'
  const pane = 'runtime:local:task'
  const main = createDesktopWorkbenchWorkspaceSource()
  const detached = createDesktopWorkbenchWorkspaceSource()
  const routing = {
    activePaneKey: pane,
    runtimePaneKeysKey: JSON.stringify([pane]),
    resolveBrowserOpenRequestPaneKey: () => pane,
  }
  const stopMain = main.observe(routing).subscribe(() => {})
  const stopDetached = detached.observe(routing).subscribe(() => {})
  const target = { baseLabel, visible: true, active: true }
  targets.update('main', 'first', { ...target, surfaceId: main.browserSurfaceId })
  targets.update('workspace-2', 'second', { ...target, surfaceId: detached.browserSurfaceId })
  function open(id: string) {
    const surfaceId = targets.resolve(baseLabel, 'workspace-2')?.surfaceId
    host.emit('browser.event', {
      type: 'open-request',
      payload: { id, source: 'agent', disposition: 'new-tab', baseLabel, surfaceId },
    })
  }
  try {
    open('one')
    open('two')
    expect(main.getSnapshot().pendingBrowserOpenRequests).toEqual({})
    expect(detached.getSnapshot().pendingBrowserOpenRequests[pane]?.id).toBe('one')
    detached.markBrowserOpenRequestHandled(pane, 'one')
    expect(detached.getSnapshot().pendingBrowserOpenRequests[pane]?.id).toBe('two')
    detached.markBrowserOpenRequestHandled(pane, 'two')
    // A closing renderer can still receive a host event until its listener detaches.
    targets.clearWindow('workspace-2')
    open('three')
    expect(main.getSnapshot().pendingBrowserOpenRequests[pane]?.id).toBe('three')
    expect(detached.getSnapshot().pendingBrowserOpenRequests).toEqual({})
  } finally {
    stopMain()
    stopDetached()
    await new Promise<void>(resolve => queueMicrotask(resolve))
  }
})

test('publishes one approval snapshot after closing more tabs than the host event history holds', async () => {
  host.reset()
  const labels = Array.from({ length: 1025 }, (_, index) => 'tab-' + index)
  const source = createBrowserAgentApprovalSource()
  const restored = Promise.withResolvers<void>()
  const counts: number[] = []
  const createdAtUnixMs = Date.now()
  vi.mocked(invokeDesktopHost).mockResolvedValueOnce(
    [...labels, 'keep'].map(label => ({
      label,
      status: 'needs_user',
      createdAtUnixMs,
      approval: { approvalId: label, expiresAtUnixMs: createdAtUnixMs + 60_000 },
    }))
  )
  const stop = source.subscribe(() => {
    counts.push(source.getSnapshot().pendingCount)
    restored.resolve()
  })
  try {
    await restored.promise
    host.emit('browser.event', { type: 'agent-state', payload: { labels, status: 'closed' } })
    expect(counts).toEqual([1026, 1])
    expect(source.getSnapshot().activeNotice?.label).toBe('keep')
  } finally {
    stop()
    await Promise.resolve()
  }
})

test('routes tab events by label without scanning other tabs', () => {
  host.reset()
  const received: string[] = []
  const subscriptions = Array.from({ length: 200 }, (_, index) => {
    const label = `tab-${index}`
    return listenEmbeddedBrowserTabEvents(label, {
      agentCursor: () => received.push(`cursor:${label}`),
      pageState: () => received.push(`page:${label}`),
      annotationState: () => received.push(`annotation:${label}`),
    })
  })
  const stopFind = listenEmbeddedBrowserFindRequests('tab-42', request =>
    received.push(`find:${request.action}`)
  )
  try {
    expect(host.subscriptionCount).toBe(1)
    host.emit('browser.event', {
      sequence: 1,
      type: 'agent-cursor',
      payload: { label: 'tab-150', visible: true },
    })
    host.emit('browser.event', {
      sequence: 2,
      type: 'page-state',
      payload: { label: 'tab-42', nativeLabel: 'native-42' },
    })
    host.emit('browser.annotation-state', { label: 'tab-7', mode: 'off' })
    const find = (label: string) =>
      host.emit('browser.event', {
        type: 'find-request',
        payload: { label, nativeLabel: 'guest', action: 'open' },
      })
    find('tab-7')
    find('tab-42')
    stopFind?.()
    find('tab-42')
    expect(received).toEqual(['cursor:tab-150', 'page:tab-42', 'annotation:tab-7', 'find:open'])
  } finally {
    stopFind?.()
    for (const subscription of subscriptions) subscription?.stop()
  }
})

test('rekeys routed events after a label migration and removes handlers on stop', () => {
  host.reset()
  const received: string[] = []
  const subscription = listenEmbeddedBrowserTabEvents('workspace-browser', {
    closeRequest: event => received.push(`close:${event.nativeLabel}`),
    annotationState: state => received.push(`annotation:${state.mode}`),
  })
  expect(subscription).not.toBeNull()
  try {
    subscription!.setLabel('task-browser')
    host.emit('browser.event', {
      sequence: 1,
      type: 'close-request',
      payload: { label: 'workspace-browser', nativeLabel: 'native-1' },
    })
    host.emit('browser.event', {
      sequence: 2,
      type: 'close-request',
      payload: { label: 'task-browser', nativeLabel: 'native-1' },
    })
    host.emit('browser.annotation-state', { label: 'workspace-browser', mode: 'quick' })
    host.emit('browser.annotation-state', { label: 'task-browser', mode: 'batch' })
    expect(received).toEqual(['close:native-1', 'annotation:batch'])
  } finally {
    subscription!.stop()
  }
  host.emit('browser.event', {
    sequence: 3,
    type: 'close-request',
    payload: { label: 'task-browser', nativeLabel: 'native-1' },
  })
  expect(received).toEqual(['close:native-1', 'annotation:batch'])
})

test('a delayed history clear preserves the newer completion, notice and unread count', async () => {
  const options = {
    label: 'tab',
    browserTabId: 'tab',
    active: true,
    transferFromLabel: 'previous',
    transferredNativeLabel: 'guest',
    transferredUrl: 'https://example.test/',
    t: (key: string) => key,
    geometry: null,
    codeCommentCount: 0,
    codeCommentContexts: [],
  } as BrowserSessionOptions
  const session = createWorkspaceBrowserSession(options, {
    panel: null,
    host: null,
    addressInput: null,
  })
  const stop = session.observe(options).subscribe(() => {})
  const publish = (payload: Record<string, unknown>) =>
    host.emit('browser.event', { type: 'download', payload })
  try {
    for (const revision of [1, 2]) {
      publish({
        revision,
        id: 'file-' + revision,
        nativeLabel: 'guest',
        label: 'tab',
        fileName: 'report.txt',
        status: 'finished',
        startedAtMs: revision,
        updatedAtMs: revision,
        path: null,
        receivedBytes: 1,
        totalBytes: 1,
      })
    }
    expect(session.getSnapshot().unreadDownloadCount).toBe(2)
    publish({ revision: 3, cleared: true, retained: { 'file-2': true } })
    expect(session.getSnapshot()).toMatchObject({
      downloads: [{ id: 'file-2' }],
      downloadPeek: { id: 'file-2' },
      unreadDownloadCount: 1,
    })
    publish({ revision: 4, cleared: true, retained: {} })
    expect(session.getSnapshot()).toMatchObject({
      downloads: [],
      downloadPeek: null,
      unreadDownloadCount: 0,
    })
  } finally {
    stop()
    await Promise.resolve()
  }
})
