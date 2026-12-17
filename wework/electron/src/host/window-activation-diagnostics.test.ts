import { describe, expect, test, vi, beforeEach } from 'vitest'
import { EventEmitter } from 'node:events'

const writeSpy = vi.fn()

vi.mock('electron', () => ({
  app: { on: vi.fn(), removeListener: vi.fn() },
}))

vi.mock('./main-process-log.js', () => ({
  mainProcessLog: { write: (...args: unknown[]) => writeSpy(...args) },
}))

import { createWindowActivationDiagnostics } from './window-activation-diagnostics.js'

function lines(): string[] {
  return writeSpy.mock.calls.map(call => String(call[1]))
}

describe('window activation diagnostics', () => {
  beforeEach(() => {
    writeSpy.mockClear()
  })

  test('attaches no listeners and writes no records while disabled', () => {
    const application = new EventEmitter()
    const onSpy = vi.spyOn(application, 'on')
    const diagnostics = createWindowActivationDiagnostics({ application })

    expect(diagnostics.enabled).toBe(false)
    expect(onSpy).not.toHaveBeenCalled()
    expect(diagnostics.recordPresentRequest('workspace-window', 'workspace-1')).toBeNull()
    diagnostics.recordDidBecomeActive()
    expect(writeSpy).not.toHaveBeenCalled()
  })

  test('correlates a synchronously delivered did-become-active with the pending request', () => {
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()

    const id = diagnostics.recordPresentRequest('workbench-reactivate', 'main')
    expect(id).toBe(1)
    // Simulate the app emitting did-become-active synchronously during presentation.
    application.emit('did-become-active')

    const present = lines().find(line => line.includes('event="present-request"'))
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(present).toContain('requestId=1')
    expect(present).toContain('source="workbench-reactivate"')
    expect(active).toContain('correlated=true')
    expect(active).toContain('requestId=1')
  })

  test('marks an activation with no pending request as uncorrelated external activation', () => {
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()

    application.emit('did-become-active')

    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(active).toContain('correlated=false')
    expect(active).not.toContain('requestId=')
  })

  test('only consumes one pending request per activation', () => {
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()

    diagnostics.recordPresentRequest('first', 'main')
    application.emit('did-become-active')
    application.emit('did-become-active')

    const activations = lines().filter(line => line.includes('event="app-did-become-active"'))
    expect(activations[0]).toContain('correlated=true')
    expect(activations[1]).toContain('correlated=false')
  })

  test('bounds the pending request queue', () => {
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()

    for (let index = 0; index < 60; index += 1) {
      diagnostics.recordPresentRequest(`source-${index}`, 'main')
    }
    application.emit('did-become-active')

    // The oldest 10 requests were evicted; the surviving pending request is source-10 (id 11).
    const active = lines().find(line => line.includes('event="app-did-become-active"'))
    expect(active).toContain('correlated=true')
    expect(active).toContain('source="source-10"')
  })

  test('logging failures never block presentation recording', () => {
    writeSpy.mockImplementationOnce(() => {
      throw new Error('disk full')
    })
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()

    expect(() => diagnostics.recordPresentRequest('open-url', 'main')).not.toThrow()
  })

  test('disable detaches listeners and stops recording', () => {
    const application = new EventEmitter()
    const diagnostics = createWindowActivationDiagnostics({ application })
    diagnostics.enable()
    diagnostics.disable()

    expect(diagnostics.enabled).toBe(false)
    expect(diagnostics.recordPresentRequest('second-instance', 'main')).toBeNull()
    application.emit('did-become-active')
    expect(writeSpy).not.toHaveBeenCalled()
  })
})
