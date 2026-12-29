import {
  acceptsProjectChatMessage,
  losesProjectChatSource,
  mergeVerifiedProjectChatSource,
  type ProjectChatClient,
  type ProjectChatMessage,
  type ProjectChatVerifiedMessageKind,
} from '@wegent/chat-core/project-chat'

import { IssueMessageIndex } from './issueMessageIndex'

function reconcile(
  previous: ProjectChatMessage | undefined,
  message: ProjectChatMessage,
  kind?: ProjectChatVerifiedMessageKind
) {
  if (!previous) return message
  if (kind !== 'source' && acceptsProjectChatMessage(previous, message)) return message
  return kind ? mergeVerifiedProjectChatSource(previous, message) : previous
}

export function mergeIssueChatMessages(
  current: ProjectChatMessage[],
  incoming: ProjectChatMessage[],
  verifiedSourceIds?: ReadonlySet<string>,
  sourceOnly = false
) {
  const byId = new Map(current.map(message => [message.messageId, message]))
  for (const message of incoming) {
    const kind = verifiedSourceIds?.has(message.messageId)
      ? sourceOnly
        ? 'source'
        : 'page'
      : undefined
    byId.set(message.messageId, reconcile(byId.get(message.messageId), message, kind))
  }
  return [...byId.values()].sort((a, b) => a.sequenceNumber - b.sequenceNumber)
}

