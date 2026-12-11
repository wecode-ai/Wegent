import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
  CloudConnectionContext,
  DISCONNECTED_STATE,
  type CloudConnectionContextValue,
} from '@/features/cloud-connection/CloudConnectionContext'
import { NotificationCenter } from './NotificationCenter'
import { defaultNotificationPreferences } from './notificationPreferences'

const button = () => screen.getByTestId('wework-notifications-button')
const popover = 'wework-notifications-popover'
const categories = 'wework-notifications-categories'
const collaboration = 'wework-notifications-category-collaboration'
const inbox = 'wework-notifications-collaboration-list'
const settings = 'wework-notifications-settings-panel'

function center(userId?: number) {
  const connection: CloudConnectionContextValue = {
    ...DISCONNECTED_STATE,
    ...(userId === undefined
      ? {}
      : {
          status: 'connected',
          apiBaseUrl: 'https://cloud.example/api',
          user: { id: userId, user_name: `user-${userId}`, email: 'test@example.com' },
          token: `fixture-${userId}`,
        }),
    isConnected: userId !== undefined,
    serviceKey: userId === undefined ? 'local' : `cloud-${userId}`,
    connectWithAuthorization: vi.fn(),
    refreshUser: vi.fn(),
    disconnect: vi.fn(),
  }
  return (
    <CloudConnectionContext.Provider value={connection}>
      <NotificationCenter />
    </CloudConnectionContext.Provider>
  )
}

beforeEach(() => {
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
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

    // Startup initially has no trusted profile; the host confirms the account after opening.
    rendered.rerender(center(1))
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
