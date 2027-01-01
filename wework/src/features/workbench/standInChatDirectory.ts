import { dequal } from 'dequal'
import { resolveAssistantExecutionDevice } from '@/api/assistantChatDirectory'
import type { PersonalAssistantAccount } from '@/api/personalAssistantAccount'
import { subscribePersonalStandIn, type PersonalStandInSettings } from '@/api/personalStandIn'
import type { PendingIdentityKeys } from '@/features/notifications/unlistedStandInTasksSource'
import type { StandInMessageReminderIdentity as Chat } from './standInMessageReminderSource'
import type { RuntimeMessageReceipts } from './runtimeTaskLifecycle/RuntimeMessageReceipts'
import type { WorkbenchServices } from './workbenchServices'

type DirectChats = {
  byDevice: Map<string, Map<string, Chat>>
  byKey: Map<string, Chat>
  add(item: Chat): boolean
  pendingIdentityKeys?: PendingIdentityKeys
  cloudInventoryReady: boolean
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
  cloud: WorkbenchServices['personalAssistantAccountApi'],
  receipts: RuntimeMessageReceipts
) {
  const profiles = new Map<string, Set<string>>()
  let account: ReturnType<typeof accountRoutes> | undefined
  let total = 0
  let accountRequested = false
  const listeners = new Set<() => void>()
  let disconnect: (() => void) | undefined
  const requested = new Set<string>()
  const pending = new Set<string>()
  let running = 0
  let active: DirectChats | undefined
  const retained = new Set<string>()
  let stopMissing: (() => void) | undefined
  const published = new WeakSet<DirectChats>()

  // Only cold unread routes need a lookup. Saves and subsequent page reads refresh them directly.
  function pump() {
    if (!listeners.size || !api || !active || userId == null) return
    while (listeners.size && running < 4 && pending.size) {
      const device = pending.values().next().value!
      pending.delete(device)
      if (!active.byDevice.has(device) || profiles.has(device)) {
        requested.delete(device)
        continue
      }
      running++
      void api
        .personalGet(userId, device, { roleDirectory: true })
        .catch(error => console.warn('[Wework] Failed to load assistant directory', error))
        .finally(() => {
          if (!listeners.size) requested.delete(device)
          running--
          pump()
        })
    }
  }

  function includes(device: string, role: string, chats: DirectChats) {
    if (cloud && !account) {
      if (!accountRequested) {
        accountRequested = true
        void cloud
          .get()
          .catch(error => {
            console.warn('[Wework] Failed to load assistant bindings', error)
            if (!account) {
              account = accountRoutes(null)
              refresh()
            }
          })
          .finally(() => {
            if (!listeners.size) accountRequested = false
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

  const counts = new Map<string, number>()
  function update(item?: Chat) {
    if (!item || !active) return
    const device = active.canonical(item.address.deviceId)
    const unread = receipts.unreadCount(item.key)
    const count = unread && includes(device, item.standInId ?? '@primary', active) ? unread : 0
    total += count - (counts.get(item.key) ?? 0)
    if (count) counts.set(item.key, count)
    else counts.delete(item.key)
  }
  function* unreadAddresses() {
    if (!active) return
    for (const key of counts.keys()) yield active.byKey.get(key)!.address
  }
  function notify(previous: number) {
    if (total !== previous) listeners.forEach(listener => listener())
  }
  function dropMissing(key: string) {
    if (!active || !retained.delete(key)) return
    const item = active.byKey.get(key)!
    active.byKey.delete(key)
    const device = active.canonical(item.address.deviceId)
    const roles = active.byDevice.get(device)!
    roles.delete(item.standInId ?? '@primary')
    if (!roles.size) active.byDevice.delete(device)
    const previous = total
    total -= counts.get(key) ?? 0
    counts.delete(key)
    notify(previous)
  }
  function watchMissing() {
    stopMissing?.()
    stopMissing = retained.size
      ? active?.pendingIdentityKeys?.subscribeMissing(dropMissing)
      : undefined
  }
  function refresh(device?: string) {
    if (!listeners.size || !active) return
    const previous = total
    const entries = device ? active.byDevice.get(device) : active.byKey
    entries?.forEach(update)
    notify(previous)
  }
  function connect() {
    watchMissing()
    function receiveProfile(profile: PersonalStandInSettings) {
      if (profile.userId !== userId) return
      const canonical = (id: string) => active?.canonical(id) ?? id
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
    const stopRead = api?.subscribeProfileReads?.(receiveProfile)
    const stopSave = subscribePersonalStandIn(receiveProfile)
    const stopAccount = cloud?.subscribeAccounts(value => {
      const next = accountRoutes(value)
      if (dequal(account, next)) return
      account = next
      refresh()
    })
    const stopReceipts = receipts.subscribe(keys => {
      const previous = total
      for (const key of keys) update(active?.byKey.get(key))
      notify(previous)
    })
    return () => {
      stopMissing?.()
      stopMissing = undefined
      stopRead?.()
      stopSave()
      stopAccount?.()
      stopReceipts()
    }
  }

  // Workspaces share one live inventory. Reactivating a previously published snapshot
  // must neither overwrite fresher routes nor recount all its conversations.
  function publishRoutes(chats: DirectChats) {
    if (!listeners.size || published.has(chats)) return
    published.add(chats)
    if (active && !chats.cloudInventoryReady && !chats.byKey.size) return
    const previous = total
    retained.clear()
    // A panel's first list can omit direct chats still being resolved by readTask.
    // Carry only those known routes, subject to the same role and device selection.
    if (active) {
      // Local inventory can arrive before the account's remote tasks. Absence only
      // becomes authoritative after both lists are available.
      const unresolved = chats.cloudInventoryReady
        ? chats.pendingIdentityKeys?.keys()
        : active.byKey.keys()
      for (const key of unresolved ?? []) {
        const prior = active.byKey.get(key)
        if (prior && !chats.byKey.has(key) && chats.add(prior)) {
          chats.byKey.set(key, prior)
          if (chats.cloudInventoryReady) retained.add(key)
        }
      }
    }
    active = chats
    watchMissing()
    counts.clear()
    total = 0
    chats.byKey.forEach(update)
    notify(previous)
    pump()
  }

  function subscribe(listener: () => void) {
    listeners.add(listener)
    if (!disconnect) {
      disconnect = connect()
      refresh()
      pump()
    }
    return () => {
      listeners.delete(listener)
      if (!listeners.size) {
        disconnect?.()
        disconnect = undefined
      }
    }
  }
  return { userId, receipts, subscribe, publishRoutes, unreadAddresses, getSnapshot: () => total }
}