/** One client/project/Issue owns its canonical messages and reconnect session. */
export function createIssueProjectChatSource(
  client: ProjectChatClient | undefined,
  projectId: string,
  issueId: string,
  invalidate?: (cause: unknown) => boolean
) {
  const owner = { client, projectId, issueId }
  let store = new IssueMessageIndex()
  let visibilityRevision = 0
  const empty = {
    owner,
    loading: Boolean(client),
    ready: false,
    currentUserId: undefined as string | undefined,
    error: null as string | null,
  }
  function view(fields: typeof empty, read = store.snapshot(), discussion = read) {
    return {
      ...fields,
      visibilityRevision,
      get messages() {
        return read()
      },
      discussion,
    }
  }
  let snapshot = view(empty)
  let authorityEpoch = 0
  let revoked = false
  let activeRevision: number | undefined
  let invalidatesSnapshot = invalidate
  let connection: ReturnType<typeof connect>
  const listeners = new Set<() => void>()
  const statusListeners = new Set<() => void>()
  const statusOf = ({ owner, loading, ready, currentUserId, error }: typeof snapshot) => ({
    owner,
    loading,
    ready,
    currentUserId,
    error,
  })
  let status = statusOf(snapshot)
  const publish = (next: typeof snapshot) => {
    snapshot = next
    const nextStatus = statusOf(next)
    const statusChanged =
      nextStatus.loading !== status.loading ||
      nextStatus.ready !== status.ready ||
      nextStatus.currentUserId !== status.currentUserId ||
      nextStatus.error !== status.error
    if (statusChanged) status = nextStatus
    listeners.forEach(listener => listener())
    if (statusChanged) statusListeners.forEach(listener => listener())
  }
  function update(message: ProjectChatMessage, kind?: ProjectChatVerifiedMessageKind) {
    const previous = store.get(message.messageId)
    const next = reconcile(previous, message, kind)
    if (next === previous) return false
    if (losesProjectChatSource(previous, next)) visibilityRevision += 1
    store.set(next)
    return true
  }
  const merge = (incoming: ProjectChatMessage[]) => {
    if (!listeners.size || revoked) return
    let changed = false
    for (const message of incoming) changed = update(message) || changed
    if (changed) publish(view(status))
  }
  const connect = (retained?: () => void) => {
    if (!client) return
    const releaseRetained = () => {
      retained?.()
      retained = undefined
    }
    let active = true
    let unsubscribe: (() => void) | undefined
    let subscribing = false
    let reconnectDuringAttempt = false
    const current = () => active && listeners.size > 0
    const subscribe = () => {
      if (!current() || subscribing || unsubscribe) return
      subscribing = true
      reconnectDuringAttempt = false
      const epoch = authorityEpoch
      let valid = true
      let authorized = false
      const liveMessageIds = new Set<string>()
      const buffered: Array<() => void> = []
      const accepts = () => valid && current() && epoch === authorityEpoch
      const receive = (message: ProjectChatMessage, kind?: ProjectChatVerifiedMessageKind) => {
        if (!accepts()) return
        if (!authorized) {
          liveMessageIds.add(message.messageId)
          buffered.push(() => update(message, kind))
        } else if (update(message, kind)) publish(view(status))
      }
      const receiveChunk = (chunk: ProjectChatMessage) => {
        if (!accepts()) return
        const apply = () => {
          const previous = store.get(chunk.messageId)
          const delta = chunk.metadata.contentMode !== 'snapshot'
          if (previous && !acceptsProjectChatMessage(previous, chunk, delta)) return
          const lostSource = losesProjectChatSource(previous, chunk)
          if (lostSource) visibilityRevision += 1
          store.set(
            delta && !lostSource
              ? { ...chunk, content: (previous?.content ?? '') + chunk.content }
              : chunk
          )
          if (!authorized) return
          // Preserve thread membership during a turn. Terminal events and
          // changes to visibility or routing always reproject the discussion.
          const sameTurn =
            previous?.status === 'streaming' &&
            chunk.status === 'streaming' &&
            previous.sequenceNumber === chunk.sequenceNumber &&
            previous.traceState === chunk.traceState &&
            previous.traceRef === chunk.traceRef &&
            previous.taskId === chunk.taskId &&
            previous.projectId === chunk.projectId &&
            previous.sender.id === chunk.sender.id &&
            previous.sender.type === chunk.sender.type &&
            previous.rootMessageId === chunk.rootMessageId &&
            previous.replyToMessageId === chunk.replyToMessageId &&
            previous.runtimeAddress?.taskId === chunk.runtimeAddress?.taskId &&
            previous.runtimeAddress?.deviceId === chunk.runtimeAddress?.deviceId
          publish(view(status, store.snapshot(), sameTurn ? snapshot.discussion : undefined))
        }
        if (authorized) apply()
        else {
          liveMessageIds.add(chunk.messageId)
          buffered.push(apply)
        }
      }
      void Promise.resolve()
        .then(() => {
          if (!current()) return undefined
          return client.subscribe(projectId, issueId, 0, receive, receiveChunk, {
            onVerifiedMessage: receive,
            onVerifiedPage(updates) {
              if (!accepts()) return
              if (!authorized) {
                for (const { message, kind } of updates) receive(message, kind)
                return
              }
              let changed = false
              for (const { message, kind } of updates) changed = update(message, kind) || changed
              if (changed) publish(view(status))
            },
          })
        })
        .then(subscription => {
          if (!subscription) return
          if (!accepts()) {
            subscription.unsubscribe()
            return
          }
          unsubscribe = subscription.unsubscribe
          releaseRetained()
          // Preserve pre-snapshot event order, including sequence-less deltas.
          for (const apply of buffered) apply()
          buffered.length = 0
          const supersededIds = new Set(subscription.snapshot.supersededMessageIds)
          // The live callbacks already accumulated deltas against retained
          // history. A superseded page row may contain only a live suffix.
          const incoming = subscription.snapshot.messages.filter(
            message =>
              !supersededIds.has(message.messageId) || !liveMessageIds.has(message.messageId)
          )
          for (const message of incoming)
            update(message, liveMessageIds.has(message.messageId) ? undefined : 'page')
          liveMessageIds.clear()
          revoked = false
          authorized = true
          publish(
            view({
              ...status,
              loading: false,
              ready: true,
              error: null,
              currentUserId: subscription.snapshot.currentUserId,
            })
          )
        })
        .catch(cause => {
          valid = false
          buffered.length = 0
          if (!current()) return
          releaseRetained()
          const invalidated = invalidatesSnapshot?.(cause)
          if (invalidated) {
            authorityEpoch += 1
            revoked = true
            store = new IssueMessageIndex()
          }
          publish(
            view({
              ...(invalidated ? empty : status),
              loading: false,
              error: cause instanceof Error ? cause.message : String(cause),
            })
          )
        })
        .finally(() => {
          subscribing = false
          if (current() && reconnectDuringAttempt && !unsubscribe) subscribe()
        })
    }
    const stopReconnect = client.onReconnect?.(() => {
      if (!current()) return
      if (subscribing) reconnectDuringAttempt = true
      else subscribe()
    })
    subscribe()
    return {
      get pending() {
        return subscribing
      },
      detach() {
        active = false
        stopReconnect?.()
        const release = unsubscribe ?? retained
        unsubscribe = undefined
        retained = undefined
        return release
      },
    }
  }
  function replaceConnection() {
    if (!connection) return
    // Preserve the room lease until the refresh has acquired its replacement.
    connection = connect(connection.detach())
  }
  return {
    getSnapshot: () => snapshot,
    refresh() {
      if (!connection || connection.pending) return
      replaceConnection()
      publish(view({ ...status, loading: true, error: null }, store.snapshot(), snapshot.discussion))
    },
    streamingBody(message: ProjectChatMessage) {
      if (message.status !== 'streaming') return message.content
      const current = store.get(message.messageId)
      if (current && losesProjectChatSource(message, current)) return ''
      return current?.status === 'streaming' &&
        current.projectId === message.projectId &&
        current.taskId === message.taskId &&
        current.traceState === message.traceState &&
        current.traceRef === message.traceRef
        ? current.content
        : message.content
    },
    captureSendReceipt: () => (listeners.size && !revoked ? authorityEpoch : null),
    mergeSendReceipt(epoch: number | null, incoming: ProjectChatMessage[]) {
      if (epoch !== null && epoch === authorityEpoch) merge(incoming)
    },
    merge: (incoming: ProjectChatMessage[]) => merge(incoming),
    getStatusSnapshot: () => status,
    subscribe(listener: () => void) {
      listeners.add(listener)
      queueMicrotask(() => {
        if (listeners.size && !connection) connection = connect()
      })
      return () => {
        listeners.delete(listener)
        if (listeners.size) return
        connection?.detach()?.()
        connection = undefined
      }
    },
    observeStatus(
      listener: () => void,
      revision: number,
      invalidate?: (cause: unknown) => boolean
    ) {
      statusListeners.add(listener)
      invalidatesSnapshot = invalidate
      if (activeRevision !== revision) {
        activeRevision = revision
        // An authority revision supersedes even a pending read.
        replaceConnection()
      }
      return () => {
        statusListeners.delete(listener)
      }
    },
  }
}
