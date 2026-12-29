import i18n from '@/i18n'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import type { Attachment } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'

const QUEUE_STORAGE_PREFIX = 'wework.queuedFollowUps.v1'

// Each window pumps its own queue, so windows must never restore each other's messages.
function storageKey(): string {
  return `${QUEUE_STORAGE_PREFIX}:${encodeURIComponent(getDesktopWindowLabel())}`
}

export function persistRuntimeConversationQueues(
  queues: ReadonlyMap<string, RuntimePaneQueuedMessage[]>
): void {
  if (!isElectronRuntime()) return
  try {
    const key = storageKey()
    const stored: Record<string, RuntimePaneQueuedMessage[]> = {}
    for (const [conversation, messages] of queues) {
      // The executor already owns these messages and will run them without this window.
      const local = messages.filter(message => !message.runtimeQueued && !message.sequenceTransfer)
      if (local.length > 0) stored[conversation] = local.map(storableMessage)
    }
    if (Object.keys(stored).length > 0) localStorage.setItem(key, JSON.stringify(stored))
    else if (localStorage.getItem(key) !== null) localStorage.removeItem(key)
  } catch (error) {
    console.error('[Wework] Failed to persist queued follow-ups:', error)
  }
}

export function readPersistedRuntimeConversationQueues(): Map<string, RuntimePaneQueuedMessage[]> {
  const queues = new Map<string, RuntimePaneQueuedMessage[]>()
  if (!isElectronRuntime()) return queues
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(storageKey()) ?? '{}')
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return queues
    for (const [conversation, messages] of Object.entries(parsed)) {
      if (!Array.isArray(messages)) continue
      const restored = messages.filter(isStoredMessage).map(restoredMessage)
      if (restored.length > 0) queues.set(conversation, restored)
    }
  } catch (error) {
    console.warn('[Wework] Ignoring unreadable queued follow-up storage:', error)
  }
  return queues
}

function storableMessage(message: RuntimePaneQueuedMessage): RuntimePaneQueuedMessage {
  if (!message.attachments?.some(hasBlobPreview)) return message
  return {
    ...message,
    attachments: message.attachments.map(attachment =>
      hasBlobPreview(attachment) ? { ...attachment, local_preview_url: undefined } : attachment
    ),
  }
}

function hasBlobPreview(attachment: Attachment): boolean {
  return Boolean(attachment.local_preview_url?.startsWith('blob:'))
}

function isStoredMessage(value: unknown): value is RuntimePaneQueuedMessage {
  if (!value || typeof value !== 'object') return false
  const message = value as Partial<RuntimePaneQueuedMessage>
  return (
    typeof message.id === 'string' &&
    typeof message.content === 'string' &&
    typeof message.createdAt === 'string' &&
    (message.status === 'queued' || message.status === 'sending' || message.status === 'failed') &&
    (message.attachments === undefined || Array.isArray(message.attachments))
  )
}

function restoredMessage(message: RuntimePaneQueuedMessage): RuntimePaneQueuedMessage {
  const restored: RuntimePaneQueuedMessage = {
    ...message,
    notice: undefined,
    deliveryMode: undefined,
    awaitingTurnStart: undefined,
    awaitingGuidanceAcceptance: undefined,
    runtimeTurnIdsBeforeStart: undefined,
  }
  // The request may have reached the executor. Only the user can decide to send it again.
  if (message.status === 'sending' || message.awaitingGuidanceAcceptance) {
    return { ...restored, status: 'failed', error: i18n.t('workbench.queue_restored_unconfirmed') }
  }
  // Unfinished uploads live in memory and cannot continue in a new renderer.
  if (message.attachments?.some(attachment => attachment.status !== 'ready')) {
    return {
      ...restored,
      status: 'failed',
      error: i18n.t('workbench.queue_restored_attachment_missing'),
    }
  }
  return restored
}
