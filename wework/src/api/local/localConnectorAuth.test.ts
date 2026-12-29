// @vitest-environment jsdom

import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { TFunction } from 'i18next'
import { createLocalConnectorAuthRecoverySource } from '@/features/plugins/localConnectorAuthRecoverySource'
import { GITHUB_CLI_TARGET, githubVerificationUrl } from './githubCli'
import {
  clearLocalConnectorAuthHealthCache,
  deviceAuthTarget,
  isLocalBrowserConnector,
  isLocalConnector,
  isLocalConnectorAuthBusy,
  isLocalQrConnector,
  localConnectorAuthHealth,
  localConnectorAuthDisplayState,
  localConnectorAuthPoll,
  localConnectorAuthStart,
  localConnectorAuthLogout,
  LocalConnectorAuthLogoutError,
  localQrManageActionFromHealth,
  pluginDetailAuthState,
  pluginLocalConnectorAuthTarget,
} from './localConnectorAuth'
import { LOCAL_CONNECTOR_AUTH_CHANGED_EVENT } from './localConnectorAuthEvents'

const mocks = vi.hoisted(() => ({
  ensureLocalExecutorStarted: vi.fn(),
  requestLocalExecutor: vi.fn(),
}))

vi.mock('@/desktop/localExecutor', () => ({
  ensureLocalExecutorStarted: () => mocks.ensureLocalExecutorStarted(),
  requestLocalExecutor: (...args: unknown[]) => mocks.requestLocalExecutor(...args),
}))

describe('pluginLocalConnectorAuthTarget', () => {
  test('shares the canonical CLI target only for the official GitHub connector', () => {
    const connector = { slug: 'github', authPolicy: 'on_use' as const }
    expect(pluginLocalConnectorAuthTarget('GitHub', 'openai-curated-remote', connector)).toEqual(
      GITHUB_CLI_TARGET
    )
    expect(pluginLocalConnectorAuthTarget('github', 'wework', connector)).toBeNull()
    expect(
      pluginLocalConnectorAuthTarget('figma', 'openai-curated-remote', { slug: 'figma' })
    ).toBeNull()
    const local = { slug: 'wiki', localAuth: GITHUB_CLI_TARGET.localAuth }
    expect(pluginLocalConnectorAuthTarget('wiki', 'wework', local)).toEqual({
      pluginKey: 'wiki',
      connectorSlug: 'wiki',
      localAuth: local.localAuth,
      purpose: 'local',
      actionScope: 'local',
    })
  })

  test('retains actionable executor logout errors', () => {
    expect(
      new LocalConnectorAuthLogoutError({ status: 'error', errorCode: 'gh_logout_env_token' })
        .errorCode
    ).toBe('gh_logout_env_token')
  })

  test('recognizes exhausted Native contention across login and logout responses', () => {
    const code = 'plugin_auth_busy_retry_later'
    expect(isLocalConnectorAuthBusy(code)).toBe(true)
    expect(isLocalConnectorAuthBusy(Object.assign(new Error('IPC error'), { code }))).toBe(true)
    expect(
      isLocalConnectorAuthBusy(
        new LocalConnectorAuthLogoutError({ status: 'error', errorCode: code })
      )
    ).toBe(true)
    expect(isLocalConnectorAuthBusy(new Error('plugin_write_busy'))).toBe(false)
  })
})

