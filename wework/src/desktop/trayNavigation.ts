import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import i18n from '@/i18n'
import { navigateTo } from '@/lib/navigation'
import { weworkTaskScheme } from '@/features/notifications/scheme'
import { openWeworkScheme } from '@/features/notifications/schemeEvents'
import { getDesktopWindowLabel } from '@/lib/runtime-environment'
import type { RuntimeTaskReminderState } from '@/features/workbench/runtimeTaskReminders'
import type { RuntimeWorkListResponse } from '@/types/api'
import {
  buildTrayMenuTaskGroups,
  EMPTY_TRAY_MENU_TASK_GROUPS,
  getTrayTaskIndex,
  type TrayMenuTaskGroupOptions,
  type TrayMenuTaskGroups,
} from './trayMenuState'
import { parseTrayTaskMenuId } from './trayTaskMenuId'
import { dequal } from 'dequal'

export const WEWORK_TRAY_OPEN_SETTINGS_EVENT = 'wework-tray-open-settings'
export const WEWORK_TRAY_OPEN_TASK_EVENT = 'wework-tray-open-task'
export const SET_TRAY_MENU_STATE_COMMAND = 'set_tray_menu_state'

let trayLanguageSyncInstalled = false
let trayActionPollingInstalled = false
let latestTrayTaskGroups = EMPTY_TRAY_MENU_TASK_GROUPS
let latestUsageTitle: string | null = null
let latestUsageTooltip: string | null = null
let latestNotificationUnreadCount = 0
let lastRequestedState: ReturnType<typeof getTrayMenuState> | null = null
let trayStateInFlight = false
let trayScope: string | undefined
let traySources: readonly unknown[] | undefined

function getTrayLanguage(language?: string): string {
  return language?.toLowerCase().startsWith('en') ? 'en' : 'zh-CN'
}

function getTrayMenuState(language = i18n.resolvedLanguage || i18n.language) {
  return {
    language: getTrayLanguage(language),
    usageTitle: latestUsageTitle,
    usageTooltip: latestUsageTooltip,
    ...latestTrayTaskGroups,
    unreadCount: latestNotificationUnreadCount,
  }
}

export function syncNotificationUnreadCount(count: number) {
  if (latestNotificationUnreadCount === count) return
  latestNotificationUnreadCount = count
  syncTrayMenuState()
}

export function syncTrayTasks(
  scope: string,
  runtimeWork: RuntimeWorkListResponse | null,
  lifecycle: TrayMenuTaskGroupOptions['lifecycle'],
  reminders: RuntimeTaskReminderState
) {
  // A tab still loading its inventory must not clear the same account's menu.
  if (!runtimeWork && scope === trayScope) return
  const index = getTrayTaskIndex(runtimeWork)
  const { trayUnreadEnabled, trayRunningEnabled } = reminders.preferences
  const sources = [
    index,
    lifecycle.runningRevision,
    reminders.unreadTaskKeys,
    reminders.unreadCount,
    trayUnreadEnabled,
    trayRunningEnabled,
  ]
  const previous = traySources
  if (scope === trayScope && previous && sources.every((value, i) => value === previous[i])) return
  trayScope = scope
  traySources = sources
  const groups = buildTrayMenuTaskGroups(index, {
    reminders,
    lifecycle,
    showUnread: trayUnreadEnabled,
    showRunning: trayRunningEnabled,
  })
  const english = (navigator.language || '').toLowerCase().startsWith('en')
  const tooltip =
    trayUnreadEnabled && reminders.unreadCount > 0
      ? english
        ? `${reminders.unreadCount} unread completed`
        : `${reminders.unreadCount} 个未读完成任务`
      : null
  syncTrayMenuState(groups, undefined, { title: null, tooltip })
}

export function syncTrayMenuState(
  taskGroups: TrayMenuTaskGroups = latestTrayTaskGroups,
  language = i18n.resolvedLanguage || i18n.language,
  usage?: { title: string | null; tooltip: string | null }
) {
  latestTrayTaskGroups = taskGroups
  if (usage) {
    latestUsageTitle = usage.title
    latestUsageTooltip = usage.tooltip
  }

  const state = getTrayMenuState(language)
  if (dequal(lastRequestedState, state)) return
  lastRequestedState = state
  flushTrayMenuState()
}

function flushTrayMenuState() {
  if (trayStateInFlight || !lastRequestedState) return
  const state = lastRequestedState
  trayStateInFlight = true
  const trace = (phase: 'requested' | 'applied') => {
    if (import.meta.env.VITE_WEWORK_E2E === 'true') {
      console.info(
        '[wework-e2e-tray]',
        JSON.stringify({
          phase,
          unreadTasks: state.unread.length + state.unreadMore.length,
          unreadNotifications: state.unreadCount,
          runningTasks: state.running.length + state.runningMore.length,
        })
      )
    }
  }
  trace('requested')
  void invokeDesktopHost('tray.setState', {
    state,
  })
    .then(() => {
      trace('applied')
      if (dequal(lastRequestedState, state)) lastRequestedState = state
    })
    .catch(error => {
      if (lastRequestedState === state) lastRequestedState = null
      console.error('[Wework] Failed to sync tray menu state', error)
    })
    .finally(() => {
      trayStateInFlight = false
      if (lastRequestedState !== state) flushTrayMenuState()
    })
}

export function installTraySettingsNavigation() {
  if (getDesktopWindowLabel() !== 'main') return

  if (!trayActionPollingInstalled) {
    trayActionPollingInstalled = true
    subscribeDesktopHostEvents(event => {
      if (event.type !== 'tray.action') return
      const action = event.payload
      if (action.type === 'open-settings') {
        navigateTo('/settings')
      } else if (action.type === 'open-task' && typeof action.taskId === 'string') {
        const address = parseTrayTaskMenuId(action.taskId)
        if (address) openWeworkScheme(weworkTaskScheme(address))
      }
    })
  }

  if (!trayLanguageSyncInstalled) {
    trayLanguageSyncInstalled = true
    syncTrayMenuState()
    i18n.on('languageChanged', language => {
      syncTrayMenuState(latestTrayTaskGroups, language)
    })
  }
}
