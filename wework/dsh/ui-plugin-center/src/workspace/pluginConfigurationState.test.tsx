import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import { installedItem } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import { createPluginWorkspaceOperations } from '@/components/plugins/workspace/pluginWorkspaceOperations'
import { usePluginConnectorHealth } from './pluginConnectorHealthState'
import type { PluginDetailActionError } from './pluginDetailActionError'

vi.mock('@/api/local/localConnectorAuth', () => ({
  localConnectorAuthHealth: async () => ({ status: 'ok' }),
  localConnectorAuthDisplayState: () => 'connected',
  pluginLocalConnectorAuthTarget: () => ({ pluginKey: 'fixture', connectorSlug: 'health' }),
}))
vi.mock('@/api/local/githubCli', () => ({ isGithubCliTarget: () => false }))
vi.mock('@/desktop/localExecutor', () => ({ getInitializedBundledPluginMarketplace: () => null }))

test('pending configuration survives workspace remount and releases after settling', async () => {
  const first = createPluginWorkspaceOperations('configuration-lifecycle')
  const peer = createPluginWorkspaceOperations('configuration-lifecycle')
  let firstNotifications = 0
  let peerNotifications = 0
  const leave = first.subscribe(() => firstNotifications++)
  const leavePeer = peer.subscribe(() => peerNotifications++)
  const initialFirst = first.getSnapshot()
  const initialPeer = peer.getSnapshot()
  const completed = first.beginConfiguration('plugin@market')!
  expect(first.getSnapshot()).not.toBe(initialFirst)
  expect(peer.getSnapshot()).not.toBe(initialPeer)
  expect([firstNotifications, peerNotifications]).toEqual([1, 1])
  expect(peer.beginConfiguration('plugin@market')).toBeNull()
  const pendingFirst = first.getSnapshot()
  const pendingPeer = peer.getSnapshot()
  first.finishConfiguration('plugin@market', completed)
  expect(first.getSnapshot()).not.toBe(pendingFirst)
  expect(peer.getSnapshot()).not.toBe(pendingPeer)
  expect([firstNotifications, peerNotifications]).toEqual([2, 2])
  expect(peer.isConfigurationBusy('plugin@market')).toBe(false)
  const beforeSubscription = createPluginWorkspaceOperations('configuration-lifecycle')
  const beforeSubscriptionSnapshot = beforeSubscription.getSnapshot()
  const token = first.beginConfiguration('plugin@market')!
  expect(beforeSubscription.getSnapshot()).not.toBe(beforeSubscriptionSnapshot)
  leave()
  leavePeer()
  await Promise.resolve()
  const reopened = createPluginWorkspaceOperations('configuration-lifecycle')
  const detach = reopened.subscribe(() => {})
  expect(reopened.isConfigurationBusy('plugin@market')).toBe(true)
  expect(reopened.beginConfiguration('plugin@market')).toBeNull()
  const other = createPluginWorkspaceOperations('another-account')
  const otherToken = other.beginConfiguration('plugin@market')!
  other.finishConfiguration('plugin@market', otherToken)
  const previous = reopened.getSnapshot()
  first.finishConfiguration('plugin@market', token)
  expect(reopened.getSnapshot()).not.toBe(previous)
  expect(reopened.isConfigurationBusy('plugin@market')).toBe(false)
  const next = reopened.beginConfiguration('plugin@market')!
  first.finishConfiguration('plugin@market', token)
  expect(reopened.isConfigurationBusy('plugin@market')).toBe(true)
  reopened.finishConfiguration('plugin@market', next)
  detach()
  await Promise.resolve()
  expect(
    createPluginWorkspaceOperations('configuration-lifecycle').isConfigurationBusy('plugin@market')
  ).toBe(false)
})

test.each(['configuration', 'auth-health'] as const)(
  'focus health refresh preserves only the unrelated %s failure',
  async source => {
    const plugin = installedItem('fixture', 'local', 'fixture')
    plugin.raw.spec.components.connectors = [{ slug: 'health', authPolicy: 'optional' }]
    const initial: PluginDetailActionError = { pluginId: 'fixture', message: 'Failure', source }
    const translate = ((key: string) => key) as Parameters<typeof usePluginConnectorHealth>[0]['t']
    const view = renderHook(() => {
      const [error, setError] = useState<PluginDetailActionError | null>(initial)
      const health = usePluginConnectorHealth({
        scope: ['configuration-health', source],
        detail: plugin,
        usableOnThisDevice: true,
        t: translate,
        revision: 0,
        busy: false,
        actionError: error,
        setActionError: setError,
        captureScope: () => () => true,
      })
      return { error, ...health }
    })
    try {
      await waitFor(() => expect(view.result.current.snapshot.states.health).toBe('connected'))
      const previous = view.result.current.source.getSnapshot()
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await waitFor(() => expect(view.result.current.source.getSnapshot()).not.toBe(previous))
      expect(view.result.current.error).toEqual(source === 'configuration' ? initial : null)
    } finally {
      view.unmount()
    }
  }
)