describe('localQrManageActionFromHealth', () => {
  test('returns logout when session is healthy', () => {
    expect(localQrManageActionFromHealth({ status: 'ok' })).toBe('logout')
  })

  test('returns login when session needs authorization', () => {
    expect(localQrManageActionFromHealth({ status: 'need_login' })).toBe('login')
    expect(localQrManageActionFromHealth({ status: 'need_scan' })).toBe('login')
    expect(localQrManageActionFromHealth({ status: 'waiting_scan' })).toBe('wait')
    expect(localQrManageActionFromHealth({ status: 'error' })).toBe('retry')
    expect(localQrManageActionFromHealth(null)).toBe('retry')
    expect(localQrManageActionFromHealth(undefined)).toBe('retry')
  })

  test('does not interpret recovery or an uncertain probe as a missing local login', () => {
    expect(
      localQrManageActionFromHealth({ status: 'need_login', managedState: 'recovering' })
    ).toBe('wait')
    expect(
      localQrManageActionFromHealth({ status: 'need_login', probeOutcome: 'retryable_failure' })
    ).toBe('retry')
    expect(localQrManageActionFromHealth({ status: 'need_login', managedState: 'disabled' })).toBe(
      'disabled'
    )
    const disabled = {
      status: 'need_login',
      managedState: 'disabled',
      reasonCode: 'plugin_auth_sync_disabled',
      localAvailable: true,
    } as const
    expect(localConnectorAuthDisplayState(disabled)).toBe('local_only')
    expect(localConnectorAuthDisplayState({ ...disabled, localAvailable: false })).toBe('disabled')
    expect(
      localConnectorAuthDisplayState({ ...disabled, reasonCode: 'plugin_auth_disconnected' })
    ).toBe('disabled')
    expect(
      localConnectorAuthDisplayState({
        status: 'need_login',
        localAvailable: true,
        managedState: 'needs_auth',
        probeOutcome: 'reauth_required',
      })
    ).toBe('local_only')
  })
})

describe('pluginDetailAuthState', () => {
  const target = {
    pluginKey: 'gitlab',
    connectorSlug: 'gitlab',
    purpose: 'managed_recovery' as const,
    localAuth: {
      health: ['health'],
      start: ['login'],
      poll: [],
      managedRecovery: { sourceDirectoryEnvironment: 'GLAB_CONFIG_DIR' },
    },
  }

  test('uses device login only when the action has no managed account target', () => {
    expect(deviceAuthTarget(target)).toMatchObject({
      purpose: 'local_with_sync',
      preferLocalLogin: true,
    })
    for (const binding of [{ accountId: 'alice' }, { connectionId: 'site' }]) {
      const recovery = { ...target, ...binding }
      expect(deviceAuthTarget(recovery)).toEqual(recovery)
    }
  })

  test('keeps logout available across failed enrollment, recovery and a failed cloud probe', () => {
    const health = {
      status: 'need_login',
      managedState: 'needs_auth',
      localAvailable: true,
      probeOutcome: 'reauth_required',
    } as const
    expect(localConnectorAuthDisplayState(health)).toBe('local_only')
    expect(pluginDetailAuthState(health, target)).toBe('connected')
    expect(pluginDetailAuthState({ ...health, localAvailable: false }, target)).toBe('disconnected')
    const recovery = { status: 'recovering', managedState: 'recovering' } as const
    expect(pluginDetailAuthState(recovery, target)).toBe('pending')
    expect(pluginDetailAuthState({ ...recovery, localAvailable: true }, target)).toBe('connected')
    const unavailable = {
      status: 'error',
      managedState: 'unavailable',
      probeOutcome: 'retryable_failure',
      localAvailable: true,
    } as const
    expect(pluginDetailAuthState(unavailable, target)).toBe('connected')
    expect(pluginDetailAuthState(unavailable, target, 'disabled')).toBeNull()
    expect(
      pluginDetailAuthState(
        { ...unavailable, reasonCode: 'plugin_auth_account_selection_required' },
        target
      )
    ).toBeNull()
  })

  test('keeps an independent CLI profile from undoing explicit logout until a new login', () => {
    const disabled = {
      status: 'need_login',
      managedState: 'disabled',
      reasonCode: 'plugin_auth_sync_disabled',
      localAvailable: true,
    } as const
    expect(pluginDetailAuthState(disabled, target)).toBe('disabled')
    expect(pluginDetailAuthState({ ...disabled, localSyncPending: true }, target)).toBe('connected')
    expect(
      pluginDetailAuthState({ ...disabled, reasonCode: 'plugin_auth_disconnected' }, target)
    ).toBe('connected')
    expect(
      pluginDetailAuthState({ ...disabled, reasonCode: 'plugin_auth_device_not_granted' }, target)
    ).toBe('disabled')
  })
})

