import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import { LOCAL_USER } from '@/api/local/localSession'
import { ChromeTitlebar } from '@/components/topnav/ChromeTitlebar'
import { resolveWorkbenchOwnership } from '@/features/workbench/workbenchOwnership'
import { WorkspaceTabsProvider } from '@/features/workspace-tabs/WorkspaceTabsContext'
import { labels } from '@/features/workspace-tabs/workspaceTabsTestLabels'
import { NotificationTaskSourceProvider } from './NotificationTaskSource'
import { NotificationCenterViewProvider } from './NotificationCenterViewProvider'
import { AppPreferencesContext } from '@/features/app-preferences/appPreferencesContext'
import { defaultAppPreferences } from '@/desktop/appPreferences'
import { RuntimeInteractionsProvider } from './RuntimeInteractionsProvider'
import { RuntimeInteractionsPage } from './RuntimeInteractionsPage'
import { defaultNotificationPreferences } from './notificationPreferences'

const button = () => screen.getByTestId('wework-notifications-button')
const popover = 'wework-notifications-popover'
const categories = 'wework-notifications-categories'
const collaboration = 'wework-notifications-category-collaboration'
const inbox = 'wework-notifications-collaboration-list'
const settings = 'wework-notifications-settings-panel'

function center(
  userId?: number,
  connected = userId !== undefined,
  {
    startup = false,
    interactions = false,
    recoveryError = false,
  }: { startup?: boolean; interactions?: boolean; recoveryError?: boolean } = {}
) {
  const connection: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    ...(userId === undefined
      ? {
          status: recoveryError ? 'error' : startup ? 'restoring' : 'disconnected',
          desktopRestorePending: startup || recoveryError,
        }
      : {
          status: connected ? 'connected' : 'restoring',
          apiBaseUrl: 'https://cloud.example/api',
          user: { id: userId, user_name: `user-${userId}`, email: 'test@example.com' },
          token: connected ? `fixture-${userId}` : null,
        }),
    isConnected: connected,
    serviceKey: userId === undefined ? 'local' : `cloud-${userId}`,
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
  const { key } = resolveWorkbenchOwnership(connection, LOCAL_USER)
  return (
    <CloudConnectionContext.Provider value={connection}>
      <AppPreferencesContext.Provider value={{ preferences: defaultAppPreferences, loaded: true }}>
        <NotificationCenterViewProvider localUserId={LOCAL_USER.id}>
          <NotificationTaskSourceProvider key={key}>
            <WorkspaceTabsProvider
              pathname="/"
              search=""
              storageScope={`main:${key}`}
              labels={labels}
              restoreSessionTabs={false}
            >
              <RuntimeInteractionsProvider accountKey={key}>
                <ChromeTitlebar showWorkspacePortals={false} />
                {interactions && <RuntimeInteractionsPage />}
              </RuntimeInteractionsProvider>
            </WorkspaceTabsProvider>
          </NotificationTaskSourceProvider>
        </NotificationCenterViewProvider>
      </AppPreferencesContext.Provider>
    </CloudConnectionContext.Provider>
  )
}

