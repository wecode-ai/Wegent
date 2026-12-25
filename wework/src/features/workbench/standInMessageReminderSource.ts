import { dequal } from 'dequal'
import {
  getRuntimeConversationTurns,
  subscribeRuntimeConversation,
} from './runtimeConversationCache'
import { synchronizeRuntimeConversation } from './runtimeConversationSynchronization'
import { projectConversationOutcomeTurn } from '@/components/layout/workspace-panels/conversationOutcomePresentation'
import i18n from '@/i18n'
import { sendSystemNotification } from './runtimeTaskSystemNotifications'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle'
import { isRuntimeTurnRunningStatus } from './runtimeTaskLifecycle/projection'
import type { WorkbenchServices } from './workbenchServices'
import type { ReceivedAssistantMessage } from './runtimeTaskLifecycle/RuntimeMessageReceipts'

export interface StandInMessageReminderIdentity {
  task: Pick<RuntimeTaskAddress, 'taskId' | 'runtimeHandle'>
  key: string
  address: RuntimeTaskAddress
  title: string
  standInId?: string
  unread: boolean
}

function completedReplies(address: RuntimeTaskAddress): ReceivedAssistantMessage[] {
  const turns = getRuntimeConversationTurns(address)
  return turns.flatMap(original => {
    const turn = projectConversationOutcomeTurn(original)
    const settled = !isRuntimeTurnRunningStatus(original.status)
    const replies = turn.items.flatMap<ReceivedAssistantMessage>(entry => {
      if (entry.type !== 'assistant_text' || !entry.content.trim()) return []
      if (!settled && entry.id === original.items.at(-1)?.id) return []
      const completedAt = settled ? new Date(original.completedAt ?? 0).getTime() : 0
      return [
        {
          id: entry.id,
          text: entry.content,
          createdAt: Math.max(completedAt || 0, Date.parse(entry.createdAt) || 0),
          notificationTurnId: null,
        },
      ]
    })
    const finalReply = replies.at(-1)
    if (settled && finalReply) finalReply.notificationTurnId = turn.id
    return replies
  })
}

interface ReminderObservation {
  directKeys: ReadonlySet<string>
  identities: StandInMessageReminderIdentity[]
  inApp: boolean
  system: boolean
}

/** Canonical conversation subscriptions publish the actual unread counts shown by the workbench. */
export function createStandInMessageReminderSource(
  receipts: RuntimeTaskLifecycleStore['messageReceipts'],
  runtimeApi?: WorkbenchServices['runtimeWorkApi']
) {
  const listeners = new Set<() => void>()
  const observed = new Map<
    string,
    {
      item: StandInMessageReminderIdentity
      observe: () => void
      readHistory: () => void
      stop: () => void
    }
  >()
  let input: ReminderObservation = {
    identities: [],
    directKeys: new Set(),
    inApp: false,
    system: false,
  }
  let snapshot = { unreadMessageCounts: new Map<string, number>(), standInUnreadCount: 0 }
  let previousInput: ReminderObservation | undefined
  let revision = -1
  let unsubscribeReceipts: (() => void) | undefined
  const getSnapshot = () => {
    if (previousInput === input && revision === receipts.getSnapshot()) return snapshot
    previousInput = input
    revision = receipts.getSnapshot()
    const unreadMessageCounts = new Map<string, number>()
    let standInUnreadCount = 0
    let changed = false
    for (const { key } of input.identities) {
      const count = receipts.unreadCount(key)
      unreadMessageCounts.set(key, count)
      if (input.directKeys.has(key)) standInUnreadCount += count
      if (snapshot.unreadMessageCounts.get(key) !== count) changed = true
    }
    if (
      changed ||
      snapshot.unreadMessageCounts.size !== unreadMessageCounts.size ||
      snapshot.standInUnreadCount !== standInUnreadCount
    )
      snapshot = { unreadMessageCounts, standInUnreadCount }
    return snapshot
  }
  const publish = () => {
    const previous = snapshot
    if (getSnapshot() !== previous) listeners.forEach(listener => listener())
  }
  const watch = (item: StandInMessageReminderIdentity) => {
    const controller = new AbortController()
    let needsHistory = true
    const entry = { item, observe, readHistory, stop }
    function observe() {
      if (!listeners.size || controller.signal.aborted) return
      const { address, key, standInId, unread, title } = entry.item
      const incoming = receipts.observe(key, completedReplies(address), unread)
      if (!input.inApp) receipts.markRead(key)
      if (input.system)
        for (const message of incoming) {
          void sendSystemNotification({
            title: standInId && standInId !== '@primary' ? title : i18n.t('common:standIn.title'),
            body: message.text.replace(/\s+/g, ' ').trim().slice(0, 160),
            address,
          })
        }
    }
    const unsubscribe = subscribeRuntimeConversation(item.address, observe, {
      retainWhileSubscribed: false,
    })
    function stop() {
      controller.abort()
      unsubscribe()
    }
    function readHistory() {
      if (!runtimeApi || !needsHistory || !listeners.size || controller.signal.aborted) return
      needsHistory = false
      if (getRuntimeConversationTurns(entry.item.address).length) return
      void synchronizeRuntimeConversation(runtimeApi.getRuntimeTranscript, entry.item.address, {
        limit: 100,
        signal: controller.signal,
      })
        .then(observe)
        .catch(error => {
          if (controller.signal.aborted) return
          needsHistory = true
          console.warn('[Wework] Failed to load stand-in notification history', error)
        })
    }
    observed.set(item.key, entry)
    observe()
    // Let a replaced source cancel its pending read before joining the shared transcript reader.
    queueMicrotask(readHistory)
  }
  return {
    getSnapshot,
    subscribe(next: ReminderObservation, listener: () => void) {
      const previous = input
      input = next
      listeners.add(listener)
      unsubscribeReceipts ??= receipts.subscribe(publish)
      const nextByKey = new Map(next.identities.map(item => [item.key, item]))
      for (const [key, entry] of observed) {
        const item = nextByKey.get(key)
        if (!item || !dequal(entry.item.address, item.address)) {
          entry.stop()
          observed.delete(key)
        }
      }
      for (const item of nextByKey.values()) {
        const entry = observed.get(item.key)
        if (!entry) watch(item)
        else {
          const unreadChanged = entry.item.unread !== item.unread
          entry.item = item
          if (unreadChanged || previous.inApp !== next.inApp) entry.observe()
          queueMicrotask(entry.readHistory)
        }
      }
      publish()
      return () => {
        listeners.delete(listener)
        // React replaces the subscribe callback when the observed identities change.
        queueMicrotask(() => {
          if (listeners.size) return
          unsubscribeReceipts?.()
          unsubscribeReceipts = undefined
          for (const entry of observed.values()) entry.stop()
          observed.clear()
          input = { identities: [], directKeys: new Set(), inApp: false, system: false }
        })
      }
    },
  }
}
