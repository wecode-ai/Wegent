import { dequal } from 'dequal'
import { resolveAssistantExecutionDevice } from '@/api/assistantChatDirectory'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { subscribePersonalStandIn, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { StandInMessageReminderIdentity as Chat } from './standInMessageReminderSource'
import type { RuntimeMessageReceipts } from './runtimeTaskLifecycle/RuntimeMessageReceipts'
import type { WorkbenchServices } from './workbenchServices'

type DirectChats = {
  byDevice: Map<string, Map<string, Chat>>
  byKey: Map<string, Chat>
  canonical(device: string): string
  isKnownDevice(device: string): boolean
}

function accountRoutes(account: PersonalAssistantAccount | null) {
  const bound = new Map(
    account?.definitions.map(entry => [
      entry.roleId,
      entry.bot.spec?.execution_policy?.environment_id,
    ])
  )
  return { bound, retired: new Set(account?.retiredRoleIds) }
}

/** Account definitions own bindings. Other roles belong to their device's profile. */
export function createStandInChatDirectory(
  userId: number | undefined,
  api: WorkbenchServices['standInApi'],
  cloud: WorkbenchServices['personalAssistantAccountApi']
) {
  const profiles = new Map<string, Set<string>>()
  let account: ReturnType<typeof accountRoutes> | undefined
  let total = 0
  let accountRequested = false
  let refreshActive: (() => void) | undefined
  const requested = new Set<string>()
  const pending = new Set<string>()
  let running = 0
  let active: DirectChats | undefined

  // Only cold unread routes need a lookup. Saves and subsequent page reads refresh them directly.
  function pump() {
    if (!api || !active || userId == null) return
    while (running < 4 && pending.size) {
      const device = pending.values().next().value!
      pending.delete(device)
      if (!active.byDevice.has(device) || profiles.has(device)) continue
      running++
      void api
        .personalGet(userId, device, { roleDirectory: true })
        .catch(error => console.warn('[Wework] Failed to load assistant directory', error))
        .finally(() => {
          running--
          pump()
        })
    }
  }

  function includes(device: string, role: string, chats: DirectChats) {
    if (cloud && !account) {
      if (!accountRequested) {
        accountRequested = true
        void cloud.get().catch(error => {
          console.warn('[Wework] Failed to load assistant bindings', error)
          if (!account) {
            account = accountRoutes(null)
            refreshActive?.()
          }
        })
      }
      return true
    }
    if (account?.retired.has(role)) return false
    if (role === '@primary' || account?.bound.has(role)) {
      const primary = account?.bound.get('@primary')
      const configured = account?.bound.get(role)
      const target = primary
        ? resolveAssistantExecutionDevice(configured, primary, primary, chats.isKnownDevice)
        : configured
      return !target || chats.canonical(target) === device
    }
    if (!profiles.has(device) && !requested.has(device)) {
      requested.add(device)
      pending.add(device)
      pump()
    }
    return profiles.get(device)?.has(role) ?? true
  }

  function subscribe(
    listener: () => void,
    chats: DirectChats | undefined,
    receipts: RuntimeMessageReceipts
  ) {
    active = chats
    const counts = new Map<string, number>()
    function update(item?: Chat) {
      if (!item || !chats) return
      const device = chats.canonical(item.address.deviceId)
      const unread = receipts.unreadCount(item.key)
      const count = unread && includes(device, item.standInId ?? '@primary', chats) ? unread : 0
      total += count - (counts.get(item.key) ?? 0)
      counts.set(item.key, count)
    }
    function refresh(device?: string) {
      if (!chats) return
      const previous = total
      const entries = device ? chats.byDevice.get(device) : chats.byKey
      entries?.forEach(update)
      if (total !== previous) listener()
    }
    function receiveProfile(profile: PersonalStandInSettings) {
      if (profile.userId !== userId) return
      const canonical = (id: string) => chats?.canonical(id) ?? id
      const device = canonical(profile.executionDeviceId)
      const roles = new Set(
        profile.roles
          .filter(role => canonical(role.executionDeviceId) === device)
          .map(role => role.id)
      )
      if (dequal(profiles.get(device), roles)) return
      profiles.set(device, roles)
      refresh(device)
    }
    refreshActive = refresh
    const stopRead = api?.subscribeProfileReads?.(receiveProfile)
    const stopSave = subscribePersonalStandIn(receiveProfile)
    const stopAccount = cloud?.subscribeAccounts(value => {
      const next = accountRoutes(value)
      if (dequal(account, next)) return
      account = next
      refresh()
    })
    const stopReceipts = receipts.subscribe((key, previousKey) => {
      const previous = total
      if (previousKey) update(chats?.byKey.get(previousKey))
      update(chats?.byKey.get(key))
      if (total !== previous) listener()
    })
    total = 0
    refresh()
    pump()
    return () => {
      refreshActive = undefined
      active = undefined
      stopRead?.()
      stopSave()
      stopAccount?.()
      stopReceipts()
    }
  }
  return { subscribe, getSnapshot: () => total }
}
