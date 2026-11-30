import { afterEach, expect, test, vi } from 'vitest'
import {
  localConnectorAuthHealth,
  type LocalConnectorAuthResult,
} from '@/api/local/localConnectorAuth'
import { installedItem } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import { createPluginConnectorHealthState } from './pluginConnectorHealthState'
import type { PluginCatalogInput } from './pluginCatalogState'

vi.mock('@/api/local/localConnectorAuth', async importOriginal => ({
  ...(await importOriginal<typeof import('@/api/local/localConnectorAuth')>()),
  localConnectorAuthHealth: vi.fn(),
}))

afterEach(() => vi.resetAllMocks())

// Native health completion cannot be ordered against uninstall through the desktop UI.
test.each([
  { outcome: 'success', busy: false },
  { outcome: 'failure', busy: true },
] as const)(
  'retires late $outcome health reads across uninstall and reinstall with busy=$busy',
  async ({ outcome, busy }) => {
    const detail = installedItem('release-notes', 'personal', 'release-notes')
    detail.raw.spec.components.connectors = [
      {
        slug: 'gerrit',
        authPolicy: 'optional',
        localAuth: { kind: 'browser_oauth', health: ['health'], start: ['start'], poll: [] },
      },
    ]
    const health = vi.mocked(localConnectorAuthHealth)
    if (outcome === 'success') health.mockResolvedValue({ status: 'ok' })
    else health.mockRejectedValue(new Error('Previous health failure'))
    const source = createPluginConnectorHealthState('release-notes')
    const input = {
      detail,
      usableOnThisDevice: true,
      t: ((key: string) => key) as PluginCatalogInput['t'],
      revision: 0,
      busy: false,
    }
    let unsubscribe = source.subscribe(input, () => {})
    try {
      const receipt = await source.refresh()
      expect(receipt?.isCurrent()).toBe(true)
      expect(source.getSnapshot()).toEqual(
        outcome === 'success'
          ? { states: { gerrit: 'connected' }, error: null }
          : { states: {}, error: 'Previous health failure' }
      )

      let resolve!: (result: LocalConnectorAuthResult) => void
      let reject!: (error: Error) => void
      const pending = new Promise<LocalConnectorAuthResult>((onResolve, onReject) => {
        resolve = onResolve
        reject = onReject
      })
      health.mockReturnValueOnce(pending)
      const staleRead = source.refresh()
      unsubscribe()
      unsubscribe = source.subscribe({ ...input, usableOnThisDevice: false, busy }, () => {})
      expect(source.getSnapshot()).toEqual({ states: {}, error: null })
      expect(receipt?.isCurrent()).toBe(false)
      source.remember('gerrit', 'connected')
      expect(source.getSnapshot()).toEqual({ states: {}, error: null })

      health.mockRejectedValue(new Error('New installation health failure'))
      unsubscribe()
      unsubscribe = source.subscribe(input, () => {})
      const currentReceipt = await source.refresh()
      expect(currentReceipt?.isCurrent()).toBe(true)
      expect(receipt?.isCurrent()).toBe(false)
      if (outcome === 'success') resolve({ status: 'ok' })
      else reject(new Error('The requested plugin is not currently installed'))
      await expect(staleRead).resolves.toBeNull()
      expect(source.getSnapshot()).toEqual({
        states: {},
        error: 'New installation health failure',
      })
      expect(currentReceipt?.isCurrent()).toBe(true)
    } finally {
      unsubscribe()
    }
  }
)
