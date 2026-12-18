import { expect, test, vi } from 'vitest'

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
vi.mock('@/lib/runtime-environment', () => ({
  isElectronRuntime: () => true,
  getDesktopWindowLabel: () => 'main',
}))

import { listenEmbeddedBrowserTabEvents } from './embedded-browser'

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
  try {
    expect(host.subscriptionCount).toBe(2)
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
    expect(received).toEqual(['cursor:tab-150', 'page:tab-42', 'annotation:tab-7'])
  } finally {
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
