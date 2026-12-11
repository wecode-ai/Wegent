import type { TFunction } from 'i18next'
import { describe, expect, test, vi } from 'vitest'
import { LOCAL_WORKSPACE_OPENERS, localWorkspaceOpenerLabel } from './local-workspace-openers'

const platform = vi.hoisted(() => ({ value: 'mac' }))

vi.mock('./platform', () => ({
  getPlatform: () => platform.value,
}))

const translate = ((key: string) => key) as TFunction

describe('local workspace opener labels', () => {
  test('keeps the saved Windows custom opener in the renderer catalog', () => {
    expect(LOCAL_WORKSPACE_OPENERS).toContainEqual({ id: 'custom', label: 'Custom' })
  })

  test('keeps regular preset labels unchanged', () => {
    for (const opener of LOCAL_WORKSPACE_OPENERS) {
      if (opener.id === 'file-manager' || opener.id === 'terminal') continue
      expect(localWorkspaceOpenerLabel(opener, translate)).toBe(opener.label)
    }
  })

  test.each([
    ['mac', 'file-manager', 'workbench.opener_finder'],
    ['win', 'file-manager', 'workbench.opener_explorer'],
    ['linux', 'file-manager', 'workbench.opener_file_manager'],
    ['mac', 'terminal', 'workbench.opener_terminal'],
    ['win', 'terminal', 'workbench.opener_windows_terminal'],
    ['linux', 'terminal', 'workbench.opener_default_terminal'],
  ])('uses the %s platform name for %s', (currentPlatform, id, labelKey) => {
    platform.value = currentPlatform
    expect(localWorkspaceOpenerLabel({ id }, translate)).toBe(labelKey)
  })
})
