import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  presentWindow,
  presentWorkbenchWindow,
  setWindowActivationDiagnostics,
  type PresentableWindow,
  type WindowActivationDiagnosticsObserver,
} from './window-presentation.js'

function createWindow(input: { destroyed?: boolean; minimized?: boolean } = {}) {
  const webContents = {
    focus: vi.fn(),
    isDestroyed: vi.fn(() => false),
  }
  const target = {
    focus: vi.fn(),
    isDestroyed: vi.fn(() => input.destroyed ?? false),
    isMinimized: vi.fn(() => input.minimized ?? false),
    restore: vi.fn(),
    show: vi.fn(),
    webContents,
  } satisfies PresentableWindow
  return { target, webContents }
}

describe('window activation attribution', () => {
  function createDiagnosticsObserver(): WindowActivationDiagnosticsObserver & {
    presentRequests: Array<{ source: string; windowLabel: string | null }>
    focuses: Array<string | null>
  } {
    const presentRequests: Array<{ source: string; windowLabel: string | null }> = []
    const focuses: Array<string | null> = []
    return {
      presentRequests,
      focuses,
      recordPresentRequest: (source, windowLabel = null) => {
        presentRequests.push({ source, windowLabel })
        return presentRequests.length
      },
      recordAppActivate: () => {},
      recordDidBecomeActive: () => {},
      recordWindowFocus: windowLabel => {
        focuses.push(windowLabel)
      },
    }
  }

  afterEach(() => {
    setWindowActivationDiagnostics(null)
  })

  test('records the presenting source and a matching focus for an attributed present', () => {
    const diagnostics = createDiagnosticsObserver()
    setWindowActivationDiagnostics(diagnostics)
    const { target } = createWindow()

    expect(presentWindow(target, { source: 'desktop-control', windowLabel: 'main' })).toBe(true)

    expect(diagnostics.presentRequests).toEqual([
      { source: 'desktop-control', windowLabel: 'main' },
    ])
    expect(diagnostics.focuses).toEqual(['main'])
  })

  test('records nothing when no attribution is supplied, preserving existing behavior', () => {
    const diagnostics = createDiagnosticsObserver()
    setWindowActivationDiagnostics(diagnostics)
    const { target } = createWindow()

    expect(presentWindow(target)).toBe(true)

    expect(diagnostics.presentRequests).toEqual([])
    expect(diagnostics.focuses).toEqual([])
  })

  test('attributes the workbench fallback window as main', () => {
    const diagnostics = createDiagnosticsObserver()
    setWindowActivationDiagnostics(diagnostics)
    const main = createWindow().target
    const detached = createWindow({ destroyed: true }).target

    expect(presentWorkbenchWindow(detached, main, { source: 'workbench-reactivate' })).toBe(main)

    expect(diagnostics.presentRequests).toEqual([
      { source: 'workbench-reactivate', windowLabel: 'main' },
    ])
  })
})

