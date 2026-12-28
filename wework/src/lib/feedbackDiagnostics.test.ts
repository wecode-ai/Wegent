// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
import {
  captureFeedbackRemoteRuntimeProvider,
  registerFeedbackRemoteRuntimeProvider,
  unregisterFeedbackRemoteRuntimeProvider,
  type FeedbackRemoteRuntimeProvider,
} from '@/components/layout/activePaneDiagnostics'
import {
  getNetworkDiagnosticsSnapshot,
  getRuntimeErrorDiagnosticsSnapshot,
  installRuntimeErrorDiagnosticsCapture,
  recordNetworkDiagnostic,
  recordRuntimeErrorDiagnostic,
  resetFeedbackDiagnosticsForTests,
  sanitizeDiagnosticPath,
} from './feedbackDiagnostics'

describe('feedbackDiagnostics', () => {
  beforeEach(() => {
    resetFeedbackDiagnosticsForTests()
  })

  it('strips query parameters and hashes from diagnostic paths', () => {
    expect(sanitizeDiagnosticPath('https://api.example.com/v1/tasks?token=secret#frag')).toBe(
      '/v1/tasks'
    )
    expect(sanitizeDiagnosticPath('/v1/plugins/auth?code=123&state=abc')).toBe('/v1/plugins/auth')
    expect(sanitizeDiagnosticPath('')).toBe('/')
  })

  it('bounds network diagnostics ring and tracks dropped events', () => {
    for (let i = 0; i < 165; i += 1) {
      recordNetworkDiagnostic({
        kind: 'http_error',
        method: 'GET',
        path: `/v1/items/${i}?token=secret-${i}`,
        status: 500,
        elapsedMs: 12.6,
      })
    }
    const snapshot = getNetworkDiagnosticsSnapshot()
    expect(snapshot).not.toBeNull()
    expect(snapshot?.droppedEventCount).toBe(15)
    expect(snapshot?.events).toHaveLength(150)
    expect(snapshot?.events[0]?.path).toBe('/v1/items/15')
    expect(snapshot?.events[149]?.path).toBe('/v1/items/164')
    expect(snapshot?.events[149]?.elapsedMs).toBe(13)
  })

  it('captures runtime errors and deduplicates repeated console.error messages', () => {
    installRuntimeErrorDiagnosticsCapture()
    recordRuntimeErrorDiagnostic('error-boundary', new TypeError('boundary crash'))
    window.dispatchEvent(new ErrorEvent('error', { message: 'uncaught boom' }))
    console.error('repeated warning', 'detail')
    console.error('repeated warning', 'detail')

    const snapshot = getRuntimeErrorDiagnosticsSnapshot()
    expect(snapshot).not.toBeNull()
    expect(snapshot?.events.map(e => e.source)).toEqual([
      'error-boundary',
      'window.error',
      'console.error',
    ])
    expect(snapshot?.events[0]?.name).toBe('TypeError')
    expect(snapshot?.events[1]?.message).toBe('uncaught boom')
    expect(snapshot?.events[2]?.message).toBe('repeated warning detail')
  })

  it('bounds oversized console.error arguments and selects active remote runtime provider', () => {
    installRuntimeErrorDiagnosticsCapture()
    console.error('huge-prefix', 'x'.repeat(20_000), { nested: 'y'.repeat(20_000) })
    const snapshot = getRuntimeErrorDiagnosticsSnapshot()
    const event = snapshot?.events.find(item => item.message.startsWith('huge-prefix'))
    expect(event).toBeDefined()
    expect(event!.message.length).toBeLessThanOrEqual(1025)

    const tabA: FeedbackRemoteRuntimeProvider = {
      isActive: () => true,
      getDevices: () => [
        { deviceId: 'cloud-a', name: 'Cloud A', deviceType: 'cloud', status: 'online' },
      ],
    }
    const tabB: FeedbackRemoteRuntimeProvider = {
      isActive: () => false,
      getDevices: () => [
        { deviceId: 'cloud-b', name: 'Cloud B', deviceType: 'cloud', status: 'online' },
      ],
    }
    registerFeedbackRemoteRuntimeProvider(tabA)
    registerFeedbackRemoteRuntimeProvider(tabB)
    try {
      expect(captureFeedbackRemoteRuntimeProvider()).toBe(tabA)
    } finally {
      unregisterFeedbackRemoteRuntimeProvider(tabA)
      unregisterFeedbackRemoteRuntimeProvider(tabB)
    }

    registerFeedbackRemoteRuntimeProvider(tabB)
    try {
      expect(captureFeedbackRemoteRuntimeProvider()).toBeNull()
    } finally {
      unregisterFeedbackRemoteRuntimeProvider(tabB)
    }

    const oversized = new Error(`${' '.repeat(2500)}real-error-${'m'.repeat(20_000)}`)
    oversized.name = 'N'.repeat(500)
    recordRuntimeErrorDiagnostic('error-boundary', oversized)
    console.error(oversized)
    const afterOversized = getRuntimeErrorDiagnosticsSnapshot()
    const boundaryBounded = afterOversized?.events[afterOversized.events.length - 2]
    const consoleBounded = afterOversized?.events[afterOversized.events.length - 1]
    expect(boundaryBounded?.name?.length).toBeLessThanOrEqual(129)
    expect(boundaryBounded?.message.startsWith('real-error-')).toBe(true)
    expect(boundaryBounded?.message.length).toBeLessThanOrEqual(1025)
    expect(consoleBounded?.message.length).toBeLessThanOrEqual(1025)
    expect(consoleBounded?.message).toContain('real-error-')

    recordRuntimeErrorDiagnostic('error-boundary', `${'a'.repeat(1024)}   `)
    recordRuntimeErrorDiagnostic('error-boundary', `${'b'.repeat(1023)}   tail`)
    recordRuntimeErrorDiagnostic('error-boundary', `${'c'.repeat(1023)}${' '.repeat(5000)}tail`)
    const afterBoundary = getRuntimeErrorDiagnosticsSnapshot()
    const exactFit = afterBoundary?.events[afterBoundary.events.length - 3]
    const trailingTruncated = afterBoundary?.events[afterBoundary.events.length - 2]
    const deepSpaceTruncated = afterBoundary?.events[afterBoundary.events.length - 1]
    expect(exactFit?.message).toBe('a'.repeat(1024))
    expect(trailingTruncated?.message).toBe(`${'b'.repeat(1023)}…`)
    expect(deepSpaceTruncated?.message).toBe(`${'c'.repeat(1023)}…`)
  })
})