describe('localConnectorAuthHealth cache', () => {
  beforeEach(() => {
    clearLocalConnectorAuthHealthCache()
    mocks.ensureLocalExecutorStarted.mockReset()
    mocks.requestLocalExecutor.mockReset()
    mocks.ensureLocalExecutorStarted.mockResolvedValue({ deviceId: 'local-device' })
    mocks.requestLocalExecutor.mockResolvedValue({ status: 'ok' })
  })

  test('a committed ordinary reply invalidates a login before the old subscription cleanup', async () => {
    const recovery = createLocalConnectorAuthRecoverySource()
    const onResumeSend = vi.fn()
    const observe = (content: string) =>
      recovery.observe({
        messages: [{ id: 'reply', role: 'assistant', status: 'done', content, createdAt: '' }],
        onResumeSend,
        t: vi.fn() as unknown as TFunction,
      })
    const login = observe('need_login\nconnectorSlug=account')
    const unsubscribe = login.subscribe(vi.fn())
    await Promise.resolve()
    const card = login.getSnapshot()
    expect(card?.cloud?.slug).toBe('account')

    const ordinary = observe('Read complete')
    expect(login.getSnapshot()).toBe(card)
    unsubscribe()
    const stop = ordinary.subscribe(vi.fn())
    expect(login.getSnapshot()).toBeNull()
    await recovery.completePending(card)
    expect(onResumeSend).not.toHaveBeenCalled()
    expect(ordinary.getSnapshot()).toBeNull()
    stop()
  })

  test('checks an unknown rejection against current policy once and honors cancellation', async () => {
    const target = {
      pluginKey: 'gitlab-intra',
      connectorSlug: 'gitlab-intra',
      marketplaceId: 'wegent',
      purpose: 'managed_recovery' as const,
    }
    await localConnectorAuthHealth(target)
    mocks.requestLocalExecutor.mockResolvedValueOnce({
      status: 'need_login',
      managedState: 'needs_auth',
      actionScope: 'managed',
      probeOutcome: 'reauth_required',
      reasonCode: 'a_future_reason',
    })
    const recovery = createLocalConnectorAuthRecoverySource()
    const onResumeSend = vi.fn()
    const view = recovery.observe({
      messages: [
        {
          id: 'reply',
          role: 'assistant',
          status: 'done',
          createdAt: '2026-12-25T00:00:00.000Z',
          content: 'Tool failed.',
          connectorAuth: {
            code: 'connector_auth_required',
            pluginKey: target.pluginKey,
            connectorSlug: target.connectorSlug,
            marketplaceId: target.marketplaceId,
          },
        },
      ],
      t: vi.fn() as unknown as TFunction,
      onResumeSend,
    })
    const unsubscribe = view.subscribe(vi.fn())
    await vi.waitFor(() =>
      expect(view.getSnapshot()?.target).toEqual({ ...target, actionScope: 'managed' })
    )
    const stale = view.getSnapshot()
    recovery.clearPending()
    await recovery.completePending(stale)
    const unsubscribeAgain = view.subscribe(vi.fn())
    expect(view.getSnapshot()).toBeNull()
    expect(onResumeSend).not.toHaveBeenCalled()
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(2)
    unsubscribeAgain()
    unsubscribe()
  })

  test.each(['disabled', 'syncing', 'deferred'])(
    'finds one actionable account when the first is %s',
    async scenario => {
      const syncing = {
        status: 'need_login',
        managedState: 'needs_auth',
        probeOutcome: 'reauth_required',
        localSyncPending: true,
      }
      const disabled = { status: 'need_login', managedState: 'disabled', probeOutcome: 'confirmed' }
      mocks.requestLocalExecutor.mockImplementationOnce(async (_method, body) => {
        if (scenario === 'disabled') return disabled
        if (body.chatSyncWaitMs !== 0) return new Promise(() => {})
        return syncing
      })
      if (scenario === 'deferred') mocks.requestLocalExecutor.mockResolvedValueOnce(disabled)
      mocks.requestLocalExecutor.mockResolvedValueOnce({
        status: 'need_login',
        managedState: 'needs_auth',
        actionScope: 'managed',
        probeOutcome: 'reauth_required',
        accountId: 'A',
        connectionId: 'connection-A',
      })
      const target = (connectorSlug: string) => ({
        code: 'connector_auth_required' as const,
        marketplaceId: 'wegent',
        pluginKey: 'example',
        connectorSlug,
      })
      const recovery = createLocalConnectorAuthRecoverySource()
      const onResumeSend = vi.fn()
      const view = recovery.observe({
        messages: [
          {
            id: 'multiple',
            role: 'assistant',
            status: 'done',
            content: '',
            createdAt: '',
            connectorAuth: {
              ...target('first'),
              alternatives: [
                { ...target('second'), sdkRejection: 'b'.repeat(43) },
                ...(scenario === 'deferred' ? [] : [target('third')]),
              ],
            },
          },
        ],
        t: vi.fn() as unknown as TFunction,
        onResumeSend,
      })
      const unsubscribe = view.subscribe(() => {})
      await vi.waitFor(() =>
        expect(view.getSnapshot()?.target).toMatchObject({
          connectorSlug: scenario === 'deferred' ? 'first' : 'second',
          accountId: 'A',
          connectionId: 'connection-A',
        })
      )
      expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(scenario === 'deferred' ? 3 : 2)
      if (scenario === 'deferred')
        expect(mocks.requestLocalExecutor.mock.calls[2][1].chatSyncWaitMs).toBeGreaterThan(0)
      const pending = view.getSnapshot()
      await recovery.completePending(pending)
      await recovery.completePending(pending)
      expect(onResumeSend).toHaveBeenCalledTimes(1)
      unsubscribe()
    }
  )

  test('reuses a recent ok health probe without calling the executor again', async () => {
    const target = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' }
    await expect(localConnectorAuthHealth(target)).resolves.toEqual({ status: 'ok' })
    await expect(localConnectorAuthHealth(target)).resolves.toEqual({ status: 'ok' })
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(1)
  })

  test('coalesces a pending target check and retains its full authoritative projection', async () => {
    const target = { pluginKey: 'gitlab-intra', connectorSlug: 'gitlab-intra' }
    const result = {
      status: 'ok' as const,
      localAvailable: false,
      managedState: 'ready' as const,
      actionScope: 'managed' as const,
      accountId: 'fixture:1',
      credentialExpiresAt: Math.floor(Date.now() / 1000) + 3600,
    }
    mocks.requestLocalExecutor.mockResolvedValueOnce(result)
    const first = localConnectorAuthHealth(target)
    const second = localConnectorAuthHealth(target)
    await expect(first).resolves.toEqual(result)
    await expect(second).resolves.toEqual(result)
    await expect(localConnectorAuthHealth(target)).resolves.toEqual(result)
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(1)
  })

  test('keeps local and managed checks for the same connector separate', async () => {
    const target = { pluginKey: 'gitlab-intra', connectorSlug: 'gitlab-intra' }
    await localConnectorAuthHealth(target)
    const managed = { ...target, purpose: 'managed_recovery', actionScope: 'managed' } as const
    const local = { status: 'ok', actionScope: 'local', localAvailable: true }
    mocks.requestLocalExecutor.mockResolvedValueOnce(local)
    await expect(localConnectorAuthHealth({ ...managed, preferLocalLogin: true })).resolves.toEqual(
      local
    )
    const pending = { ...local, localSyncPending: true }
    mocks.requestLocalExecutor.mockResolvedValueOnce(pending)
    await expect(localConnectorAuthHealth(managed)).resolves.toEqual(pending)
    mocks.requestLocalExecutor.mockResolvedValueOnce({
      status: 'need_login',
      managedState: 'needs_auth',
    })
    await expect(localConnectorAuthHealth(managed)).resolves.toMatchObject({ status: 'need_login' })
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(4)
    const device = deviceAuthTarget(managed)
    mocks.requestLocalExecutor.mockResolvedValueOnce(local)
    const first = localConnectorAuthHealth(device)
    expect(localConnectorAuthHealth(device)).toBe(first)
    await expect(first).resolves.toEqual(local)
    const transferred = { status: 'ok', actionScope: 'managed', connectionId: 'mail' }
    mocks.requestLocalExecutor.mockResolvedValueOnce(transferred)
    await expect(localConnectorAuthHealth(device)).resolves.toEqual(transferred)
  })

  test('expires a managed success before the provider refresh window', async () => {
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const target = { pluginKey: 'gitlab-intra', connectorSlug: 'gitlab-intra' }
    try {
      mocks.requestLocalExecutor.mockResolvedValueOnce({
        status: 'ok',
        managedState: 'ready',
        credentialExpiresAt: (now + 31_000) / 1000,
      })
      await localConnectorAuthHealth(target)
      clock.mockReturnValue(now + 1001)
      mocks.requestLocalExecutor.mockResolvedValueOnce({
        status: 'refresh_required',
        managedState: 'refresh_required',
      })
      await expect(localConnectorAuthHealth(target)).resolves.toMatchObject({
        status: 'refresh_required',
      })
      expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })

  test('bypasses a cached result while waiting for a fresh local installation', async () => {
    const target = { pluginKey: 'dingtalk', connectorSlug: 'dingtalk' }
    await localConnectorAuthHealth(target)
    await localConnectorAuthHealth(target, { bypassCache: true })

    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(2)
  })

  test('only explicit plugin use requests runtime preparation and bypasses passive cached health', async () => {
    const target = { pluginKey: 'wiki', connectorSlug: 'wiki' }
    await localConnectorAuthHealth(target)
    expect(mocks.requestLocalExecutor.mock.calls[0][1]).not.toHaveProperty('prepareRuntime')
    await localConnectorAuthHealth(target, { prepareRuntime: true })
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(2)
    expect(mocks.requestLocalExecutor.mock.calls[1][1]).toMatchObject({ prepareRuntime: true })
  })

  test.each([false, true])(
    'preserves the instance binding with runtime preparation=%s',
    async prepareRuntime => {
      const target = {
        pluginKey: 'gitlab',
        connectorSlug: `wework-gitlab-cli-${'a'.repeat(64)}`,
        instance: 'https://gitlab.example.test',
      }
      await localConnectorAuthHealth(target, { bypassCache: true, prepareRuntime })
      expect(mocks.requestLocalExecutor).toHaveBeenCalledWith(
        'runtime.local_connector_auth.health',
        {
          pluginKey: target.pluginKey,
          connectorSlug: target.connectorSlug,
          instance: target.instance,
          pluginRoot: undefined,
          sessionId: undefined,
          ...(prepareRuntime ? { prepareRuntime: true } : {}),
        }
      )
    }
  )

  test.each([
    ['Python', ['scripts/auth.py', 'login']],
    ['shell', ['scripts/local-auth.sh', 'login']],
    ['PowerShell', ['scripts/local-auth.ps1', 'login']],
    ['native', ['bin/local-auth', 'login']],
  ])('delegates %s runtime readiness to the executor', async (_name, start) => {
    const target = {
      pluginKey: 'native-connector',
      connectorSlug: 'native-connector',
      localAuth: {
        kind: 'browser_oauth' as const,
        health: [start[0], 'health'],
        start,
        poll: [],
      },
    }

    await localConnectorAuthStart(target)

    expect(mocks.ensureLocalExecutorStarted).toHaveBeenCalledOnce()
    expect(mocks.requestLocalExecutor).toHaveBeenCalledWith('runtime.local_connector_auth.start', {
      pluginKey: target.pluginKey,
      connectorSlug: target.connectorSlug,
      pluginRoot: undefined,
      sessionId: undefined,
    })
  })

  test('propagates runtime preparation failure from the executor', async () => {
    mocks.requestLocalExecutor.mockRejectedValueOnce(new Error('python_runtime_unavailable'))
    await expect(
      localConnectorAuthStart({ pluginKey: 'wiki', connectorSlug: 'wiki' })
    ).rejects.toThrow('python_runtime_unavailable')
  })

  test('keeps a same-name connector scoped to its market for auth and health', async () => {
    const connector = { slug: 'wiki', localAuth: GITHUB_CLI_TARGET.localAuth }
    const first = pluginLocalConnectorAuthTarget('wiki', 'market-a', connector)!
    const second = pluginLocalConnectorAuthTarget('wiki', 'market-b', connector)!

    await localConnectorAuthHealth(first)
    mocks.requestLocalExecutor.mockResolvedValueOnce({ status: 'need_login' })
    await expect(localConnectorAuthHealth(second)).resolves.toEqual({ status: 'need_login' })
    await localConnectorAuthStart(second)
    expect(mocks.requestLocalExecutor).toHaveBeenLastCalledWith(
      'runtime.local_connector_auth.start',
      expect.objectContaining({ marketplaceId: 'market-b', pluginKey: 'wiki' })
    )
  })

  test('gh login is owned by the CLI, so every health check reads the actual executor state', async () => {
    await expect(localConnectorAuthHealth(GITHUB_CLI_TARGET)).resolves.toEqual({ status: 'ok' })
    mocks.requestLocalExecutor.mockResolvedValueOnce({ status: 'need_login' })
    await expect(localConnectorAuthHealth(GITHUB_CLI_TARGET)).resolves.toEqual({
      status: 'need_login',
    })
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(2)
  })

  test('notifies active views after login and logout, without notifying on health or pending authorization', async () => {
    const listener = vi.fn()
    window.addEventListener(LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, listener)
    try {
      await localConnectorAuthHealth(GITHUB_CLI_TARGET)
      expect(listener).not.toHaveBeenCalled()
      mocks.requestLocalExecutor.mockResolvedValueOnce({ status: 'waiting_browser' })
      await localConnectorAuthStart(GITHUB_CLI_TARGET)
      expect(listener).not.toHaveBeenCalled()
      await localConnectorAuthPoll(GITHUB_CLI_TARGET, 'session')
      expect(listener).toHaveBeenCalledTimes(1)
      await localConnectorAuthLogout(GITHUB_CLI_TARGET)
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      window.removeEventListener(LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, listener)
    }
  })

  test.each([undefined, null])(
    'rejects an empty logout result (%s) without notifying views',
    async result => {
      const listener = vi.fn()
      window.addEventListener(LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, listener)
      mocks.requestLocalExecutor.mockResolvedValueOnce(result)
      try {
        await expect(localConnectorAuthLogout(GITHUB_CLI_TARGET)).rejects.toMatchObject({
          name: 'LocalConnectorAuthLogoutError',
          message: 'local_auth_logout_failed',
          accountRevoked: false,
        })
        expect(listener).not.toHaveBeenCalled()
      } finally {
        window.removeEventListener(LOCAL_CONNECTOR_AUTH_CHANGED_EVENT, listener)
      }
    }
  )

  test('rejects an unsuccessful logout rather than reporting a disconnected session', async () => {
    mocks.requestLocalExecutor.mockResolvedValue({ status: 'error', hint: 'synthetic-secret' })
    await expect(
      localConnectorAuthLogout({ pluginKey: 'weibo-api-wiki', connectorSlug: 'weibo-wiki' })
    ).rejects.toMatchObject({ name: 'LocalConnectorAuthLogoutError', accountRevoked: false })
  })

  test('preserves a confirmed revocation when local cleanup fails', async () => {
    mocks.requestLocalExecutor.mockResolvedValue({ status: 'error', accountRevoked: true })
    await expect(
      localConnectorAuthLogout({ pluginKey: 'weibo-api-wiki', connectorSlug: 'weibo-wiki' })
    ).rejects.toMatchObject({ name: 'LocalConnectorAuthLogoutError', accountRevoked: true })
    expect(new LocalConnectorAuthLogoutError({ status: 'error' }).message).toBe(
      'local_auth_logout_failed'
    )
  })

  test('invalidates cached health even if account revocation fails', async () => {
    const target = { pluginKey: 'weibo-api-wiki', connectorSlug: 'weibo-wiki' }
    await localConnectorAuthHealth(target)
    mocks.requestLocalExecutor.mockRejectedValueOnce(new Error('plugin_auth_not_supported'))
    await expect(localConnectorAuthLogout(target)).rejects.toThrow('plugin_auth_not_supported')
    await localConnectorAuthHealth(target)
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(3)
  })

  test('does not restore stale healthy state after logout', async () => {
    const target = { pluginKey: 'weibo-api-wiki', connectorSlug: 'weibo-wiki' }
    let resolveHealth: (value: { status: 'ok' }) => void = () => undefined
    mocks.requestLocalExecutor.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveHealth = resolve
        })
    )

    const staleHealth = localConnectorAuthHealth(target)
    await vi.waitFor(() => expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(1))
    mocks.requestLocalExecutor.mockResolvedValueOnce({ status: 'ok' })
    await localConnectorAuthLogout(target)
    resolveHealth({ status: 'ok' })
    await expect(staleHealth).resolves.toMatchObject({
      status: 'error',
      reasonCode: 'plugin_auth_owner_changed',
    })

    mocks.requestLocalExecutor.mockResolvedValueOnce({ status: 'need_login' })
    await expect(localConnectorAuthHealth(target)).resolves.toEqual({ status: 'need_login' })
    expect(mocks.requestLocalExecutor).toHaveBeenCalledTimes(3)
  })
})

