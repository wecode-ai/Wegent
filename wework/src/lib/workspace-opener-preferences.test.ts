import { beforeEach, describe, expect, test } from 'vitest'
import {
  getPreferredWorkspaceOpener,
  getWorkspaceOpenerDisplayPreferences,
  orderWorkspaceOpeners,
  resetWorkspaceOpenerDisplayPreferences,
  setPreferredWorkspaceOpener,
  setWorkspaceOpenerDisplayPreferences,
  visibleWorkspaceOpeners,
} from './workspace-opener-preferences'

const openers = [{ id: 'vscode' }, { id: 'cursor' }, { id: 'zed' }, { id: 'emacs' }]

describe('workspace opener display preferences', () => {
  beforeEach(() => localStorage.clear())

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

  test('resets display preferences while preserving the preferred opener', () => {
    setPreferredWorkspaceOpener('/project', 'zed')
    setWorkspaceOpenerDisplayPreferences({ displayOrder: ['emacs'], hidden: ['vscode'] })

    resetWorkspaceOpenerDisplayPreferences()

    expect(getWorkspaceOpenerDisplayPreferences()).toEqual({ displayOrder: [], hidden: [] })
    expect(getPreferredWorkspaceOpener('/project')).toBe('zed')
  })
})
