import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { expect, test, vi } from 'vitest'
import type { LocalConnectorAuthResult } from '@/api/local/localConnectorAuth'
import { installedItem } from '@/features/plugins/pluginMarketplaceCache.test-fixtures'
import { createPluginWorkspaceOperations } from '@/components/plugins/workspace/pluginWorkspaceOperations'
import {
  createPluginConnectorHealthState,
  usePluginConnectorHealth,
} from './pluginConnectorHealthState'
import { usePluginWorkspaceConnectors } from './usePluginWorkspaceConnectors'
import type { PluginDetailActionError } from './pluginDetailActionError'

const request = vi.hoisted(() => vi.fn().mockResolvedValue({ status: 'ok' }))
vi.mock('@/api/local/githubCli', () => ({ isGithubCliTarget: () => false }))
vi.mock('@/desktop/localExecutor', () => ({
  getInitializedBundledPluginMarketplace: () => null,
  ensureLocalExecutorStarted: async () => {},
  requestLocalExecutor: request,
}))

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
    plugin.raw.spec.components.connectors = [
      {
        slug: 'health',
        authPolicy: 'optional',
        localAuth: { health: ['health'], start: ['start'], poll: [] },
      },
    ]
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

const needLogin: LocalConnectorAuthResult = {
  status: 'need_login',
  managedState: 'needs_auth',
  actionScope: 'managed',
  probeOutcome: 'reauth_required',
  localAvailable: false,
}
const ambiguous: LocalConnectorAuthResult = {
  status: 'error',
  managedState: 'unavailable',
  reasonCode: 'plugin_auth_account_selection_required',
  probeOutcome: 'confirmed',
}
const isolated = { managedRecovery: { sourceDirectoryEnvironment: 'AUTH_DIR' } }
const disconnected: LocalConnectorAuthResult = {
  ...needLogin,
  managedState: 'disabled',
  reasonCode: 'plugin_auth_disconnected',
  probeOutcome: 'confirmed',
}
const unavailable: LocalConnectorAuthResult = {
  status: 'error',
  managedState: 'unavailable',
  probeOutcome: 'retryable_failure',
  localAvailable: true,
}
const independent = { ...disconnected, localAvailable: true }

