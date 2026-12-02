import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  getPreferredWorkspaceOpener,
  getWorkspaceOpenerDisplayPreferences,
  orderWorkspaceOpeners,
  preserveUnavailableWorkspaceOpenerOrder,
  resetWorkspaceOpenerDisplayPreferences,
  setPreferredWorkspaceOpener,
  setWorkspaceOpenerDisplayPreferences,
  visibleWorkspaceOpeners,
} from './workspace-opener-preferences'

const openers = [{ id: 'vscode' }, { id: 'cursor' }, { id: 'zed' }, { id: 'emacs' }]

describe('workspace opener display preferences', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  test('orders detected tools and keeps unknown saved ids from affecting the result', () => {
    setWorkspaceOpenerDisplayPreferences({
      displayOrder: ['zed', 'missing', 'vscode'],
      hidden: [],
    })

    expect(orderWorkspaceOpeners(openers, getWorkspaceOpenerDisplayPreferences())).toEqual([
      { id: 'zed' },
      { id: 'vscode' },
      { id: 'cursor' },
      { id: 'emacs' },
    ])
  })

  test('hides tools without losing their saved order', () => {
    setWorkspaceOpenerDisplayPreferences({
      displayOrder: ['emacs', 'cursor', 'vscode', 'zed'],
      hidden: ['cursor'],
    })

    expect(visibleWorkspaceOpeners(openers, getWorkspaceOpenerDisplayPreferences())).toEqual([
      { id: 'emacs' },
      { id: 'vscode' },
      { id: 'zed' },
    ])
  })

  test('reorders detected tools without losing saved positions for unavailable tools', () => {
    expect(
      preserveUnavailableWorkspaceOpenerOrder(
        ['vscode', 'zed', 'cursor'],
        ['cursor', 'vscode', 'emacs']
      )
    ).toEqual(['cursor', 'zed', 'vscode', 'emacs'])
  })

  test('keeps the last successful snapshot when storage reads fail', () => {
    const preferences = { displayOrder: ['zed', 'vscode'], hidden: ['cursor'] }
    setWorkspaceOpenerDisplayPreferences(preferences)
    expect(getWorkspaceOpenerDisplayPreferences()).toEqual(preferences)

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })

    expect(getWorkspaceOpenerDisplayPreferences()).toEqual(preferences)
  })

  test('ignores storage write failures without dispatching a preference change', () => {
    const listener = vi.fn()
    window.addEventListener('wework:workspace-opener-preferences-changed', listener)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage unavailable')
    })

    try {
      expect(() =>
        setWorkspaceOpenerDisplayPreferences({
          displayOrder: ['zed'],
          hidden: ['vscode'],
        })
      ).not.toThrow()
      expect(listener).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('wework:workspace-opener-preferences-changed', listener)
    }
  })

  test('resets display preferences while preserving the preferred opener', () => {
    setPreferredWorkspaceOpener('/project', 'zed')
    setWorkspaceOpenerDisplayPreferences({ displayOrder: ['emacs'], hidden: ['vscode'] })

    resetWorkspaceOpenerDisplayPreferences()

    expect(getWorkspaceOpenerDisplayPreferences()).toEqual({ displayOrder: [], hidden: [] })
    expect(getPreferredWorkspaceOpener('/project')).toBe('zed')
  })
})
