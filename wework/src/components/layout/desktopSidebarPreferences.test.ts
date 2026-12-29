import { describe, expect, test } from 'vitest'
import { createDesktopSidebarPreferences } from './desktopSidebarPreferences'

describe('desktop sidebar preferences', () => {
  test('persists local task collapse state per account and reloads defaults expanded', () => {
    const firstAccount = createDesktopSidebarPreferences('account-1')
    const secondAccount = createDesktopSidebarPreferences('account-2')
    expect(firstAccount.getSnapshot().localTasksCollapsed).toBe(false)
    expect(secondAccount.getSnapshot().localTasksCollapsed).toBe(false)

    firstAccount.setLocalTasksCollapsed(true)

    expect(firstAccount.getSnapshot().localTasksCollapsed).toBe(true)
    expect(
      window.localStorage.getItem('wework.desktop.sidebar.localTasksCollapsed.account-1')
    ).toBe('true')
    expect(secondAccount.getSnapshot().localTasksCollapsed).toBe(false)

    const reloadedFirstAccount = createDesktopSidebarPreferences('account-1')
    const reloadedSecondAccount = createDesktopSidebarPreferences('account-2')
    expect(reloadedFirstAccount.getSnapshot().localTasksCollapsed).toBe(true)
    expect(reloadedSecondAccount.getSnapshot().localTasksCollapsed).toBe(false)
  })

  test('supports functional toggles without leaking state between scopes', () => {
    const account = createDesktopSidebarPreferences('account-toggle')
    account.setLocalTasksCollapsed(current => !current)
    expect(account.getSnapshot().localTasksCollapsed).toBe(true)
    account.setLocalTasksCollapsed(current => !current)
    expect(account.getSnapshot().localTasksCollapsed).toBe(false)
  })
})
