// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest'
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
})