test.each([
  [
    'account',
    { ...needLogin, accountId: 'A' },
    needLogin,
    { purpose: 'managed_recovery', accountId: 'A' },
  ],
  [
    'connection',
    { ...needLogin, connectionId: 'connA' },
    needLogin,
    { purpose: 'managed_recovery', connectionId: 'connA' },
  ],
  ['ambiguous account', ambiguous, needLogin, null],
  ['concurrent CLI login', needLogin, { status: 'ok' }, 'connected'],
  ['missing CLI login', needLogin, needLogin, { purpose: 'local_with_sync' }],
  [
    'independent local login after a cloud disconnect',
    disconnected,
    { status: 'need_login', actionScope: 'local', localAvailable: false },
    { purpose: 'local_with_sync', actionScope: 'managed', preferLocalLogin: true },
    isolated,
  ],
  ['isolated source only', disconnected, needLogin, { purpose: 'managed_recovery' }, isolated],
  [
    'explicit cloud connection while the CLI is available',
    independent,
    disconnected,
    { purpose: 'managed_recovery', actionScope: 'managed' },
    isolated,
  ],
  [
    'bound isolated account',
    { ...needLogin, accountId: 'A' },
    needLogin,
    { purpose: 'managed_recovery', accountId: 'A' },
    isolated,
  ],
  [
    'pending account check',
    { ...needLogin, accountId: 'A' },
    needLogin,
    { purpose: 'managed_recovery', accountId: 'A' },
    isolated,
    true,
  ],
  ['pending ambiguous account', ambiguous, needLogin, null, {}, true],
  ['closed detail during the initial check', needLogin, needLogin, 'closed', {}, true],
  [
    'pending connected account',
    { status: 'ok', managedState: 'ready', accountId: 'A' },
    needLogin,
    'already connected',
    {},
    true,
  ],
  [
    'pending unavailable cloud with a missing CLI login',
    { ...unavailable, localAvailable: false },
    needLogin,
    { purpose: 'local_with_sync' },
    {},
    true,
  ],
] as const)(
  'preserves the login intent across a second probe with %s',
  async (_, initial, next, expected, profile = {}, pending = false) => {
    const plugin = installedItem('fixture', 'wework', 'fixture')
    plugin.raw.spec.pluginId = 1
    plugin.raw.spec.components.connectors = [
      {
        slug: 'health',
        authPolicy: 'on_use',
        localAuth: { health: ['health'], start: ['start'], poll: [], ...profile },
        accountAuth: { protocolVersion: 1, credentialType: 'bearer', adapter: 'auth' },
      },
    ]
    const t = ((key: string) => key) as Parameters<typeof usePluginConnectorHealth>[0]['t']
    const connectorHealth = createPluginConnectorHealthState('scope')
    const initialRead = Promise.withResolvers<void>()
    const probe = Promise.withResolvers<LocalConnectorAuthResult>()
    const started = Promise.withResolvers<void>()
    request.mockImplementationOnce(() => {
      started.resolve()
      return probe.promise
    })
    const leave = connectorHealth.subscribe(
      { detail: plugin, usableOnThisDevice: true, busy: false, t, revision: 0 },
      initialRead.resolve
    )
    await started.promise
    if (!pending) {
      probe.resolve(initial)
      await initialRead.promise
    }
    const operations = createPluginWorkspaceOperations('scope')
    const prompt = vi.spyOn(operations, 'promptLocalAuth').mockResolvedValue()
    const requestConfirmation = vi.fn().mockResolvedValue(false)
    const setPluginDetailActionError = vi.fn()
    const view = renderHook(() =>
      usePluginWorkspaceConnectors({
        t,
        catalog: { captureScope: () => () => true },
        operations,
        requestConfirmation,
        connectorHealth,
        localConnectorAuthBySlug: connectorHealth.getSnapshot().states,
        selectedPluginId: plugin.id,
        setPluginDetailActionError,
      } as Parameters<typeof usePluginWorkspaceConnectors>[0])
    )
    try {
      request.mockClear().mockResolvedValue(next)
      if (initial === independent) {
        expect(connectorHealth.getSnapshot().states.health).toBe('local_only')
        prompt.mockRejectedValueOnce(new DOMException('Cancelled', 'AbortError'))
      }
      const manage = view.result.current.managePluginConnector('health', plugin)
      if (expected === 'closed') leave()
      if (pending) probe.resolve(initial)
      await manage
      expect(requestConfirmation).not.toHaveBeenCalled()
      if (expected === 'closed' || expected === 'already connected') {
        expect(request).not.toHaveBeenCalled()
        expect(prompt).not.toHaveBeenCalled()
        expect(setPluginDetailActionError).not.toHaveBeenCalled()
        if (expected === 'already connected') {
          expect(connectorHealth.getSnapshot().states.health).toBe('connected')
          expect(connectorHealth.getSnapshot().bindings.health).toMatchObject({ accountId: 'A' })
        }
      } else if (expected === 'connected') {
        expect(connectorHealth.getSnapshot().states.health).toBe('connected')
        expect(prompt).not.toHaveBeenCalled()
        expect(request).toHaveBeenCalledExactlyOnceWith(
          'runtime.local_connector_auth.start',
          expect.objectContaining({ purpose: 'local_with_sync', reuseLocalAuth: true })
        )
      } else if (expected) {
        const target = prompt.mock.calls[0]?.[0].target
        expect(target).toMatchObject(expected)
        expect(target).not.toHaveProperty('reuseLocalAuth')
        if (expected.purpose === 'local_with_sync') {
          expect(connectorHealth.getSnapshot().states.health).toBe('connected')
          for (const status of [{ ...independent, localSyncPending: true }, unavailable]) {
            request.mockResolvedValue(status)
            await connectorHealth.refresh(true)
            expect(connectorHealth.getSnapshot().states.health).toBe('connected')
            expect(connectorHealth.getSnapshot().error).toBeNull()
          }
        } else if (initial === independent) {
          expect(setPluginDetailActionError).toHaveBeenCalledExactlyOnceWith(null)
          request.mockResolvedValue(independent)
          await connectorHealth.refresh(true)
          expect(connectorHealth.getSnapshot().states.health).toBe('local_only')
        }
      } else {
        expect(prompt).not.toHaveBeenCalled()
        expect(request).not.toHaveBeenCalled()
        expect(setPluginDetailActionError).toHaveBeenCalledWith(
          expect.objectContaining({ source: 'auth-health' })
        )
      }
    } finally {
      request.mockResolvedValue({ status: 'ok' })
      view.unmount()
      leave()
    }
  }
)