describe('local connector kinds', () => {
  test('gh authorization accepts only known HTTPS GitHub endpoints on the standard port', () => {
    expect(githubVerificationUrl('https://github.com/login/device', 'ABCD-1234')).toBe(
      'https://github.com/login/device'
    )
    for (const address of [
      'http://github.com/login/device',
      'https://github.com:8443/login/device',
      'https://user@github.com/login/device',
      'https://github.com.evil/login/device',
      'https://github.com/settings/tokens',
      'invalid',
    ])
      expect(githubVerificationUrl(address, 'ABCD-1234')).toBeNull()
  })
  test('requires a valid code only for device authorization', () => {
    expect(githubVerificationUrl('https://github.com/login/device')).toBeNull()
    expect(githubVerificationUrl('https://github.com/login/device', 'SECRET')).toBeNull()
    expect(
      githubVerificationUrl('https://github.com/login/oauth/authorize?client_id=fixture')
    ).toBe('https://github.com/login/oauth/authorize?client_id=fixture')
  })
  test('distinguishes browser and QR authentication', () => {
    const browser = {
      localAuth: {
        kind: 'browser_oauth' as const,
        health: ['health'],
        start: ['login'],
        poll: [],
      },
    }
    const qr = {
      localAuth: {
        kind: 'local_qr' as const,
        health: ['health'],
        start: ['start'],
        poll: ['poll'],
      },
    }
    expect(isLocalConnector(browser)).toBe(true)
    expect(isLocalBrowserConnector(browser)).toBe(true)
    expect(isLocalQrConnector(browser)).toBe(false)
    expect(isLocalConnector(qr)).toBe(true)
    expect(isLocalQrConnector(qr)).toBe(true)
  })
})
