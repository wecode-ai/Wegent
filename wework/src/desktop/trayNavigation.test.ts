import { beforeEach, describe, expect, test, vi } from 'vitest'
import i18n from '@/i18n'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import {
  installTraySettingsNavigation,
  syncNotificationUnreadCount,
  syncTrayMenuState,
} from './trayNavigation'
import { EMPTY_TRAY_MENU_TASK_GROUPS } from './trayMenuState'
import { WEWORK_OPEN_SCHEME_EVENT } from '@/features/notifications/schemeEvents'

const desktopHostMocks = vi.hoisted(() => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  subscribe: vi.fn().mockReturnValue(() => {}),
}))

vi.mock('@/api/dsh/desktopHost', () => ({
  invokeDesktopHost: desktopHostMocks.invoke,
  subscribeDesktopHostEvents: desktopHostMocks.subscribe,
}))

vi.mock('@/i18n', () => ({
  default: {
    language: 'zh-CN',
    resolvedLanguage: 'zh-CN',
    on: vi.fn(),
  },
}))

vi.mock('@/lib/runtime-environment', () => ({
  getDesktopWindowLabel: vi.fn(() => 'main'),
}))

describe('trayNavigation', () => {
  beforeEach(() => {
    vi.mocked(i18n.on).mockClear()
    vi.mocked(getDesktopWindowLabel).mockReturnValue('main')
    desktopHostMocks.invoke.mockClear()
    desktopHostMocks.subscribe.mockClear()
  })

  test('installs desktop tray language synchronization once', () => {
    installTraySettingsNavigation()
    installTraySettingsNavigation()

    expect(i18n.on).toHaveBeenCalledTimes(1)
    expect(i18n.on).toHaveBeenCalledWith('languageChanged', expect.any(Function))
    expect(desktopHostMocks.subscribe).toHaveBeenCalledTimes(1)

    const open = vi.fn()
    window.addEventListener(WEWORK_OPEN_SCHEME_EVENT, open)
    const onEvent = desktopHostMocks.subscribe.mock.calls[0][0]
    onEvent({ type: 'tray.action', payload: { type: 'open-task', taskId: 'device:task' } })
    expect(open).toHaveBeenCalledOnce()
    expect(open.mock.calls[0][0].detail).toBe('wework://tasks/device/task')
    onEvent({ type: 'tray.action', payload: { type: 'open-task', taskId: 'invalid' } })
    expect(open).toHaveBeenCalledOnce()
    window.removeEventListener(WEWORK_OPEN_SCHEME_EVENT, open)
  })

  test('does not install tray listeners outside the main window', () => {
    vi.mocked(getDesktopWindowLabel).mockReturnValue('popout-window')

    installTraySettingsNavigation()

    expect(desktopHostMocks.subscribe).not.toHaveBeenCalled()
    expect(i18n.on).not.toHaveBeenCalled()
  })

  test('accepts Electron tray state updates without a legacy native command', () => {
    expect(() =>
      syncTrayMenuState(
        {
          unread: [],
          running: [],
          usage: [],
        },
        'en',
        { title: 'Usage', tooltip: 'Usage details' }
      )
    ).not.toThrow()
  })

  test('waits for the in-flight tray snapshot and sends only the latest update', async () => {
    const firstWrite = Promise.withResolvers<void>()
    desktopHostMocks.invoke.mockImplementationOnce(() => firstWrite.promise)

    syncTrayMenuState(EMPTY_TRAY_MENU_TASK_GROUPS, 'en', {
      title: 'Held snapshot',
      tooltip: null,
    })
    syncNotificationUnreadCount(1)
    syncNotificationUnreadCount(2)
    expect(desktopHostMocks.invoke).toHaveBeenCalledTimes(1)

    firstWrite.resolve()
    await vi.waitFor(() => expect(desktopHostMocks.invoke).toHaveBeenCalledTimes(2))
    expect(desktopHostMocks.invoke).toHaveBeenLastCalledWith('tray.setState', {
      state: expect.objectContaining({ unreadCount: 2, usageTitle: 'Held snapshot' }),
    })
    syncNotificationUnreadCount(0)
  })

  test('uses the notification total for the Dock while keeping unread tray tasks separate', async () => {
    syncTrayMenuState({
      ...EMPTY_TRAY_MENU_TASK_GROUPS,
      unreadCount: 1,
      unread: [{ id: 'task:1', title: 'Task', projectName: 'Project' }],
    })
    syncNotificationUnreadCount(2)

    await vi.waitFor(() =>
      expect(desktopHostMocks.invoke).toHaveBeenLastCalledWith('tray.setState', {
        state: expect.objectContaining({
          unreadCount: 2,
          unread: [{ id: 'task:1', title: 'Task', projectName: 'Project' }],
        }),
      })
    )
    syncNotificationUnreadCount(0)
  })
})
