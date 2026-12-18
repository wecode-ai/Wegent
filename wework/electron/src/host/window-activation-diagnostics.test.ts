import { describe, expect, test, vi, beforeEach } from 'vitest'

const writeSpy = vi.fn()

vi.mock('./main-process-log.js', () => ({
  mainProcessLog: { write: (...args: unknown[]) => writeSpy(...args) },
}))

import { createWindowActivationDiagnostics } from './window-activation-diagnostics.js'

function lines(): string[] {
  return writeSpy.mock.calls.map(call => String(call[1]))
}

function createHarness(options: { appActive?: boolean } = {}) {
  let appActive = options.appActive ?? false
  let nowMs = 1_000
  const diagnostics = createWindowActivationDiagnostics({
    isAppActive: () => appActive,
    isDockVisible: () => true,
    now: () => nowMs,
  })
  return {
    diagnostics,
    setAppActive(value: boolean) {
      appActive = value
    },
    advance(ms: number) {
      nowMs += ms
    },
  }
}

describe('window activation diagnostics', () => {
  beforeEach(() => {
    writeSpy.mockClear()
  })

  test('writes no records while disabled', () => {
    const { diagnostics } = createHarness()

    expect(diagnostics.enabled).toBe(false)
    expect(diagnostics.recordPresentRequest('workspace-window', 'workspace-1')).toBeNull()
    diagnostics.recordDidBecomeActive()
    expect(writeSpy).not.toHaveBeenCalled()
  })

  test('correlates a did-become-active forwarded by the application handlers with the pending request', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()

    const id = diagnostics.recordPresentRequest('workbench-reactivate', 'main')
    expect(id).toBe(1)
    diagnostics.recordDidBecomeActive()

    const present = lines().find(line => line.includes('event="present-request"'))
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(present).toContain('requestId=1')
    expect(present).toContain('source="workbench-reactivate"')
    expect(active).toContain('correlated=true')
    expect(active).toContain('requestId=1')
  })

  test('marks an activation with no pending request as uncorrelated', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()

    diagnostics.recordDidBecomeActive()

    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(active).toContain('correlated=false')
    expect(active).not.toContain('requestId=')
  })

  test('only consumes one pending request per activation', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()

    diagnostics.recordPresentRequest('first', 'main')
    diagnostics.recordDidBecomeActive()
    diagnostics.recordDidBecomeActive()

    const activations = lines().filter(line => line.includes('event="app-did-become-active"'))
    expect(activations[0]).toContain('correlated=true')
    expect(activations[1]).toContain('correlated=false')
  })

  test('bounds the pending request queue', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()

    for (let index = 0; index < 60; index += 1) {
      diagnostics.recordPresentRequest(`source-${index}`, 'main')
    }
    diagnostics.recordDidBecomeActive()

    // The oldest 10 requests were evicted; the surviving pending request is source-10 (id 11).
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(active).toContain('correlated=true')
    expect(active).toContain('source="source-10"')
  })

  test('does not queue a request for a presentation while the app is already active', () => {
    const harness = createHarness({ appActive: true })
    const { diagnostics } = harness
    diagnostics.enable()

    diagnostics.recordPresentRequest('workspace-window', 'workspace-1')
    harness.setAppActive(false)
    diagnostics.recordDidBecomeActive()

    const present = lines().find(line => line.includes('event="present-request"'))
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(present).toContain('pending=false')
    // The already-active presentation cannot explain a later activation.
    expect(active).toContain('correlated=false')
  })

  test('expires stale pending requests before correlating an activation', () => {
    const harness = createHarness()
    const { diagnostics } = harness
    diagnostics.enable()

    diagnostics.recordPresentRequest('workspace-window', 'workspace-1')
    harness.advance(11_000)
    diagnostics.recordDidBecomeActive()

    const expired = lines().find(line => line.includes('expired=true'))
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(expired).toContain('requestId=1')
    expect(active).toContain('correlated=false')
  })

  test('supersedes remaining queued requests when an activation correlates one request', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()

    diagnostics.recordPresentRequest('first', 'main')
    diagnostics.recordPresentRequest('second', 'main')
    diagnostics.recordDidBecomeActive()
    diagnostics.recordDidBecomeActive()

    const superseded = lines().find(line => line.includes('superseded=true'))
    const activations = lines().filter(line => line.includes('event="app-did-become-active"'))
    expect(superseded).toContain('requestId=2')
    // The second activation has no request left to claim.
    expect(activations[0]).toContain('correlated=true')
    expect(activations[1]).toContain('correlated=false')
  })

  test('samples the current app activity state at record time', () => {
    const harness = createHarness()
    const { diagnostics } = harness
    diagnostics.enable()

    diagnostics.recordPresentRequest('open-url', 'main')
    harness.setAppActive(true)
    diagnostics.recordDidBecomeActive()

    const present = lines().find(line => line.includes('event="present-request"'))
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(present).toContain('appActive=false')
    expect(active).toContain('appActive=true')
  })

  test('logging failures never block presentation recording', () => {
    writeSpy.mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const { diagnostics } = createHarness()
    diagnostics.enable()

    expect(() => diagnostics.recordPresentRequest('open-url', 'main')).not.toThrow()
  })

  test('disable clears correlation state and stops recording', () => {
    const { diagnostics } = createHarness()
    diagnostics.enable()
    writeSpy.mockClear()
    diagnostics.disable()

    expect(diagnostics.enabled).toBe(false)
    expect(diagnostics.recordPresentRequest('second-instance', 'main')).toBeNull()
    diagnostics.recordDidBecomeActive()
    expect(writeSpy).not.toHaveBeenCalled()
  })
})
