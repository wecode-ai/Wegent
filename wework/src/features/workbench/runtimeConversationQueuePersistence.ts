import i18n from '@/i18n'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'
import type { Attachment } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'

// The desktop host removes a closed window's queues by this prefix. Keep both in step.
const QUEUE_STORAGE_PREFIX = 'wework.queuedFollowUps.v1'

// Each window pumps its own queue, so windows must never restore each other's messages.
function windowPrefix(): string {
  return `${QUEUE_STORAGE_PREFIX}:${encodeURIComponent(getDesktopWindowLabel())}:`
}

/** Conversations are stored apart, so a change never rewrites the queues of the others. */
export function persistRuntimeConversationQueue(
  conversation: string,
  messages: readonly RuntimePaneQueuedMessage[]
): void {
  if (!isElectronRuntime()) return
  try {
    const key = windowPrefix() + encodeURIComponent(conversation)
    // The executor already owns these messages and will run them without this window.
    const local = messages.filter(message => !message.runtimeQueued && !message.sequenceTransfer)
    if (local.length > 0) localStorage.setItem(key, JSON.stringify(local.map(storableMessage)))
    else if (localStorage.getItem(key) !== null) localStorage.removeItem(key)
  } catch (error) {
    console.error('[Wework] Failed to persist queued follow-ups:', error)
  }
}

export function readPersistedRuntimeConversationQueues(): Map<string, RuntimePaneQueuedMessage[]> {
  const queues = new Map<string, RuntimePaneQueuedMessage[]>()
  if (!isElectronRuntime()) return queues
  const prefix = windowPrefix()
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix)) continue
    try {
      const messages: unknown = JSON.parse(localStorage.getItem(key) ?? '[]')
      if (!Array.isArray(messages)) continue
      const restored = messages.filter(isStoredMessage).map(restoredMessage)
      if (restored.length > 0) queues.set(decodeURIComponent(key.slice(prefix.length)), restored)
    } catch (error) {
      console.warn('[Wework] Ignoring an unreadable queued follow-up entry:', error)
    }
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

function isStoredAttachment(value: unknown): value is Attachment {
  if (!value || typeof value !== 'object') return false
  const attachment = value as Partial<Attachment>
  return typeof attachment.id === 'number' && typeof attachment.filename === 'string'
}

function restoredMessage(message: RuntimePaneQueuedMessage): RuntimePaneQueuedMessage {
  const attachments = message.attachments?.filter(isStoredAttachment)
  const restored: RuntimePaneQueuedMessage = {
    ...message,
    ...(attachments ? { attachments } : {}),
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
  // Unfinished uploads live in memory and cannot continue in a new renderer. A damaged entry
  // is lost too, so the message must not go out as if it were complete.
  if (
    attachments?.length !== message.attachments?.length ||
    attachments?.some(attachment => attachment.status !== 'ready')
  ) {
    return {
      ...restored,
      status: 'failed',
      error: i18n.t('workbench.queue_restored_attachment_missing'),
    }
  }
  return restored
}
