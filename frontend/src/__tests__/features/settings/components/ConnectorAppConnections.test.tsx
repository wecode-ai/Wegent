// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

import { adminApis } from '@/apis/admin'
import { removeToken } from '@/apis/user'
import ConnectorAppConnections from '@/features/settings/components/ConnectorAppConnections'
import { CONNECTOR_AUTHORIZATION_CHANGED_EVENT } from '@/features/settings/connectorOAuth'

const mockToast = jest.fn()
const mockT = (key: string) => key

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockT }),
}))

jest.mock('@/apis/admin', () => ({
  adminApis: {
    getUserConnectorApps: jest.fn(),
    saveConnectorCredentials: jest.fn(),
    createConnectorOAuthSession: jest.fn(),
    pollConnectorOAuthSession: jest.fn(),
    disconnectConnectorApp: jest.fn(),
    refreshConnectorApp: jest.fn(),
  },
}))

const mockedAdminApis = adminApis as jest.Mocked<typeof adminApis>

const baseApp = {
  id: 1,
  slug: 'dingtalk-mcp-generic',
  name: 'DingTalk MCP Generic',
  description: 'DingTalk docs',
  icon_url: null,
  auth_type: 'oauth2' as const,
  tool_loading_mode: 'static' as const,
}

const credentialApp = {
  ...baseApp,
  slug: 'private-app',
  auth_type: 'bearer' as const,
  credential_revision: 'v1',
  credential_fields: [
    { key: 'tenant', label: 'Tenant', secret: false },
    { key: 'key', label: 'Key', secret: true },
  ],
  connection: { status: 'disconnected' as const },
}

function fillCredentials() {
  fireEvent.change(screen.getByLabelText('Tenant'), { target: { value: 'example' } })
  fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'test-value' } })
}