beforeEach(() => {
  const hostFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (input === '/wework/electron-host/v1/invoke') {
      const { capability } = JSON.parse(String(init?.body))
      if (capability === 'tray.setState') return Response.json({ ok: true, result: null })
      return hostFetch(input, init)
    }
    const url = new URL(input)
    if (url.pathname === '/api/v1/wework-notifications/preferences') {
      return Response.json(defaultNotificationPreferences)
    }
    if (url.pathname === '/api/runtime-work/im-notifications') {
      return Response.json({ global: { enabled: false } })
    }
    if (url.pathname === '/api/v1/wework-notifications') {
      const account = new Headers(init?.headers)
        .get('Authorization')
        ?.replace('Bearer fixture-', '')
      const items =
        url.searchParams.get('category') === 'collaboration'
          ? [
              {
                id: `account-${account}`,
                title: `Notification for account ${account}`,
                kind: 'issue_comment',
                body: '',
                url: null,
                payload: {},
                created_at: '2026-12-01T00:00:00Z',
                read_at: null,
              },
            ]
          : []
      return Response.json({ items, unread_count: items.length, next_offset: null })
    }
    throw new Error(`Unexpected request: ${url.pathname}`)
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

test.each([categories, inbox, settings])(
  'keeps %s open when the host restores the account',
  async view => {
    const rendered = render(center())
    fireEvent.click(button())
    if (view === inbox) fireEvent.click(screen.getByTestId(collaboration))
    if (view === settings) fireEvent.click(screen.getByTestId('wework-notifications-settings'))
    expect(screen.getByTestId(view)).toBeVisible()

    // The profile can be confirmed before its access token becomes available.
    rendered.rerender(center(1, false))
    expect(button()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId(view)).toBeVisible()
    const restoredProfileButton = button()

    // A connected account changes the workbench ownership key and remounts the title bar.
    rendered.rerender(center(1))
    expect(restoredProfileButton).not.toBeInTheDocument()
    expect(button()).not.toBe(restoredProfileButton)
    expect(button()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId(view)).toBeVisible()

    if (view === settings) fireEvent.click(screen.getByTestId('wework-notifications-back'))
    if (view !== inbox) fireEvent.click(screen.getByTestId(collaboration))
    expect(await screen.findByTestId('wework-notification-account-1')).toBeVisible()

    fireEvent.click(button())
    expect(screen.queryByTestId(popover)).not.toBeInTheDocument()
    expect(button()).toHaveFocus()
  }
)

test('closes and isolates notification content when a known account changes or signs out', async () => {
  const rendered = render(center(1))
  fireEvent.click(button())
  fireEvent.click(screen.getByTestId(collaboration))
  expect(await screen.findByTestId('wework-notification-account-1')).toBeVisible()

  rendered.rerender(center(2))
  expect(screen.queryByTestId(popover)).not.toBeInTheDocument()
  fireEvent.click(button())
  fireEvent.click(screen.getByTestId(collaboration))
  expect(await screen.findByTestId('wework-notification-account-2')).toBeVisible()
  expect(screen.queryByTestId('wework-notification-account-1')).not.toBeInTheDocument()

  rendered.rerender(center())
  expect(screen.queryByTestId(popover)).not.toBeInTheDocument()
})

test.each([false, true])(
  'keeps history across startup ownership recovery (profile first: %s)',
  profileFirst => {
    const interactions = { interactions: true }
    const localHistory = `wework.interactions:${JSON.stringify(['', LOCAL_USER.id])}:history`
    const cloudHistory = `wework.interactions:${JSON.stringify(['https://cloud.example/api', 1])}:history`
    const archived = {
      id: 'dismissed-question',
      address: { deviceId: 'device', taskId: 'task' },
      title: 'Archived topic',
      answeredAt: 1000,
      dismissed: true,
    }
    localStorage.setItem(localHistory, JSON.stringify([{ ...archived, question: 'Local history' }]))
    localStorage.setItem(cloudHistory, JSON.stringify([{ ...archived, question: 'Cloud history' }]))
    const rendered = render(center(undefined, false, { ...interactions, startup: true }))
    try {
      fireEvent.click(screen.getByTestId('interactions-history'))
      const history = screen.getByTestId('interactions-history-count')
      expect(screen.getByTestId('interaction-list-item')).toHaveTextContent('Local history')

      rendered.rerender(center(undefined, false, { ...interactions, recoveryError: true }))
      expect(screen.getByTestId('interactions-history-count')).toBe(history)

      if (profileFirst) {
        rendered.rerender(center(1, false, interactions))
        expect(screen.getByTestId('interactions-history-count')).toBe(history)
      }
      rendered.rerender(center(1, true, interactions))
      expect(history).not.toBeInTheDocument()
      expect(screen.getByTestId('interaction-list-item')).toHaveTextContent('Cloud history')
      expect(screen.queryByText('Local history')).not.toBeInTheDocument()

      rendered.rerender(center(2, true, interactions))
      expect(screen.getByTestId('interactions-pending-count')).toBeVisible()
      expect(screen.queryByTestId('interactions-history-count')).not.toBeInTheDocument()
      expect(screen.queryByText('Cloud history')).not.toBeInTheDocument()
    } finally {
      localStorage.removeItem(localHistory)
      localStorage.removeItem(cloudHistory)
    }
  }
)

test('does not carry history over to a newly connected account after local use', () => {
  const interactions = { interactions: true }
  const rendered = render(center(undefined, false, interactions))
  fireEvent.click(screen.getByTestId('interactions-history'))
  expect(screen.getByTestId('interactions-history-count')).toBeVisible()

  rendered.rerender(center(1, true, interactions))
  expect(screen.getByTestId('interactions-pending-count')).toBeVisible()
})