describe('ConnectorAppConnections', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedAdminApis.getUserConnectorApps.mockReset()
  })

  it('never echoes stored fields or a failed replacement and completely discards a canceled form', async () => {
    const connected = { status: 'connected' as const, last_error: 'sensitive upstream detail' }
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([credentialApp])
      .mockResolvedValueOnce([{ ...credentialApp, connection: connected }])
    mockedAdminApis.saveConnectorCredentials
      .mockResolvedValueOnce(connected)
      .mockRejectedValueOnce(new Error('sensitive validation detail'))
    render(<ConnectorAppConnections />)
    const edit = await screen.findByTestId('edit-connector-credentials-private-app')
    fireEvent.click(edit)
    fillCredentials()
    fireEvent.click(screen.getByTestId('save-connector-credentials'))
    await waitFor(() =>
      expect(edit).toHaveTextContent('common:integrations.connector_apps.credentials.replace')
    )
    expect(mockedAdminApis.saveConnectorCredentials).toHaveBeenCalledWith(
      credentialApp.slug,
      { tenant: 'example', key: 'test-value' },
      'v1'
    )
    expect(screen.queryByText(/sensitive/)).not.toBeInTheDocument()
    fireEvent.click(edit)
    expect(screen.getByLabelText('Tenant')).toHaveValue('')
    expect(screen.getByLabelText('Key')).toHaveAttribute('type', 'password')
    fillCredentials()
    fireEvent.click(screen.getByTestId('save-connector-credentials'))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'common:integrations.connector_apps.credentials.save_failed'
    )
    expect(screen.queryByText(/sensitive/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Key')).toHaveValue('')
    fillCredentials()
    fireEvent.click(screen.getByTestId('cancel-connector-credentials'))
    fireEvent.click(edit)
    expect(screen.getByLabelText('Key')).toHaveValue('')
  })

  it('drops stale credential forms after a profile revision or account change', async () => {
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([credentialApp])
      .mockResolvedValueOnce([{ ...credentialApp, credential_revision: 'v2' }])
      .mockResolvedValueOnce([])
    const { unmount } = render(<ConnectorAppConnections />)
    try {
      fireEvent.click(await screen.findByTestId('edit-connector-credentials-private-app'))
      fireEvent.change(screen.getByLabelText('Key'), { target: { value: 'test-value' } })
      act(() => window.dispatchEvent(new Event(CONNECTOR_AUTHORIZATION_CHANGED_EVENT)))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      fireEvent.click(screen.getByTestId('edit-connector-credentials-private-app'))
      expect(screen.getByLabelText('Key')).toHaveValue('')
      fillCredentials()
      // The token has changed in another tab but the storage event has not arrived yet.
      localStorage.setItem('auth_token', 'new-session')
      fireEvent.click(screen.getByTestId('save-connector-credentials'))
      expect(mockedAdminApis.saveConnectorCredentials).not.toHaveBeenCalled()
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' })))
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(
        await screen.findByText('common:integrations.connector_apps.empty')
      ).toBeInTheDocument()
    } finally {
      unmount()
      removeToken()
    }
  })

  it.each(['save', 'disconnect'])(
    'reloads a reopened catalog when a late %s completes',
    async action => {
      let finish!: () => void
      const pending = new Promise<void>(resolve => {
        finish = resolve
      })
      const connected = { ...credentialApp, connection: { status: 'connected' as const } }
      const saving = action === 'save'
      mockedAdminApis.getUserConnectorApps.mockResolvedValue([saving ? credentialApp : connected])
      const { unmount } = render(<ConnectorAppConnections />)
      if (saving) {
        mockedAdminApis.saveConnectorCredentials.mockImplementationOnce(async () => {
          await pending
          return connected.connection
        })
        fireEvent.click(await screen.findByTestId('edit-connector-credentials-private-app'))
        fillCredentials()
        fireEvent.click(screen.getByTestId('save-connector-credentials'))
      } else {
        mockedAdminApis.disconnectConnectorApp.mockReturnValueOnce(pending)
        fireEvent.click(await screen.findByTestId('disconnect-connector-app-private-app'))
        fireEvent.click(await screen.findByTestId('confirm-disconnect-connector'))
      }
      unmount()
      render(<ConnectorAppConnections />)
      const edit = await screen.findByTestId('edit-connector-credentials-private-app')
      const label = (connected: boolean) =>
        'common:integrations.connector_apps.credentials.' + (connected ? 'replace' : 'add')
      expect(edit).toHaveTextContent(label(!saving))
      mockedAdminApis.getUserConnectorApps.mockResolvedValue([saving ? connected : credentialApp])
      await act(async () => finish())
      await waitFor(() => expect(edit).toHaveTextContent(label(saving)))
      expect(mockToast).not.toHaveBeenCalled()
    }
  )

  it('reports initial catalog failure locally instead of an empty result and retries', async () => {
    mockedAdminApis.getUserConnectorApps
      .mockRejectedValueOnce(new Error('Catalog unavailable'))
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'connected' } }])
    render(<ConnectorAppConnections />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalog unavailable')
    expect(screen.queryByText('common:integrations.connector_apps.empty')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('retry-connector-app-catalog'))
    expect(await screen.findByText(baseApp.name)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(mockedAdminApis.getUserConnectorApps).toHaveBeenCalledTimes(2)
  })

  it('keeps valid cards visible while refreshing and after a same-scope failure', async () => {
    let rejectRefresh!: (error: Error) => void
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'connected' } }])
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectRefresh = reject
          })
      )
    render(<ConnectorAppConnections />)
    await screen.findByText(baseApp.name)
    act(() => window.dispatchEvent(new Event(CONNECTOR_AUTHORIZATION_CHANGED_EVENT)))
    expect(screen.getByText(baseApp.name)).toBeInTheDocument()
    await act(async () => rejectRefresh(new Error('Refresh unavailable')))
    expect(screen.getByText(baseApp.name)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('Refresh unavailable')
  })

  it.each(['success', 'failure'])(
    'ignores an older catalog %s after the newest refresh',
    async outcome => {
      let resolveOld!: (apps: Awaited<ReturnType<typeof adminApis.getUserConnectorApps>>) => void
      let rejectOld!: (error: Error) => void
      mockedAdminApis.getUserConnectorApps
        .mockImplementationOnce(
          () =>
            new Promise((resolve, reject) => {
              resolveOld = resolve
              rejectOld = reject
            })
        )
        .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'connected' } }])
      render(<ConnectorAppConnections />)
      act(() => window.dispatchEvent(new Event(CONNECTOR_AUTHORIZATION_CHANGED_EVENT)))
      await screen.findByTestId(`disconnect-connector-app-${baseApp.slug}`)
      await act(async () => {
        if (outcome === 'success') {
          resolveOld([{ ...baseApp, connection: { status: 'disconnected' } }])
        } else {
          rejectOld(new Error('Obsolete catalog failure'))
        }
      })
      expect(screen.getByTestId(`disconnect-connector-app-${baseApp.slug}`)).toBeInTheDocument()
      expect(
        screen.queryByTestId(`authorize-connector-app-${baseApp.slug}`)
      ).not.toBeInTheDocument()
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    }
  )

  it('shows an authorize button for a disconnected OAuth app', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      { ...baseApp, connection: { status: 'disconnected' } },
    ])

    render(<ConnectorAppConnections />)

    expect(
      await screen.findByTestId('authorize-connector-app-dingtalk-mcp-generic')
    ).toBeInTheDocument()
    expect(screen.getByText('common:integrations.connector_apps.status.disconnected'))
  })

  it('filters apps by name, slug, or keyword', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      {
        ...baseApp,
        id: 1,
        slug: 'dingtalk_docs',
        name: '钉钉文档',
        description: '',
        keywords: ['文档'],
        connection: { status: 'disconnected' },
      },
      {
        ...baseApp,
        id: 2,
        slug: 'design-collab',
        name: 'Design Collab',
        description: '',
        keywords: ['figma'],
        connection: { status: 'connected' },
      },
    ])

    render(<ConnectorAppConnections />)

    await screen.findByText('钉钉文档')
    const search = screen.getByTestId('search-connector-app-connections')

    fireEvent.change(search, { target: { value: 'figma' } })
    expect(screen.getByText('Design Collab')).toBeInTheDocument()
    expect(screen.queryByText('钉钉文档')).not.toBeInTheDocument()

    fireEvent.change(search, { target: { value: 'nothing-matches' } })
    expect(screen.getByTestId('connector-app-connections-search-empty')).toBeInTheDocument()
  })

  it('lists authorized apps before apps that still need authorization', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      {
        ...baseApp,
        id: 1,
        slug: 'pending-one',
        name: 'Pending One',
        connection: { status: 'disconnected' },
      },
      {
        ...baseApp,
        id: 2,
        slug: 'connected-one',
        name: 'Connected One',
        connection: { status: 'connected' },
      },
      {
        ...baseApp,
        id: 3,
        slug: 'expired-one',
        name: 'Expired One',
        connection: { status: 'expired' },
      },
    ])

    render(<ConnectorAppConnections />)

    await screen.findByText('Connected One')
    const rendered = screen
      .getAllByTestId(/^connector-app-connection-/)
      .map(node => node.getAttribute('data-testid'))

    expect(rendered).toEqual([
      'connector-app-connection-connected-one',
      'connector-app-connection-pending-one',
      'connector-app-connection-expired-one',
    ])
  })

  it('always lists the four built-in DingTalk apps first', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      {
        ...baseApp,
        id: 10,
        slug: 'connected-other',
        name: 'Connected Other',
        connection: { status: 'connected' },
      },
      {
        ...baseApp,
        id: 11,
        slug: 'dingtalk_wiki',
        name: 'DingTalk Wiki',
        connection: { status: 'expired' },
      },
      {
        ...baseApp,
        id: 12,
        slug: 'dingtalk_docs',
        name: 'DingTalk Docs',
        connection: { status: 'disconnected' },
      },
      {
        ...baseApp,
        id: 13,
        slug: 'dingtalk_aitable',
        name: 'DingTalk AI Table',
        connection: { status: 'connected' },
      },
      {
        ...baseApp,
        id: 14,
        slug: 'dingtalk_sheet',
        name: 'DingTalk Sheet',
        connection: { status: 'disconnected' },
      },
      {
        ...baseApp,
        id: 15,
        slug: 'expired-other',
        name: 'Expired Other',
        connection: { status: 'expired' },
      },
    ])

    render(<ConnectorAppConnections />)

    await screen.findByText('DingTalk Docs')
    const rendered = screen
      .getAllByTestId(/^connector-app-connection-/)
      .map(node => node.getAttribute('data-testid'))

    expect(rendered).toEqual([
      'connector-app-connection-dingtalk_docs',
      'connector-app-connection-dingtalk_sheet',
      'connector-app-connection-dingtalk_aitable',
      'connector-app-connection-dingtalk_wiki',
      'connector-app-connection-connected-other',
      'connector-app-connection-expired-other',
    ])
  })

  it('hides the authorize button once connected and shows the account', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      {
        ...baseApp,
        connection: { status: 'connected', external_account_name: 'chenbo' },
      },
    ])

    render(<ConnectorAppConnections />)

    expect(await screen.findByText('DingTalk MCP Generic')).toBeInTheDocument()
    expect(
      screen.queryByTestId('authorize-connector-app-dingtalk-mcp-generic')
    ).not.toBeInTheDocument()
  })

  it('disconnects an authorized app after confirmation', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      { ...baseApp, connection: { status: 'connected' } },
    ])
    mockedAdminApis.disconnectConnectorApp.mockResolvedValue(undefined)

    render(<ConnectorAppConnections />)
    fireEvent.click(await screen.findByTestId('disconnect-connector-app-dingtalk-mcp-generic'))
    fireEvent.click(await screen.findByTestId('confirm-disconnect-connector'))

    await waitFor(() =>
      expect(mockedAdminApis.disconnectConnectorApp).toHaveBeenCalledWith('dingtalk-mcp-generic')
    )
    expect(mockToast).toHaveBeenCalledWith({
      title: 'common:integrations.connector_apps.disconnected',
    })
  })

  it('explains an upstream failure and offers a refresh', async () => {
    mockedAdminApis.getUserConnectorApps.mockResolvedValue([
      {
        ...baseApp,
        connection: { status: 'connected', last_error: 'upstream 502' },
      },
    ])
    mockedAdminApis.refreshConnectorApp.mockResolvedValue({
      status: 'connected',
      last_error: 'upstream 502',
    })

    render(<ConnectorAppConnections />)

    expect(
      await screen.findByText('common:integrations.connector_apps.upstream_error')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('retry-connector-app-dingtalk-mcp-generic'))

    await waitFor(() =>
      expect(mockedAdminApis.refreshConnectorApp).toHaveBeenCalledWith('dingtalk-mcp-generic')
    )
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        variant: 'destructive',
        title: 'common:integrations.connector_apps.refresh_failed',
        description: 'upstream 502',
      })
    )
  })

  it('returns a renewable expired app to authorized after a successful refresh', async () => {
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'expired' }, can_refresh: true }])
      .mockResolvedValueOnce([
        { ...baseApp, connection: { status: 'connected' }, can_refresh: true },
      ])
    mockedAdminApis.refreshConnectorApp.mockResolvedValue({
      status: 'connected',
      last_error: null,
    })

    render(<ConnectorAppConnections />)

    fireEvent.click(await screen.findByTestId('retry-connector-app-dingtalk-mcp-generic'))

    expect(
      await screen.findByText('common:integrations.connector_apps.status.connected')
    ).toBeInTheDocument()
    expect(screen.queryByTestId('retry-connector-app-dingtalk-mcp-generic')).not.toBeInTheDocument()
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        variant: undefined,
        title: 'common:integrations.connector_apps.refresh_succeeded',
        description: undefined,
      })
    )
  })

  it('refreshes a renewable expired grant and offers OAuth only after the provider rejects it', async () => {
    let resolveCatalog!: (apps: Awaited<ReturnType<typeof adminApis.getUserConnectorApps>>) => void
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'expired' }, can_refresh: true }])
      .mockImplementationOnce(() => new Promise(resolve => (resolveCatalog = resolve)))
    mockedAdminApis.refreshConnectorApp.mockRejectedValue(new Error('Authorization was rejected'))

    render(<ConnectorAppConnections />)

    const refresh = await screen.findByRole('button', {
      name: 'common:integrations.connector_apps.refresh',
    })
    const authorizeId = 'authorize-connector-app-dingtalk-mcp-generic'
    expect(screen.queryByTestId(authorizeId)).not.toBeInTheDocument()
    expect(
      screen.getByText('common:integrations.connector_apps.refresh_needed')
    ).toBeInTheDocument()
    const hint = screen.getByText('common:integrations.connector_apps.refresh_hint')
    expect(hint).toBeInTheDocument()

    fireEvent.click(refresh)

    await waitFor(() => expect(mockedAdminApis.getUserConnectorApps).toHaveBeenCalledTimes(2))
    expect(refresh).toBeDisabled()
    expect(screen.queryByTestId(authorizeId)).not.toBeInTheDocument()
    await act(async () => {
      resolveCatalog([{ ...baseApp, connection: { status: 'expired' }, can_refresh: false }])
    })
    expect(await screen.findByTestId(authorizeId)).toBeInTheDocument()
    expect(refresh).not.toBeInTheDocument()
    expect(hint).not.toBeInTheDocument()
    expect(mockedAdminApis.refreshConnectorApp).toHaveBeenCalledWith(baseApp.slug)
    expect(mockedAdminApis.createConnectorOAuthSession).not.toHaveBeenCalled()
  })

  it('keeps a refreshed row disabled until the latest catalog read succeeds', async () => {
    const app = { ...baseApp, connection: { status: 'expired' as const }, can_refresh: true }
    let resolveOlder!: (apps: (typeof app)[]) => void
    let rejectLatest!: (error: Error) => void
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([app])
      .mockImplementationOnce(() => new Promise(resolve => (resolveOlder = resolve)))
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectLatest = reject)))
      .mockResolvedValueOnce([{ ...app, can_refresh: false }])
    mockedAdminApis.refreshConnectorApp.mockRejectedValue(new Error('Authorization was rejected'))

    render(<ConnectorAppConnections />)

    const refresh = await screen.findByRole('button', {
      name: 'common:integrations.connector_apps.refresh',
    })
    fireEvent.click(refresh)
    await waitFor(() => expect(mockedAdminApis.getUserConnectorApps).toHaveBeenCalledTimes(2))
    act(() => window.dispatchEvent(new Event(CONNECTOR_AUTHORIZATION_CHANGED_EVENT)))
    await act(async () => resolveOlder([app]))
    expect(refresh).toBeDisabled()

    await act(async () => rejectLatest(new Error('Catalog unavailable')))
    expect(screen.getByRole('alert')).toHaveTextContent('Catalog unavailable')
    expect(refresh).toBeDisabled()

    fireEvent.click(screen.getByTestId('retry-connector-app-catalog'))
    expect(await screen.findByTestId('authorize-connector-app-dingtalk-mcp-generic')).toBeEnabled()
  })

  it('completes the OAuth flow and reloads apps', async () => {
    mockedAdminApis.getUserConnectorApps
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'disconnected' } }])
      .mockResolvedValueOnce([{ ...baseApp, connection: { status: 'connected' } }])
    mockedAdminApis.createConnectorOAuthSession.mockResolvedValue({
      session_id: 'session-1',
      poll_token: 'poll-token',
      authorize_url: 'https://oauth.example.test/authorize',
      expires_at: Math.floor(Date.now() / 1000) + 60,
      poll_interval_seconds: 0,
    })
    mockedAdminApis.pollConnectorOAuthSession.mockResolvedValue({ status: 'success' })
    const replace = jest.fn()
    const popup = { closed: false, opener: null, location: { replace } } as unknown as Window
    const openSpy = jest.spyOn(window, 'open').mockReturnValue(popup)

    render(<ConnectorAppConnections />)
    fireEvent.click(await screen.findByTestId('authorize-connector-app-dingtalk-mcp-generic'))

    await waitFor(() =>
      expect(mockedAdminApis.pollConnectorOAuthSession).toHaveBeenCalledWith(
        'session-1',
        'poll-token'
      )
    )
    await waitFor(() => expect(mockedAdminApis.getUserConnectorApps).toHaveBeenCalledTimes(2))
    expect(openSpy).toHaveBeenCalledWith('/mcp-oauth-pending.html', '_blank')
    expect(replace).toHaveBeenCalledWith('https://oauth.example.test/authorize')
    openSpy.mockRestore()
  })

  it.each(['success', 'failure'])(
    'ignores late session creation %s after leaving settings',
    async outcome => {
      let resolveSession!: (
        value: Awaited<ReturnType<typeof adminApis.createConnectorOAuthSession>>
      ) => void
      let rejectSession!: (error: Error) => void
      mockedAdminApis.getUserConnectorApps.mockResolvedValue([
        { ...baseApp, connection: { status: 'disconnected' } },
      ])
      mockedAdminApis.createConnectorOAuthSession.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            resolveSession = resolve
            rejectSession = reject
          })
      )
      const close = jest.fn()
      const replace = jest.fn()
      const popup = { closed: false, close, location: { replace } } as unknown as Window
      const openSpy = jest.spyOn(window, 'open').mockReturnValue(popup)
      const { unmount } = render(<ConnectorAppConnections />)
      try {
        fireEvent.click(await screen.findByTestId(`authorize-connector-app-${baseApp.slug}`))
        expect(mockedAdminApis.createConnectorOAuthSession).toHaveBeenCalledTimes(1)
        unmount()

        await act(async () => {
          if (outcome === 'success') {
            resolveSession({
              session_id: 'session-1',
              poll_token: 'poll-token',
              authorize_url: 'https://oauth.example.test/authorize',
              expires_at: 0,
              poll_interval_seconds: 0,
            })
          } else {
            rejectSession(new Error('Late authorization failure'))
          }
        })

        expect(mockToast).not.toHaveBeenCalled()
        expect(replace).not.toHaveBeenCalled()
        expect(mockedAdminApis.pollConnectorOAuthSession).not.toHaveBeenCalled()
        expect(close).toHaveBeenCalled()
      } finally {
        openSpy.mockRestore()
      }
    }
  )
})
