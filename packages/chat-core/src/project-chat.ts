import { createSocketClient, type AuthenticatedSocketClient, type SocketAccount } from './socket'
import type { RuntimeTaskAddress } from './runtime'

const NAMESPACE = '/wework-runtime'
const SUBSCRIBE_EVENT = 'wework:project_chat:subscribe'
const UNSUBSCRIBE_EVENT = 'wework:project_chat:unsubscribe'
const SEND_EVENT = 'wework:project_chat:message:send'
const CREATED_EVENT = 'wework:project_chat:message:created'
const AGENT_START_EVENT = 'wework:project_chat:agent:start'
const AGENT_FAILED_EVENT = 'wework:project_chat:agent:failed'
const AGENT_CHUNK_EVENT = 'wework:project_chat:agent:chunk'
const RUNTIME_TRANSCRIPT_CHANGED_EVENT = 'wework:project_chat:runtime_transcript_changed'
const LOOP_ITEM_CHANGED_EVENT = 'wework:loop_item:changed'
const ACK_TIMEOUT_MS = 15_000

export interface ProjectChatMention {
  type: 'user' | 'agent'
  id: string
  label: string
}

export interface ProjectChatMessage {
  actorUserId?: string | null
  actorDisplayName?: string | null
  generationSource?: 'human' | 'ai' | 'system'
  publicationSource?: 'human' | 'ai' | 'system'
  confirmationState?: 'pending' | 'not_required' | 'authorized' | 'unknown'
  traceRef?: string | null
  traceState?: 'available' | 'restricted' | 'history-unavailable'
  sequenceNumber: number
  messageId: string
  clientMessageId?: string | null
  projectId: string
  taskId?: string | null
  sender: { type: 'user' | 'agent' | 'system'; id: string; name: string }
  type: 'text' | 'agent_status' | 'agent_chunk' | 'system'
  content: string
  metadata: Record<string, unknown>
  triggerMessageId?: string | null
  replyToMessageId?: string | null
  rootMessageId?: string | null
  agentId?: string | null
  runtimeAddress?: RuntimeTaskAddress | null
  status: 'pending' | 'streaming' | 'completed' | 'failed' | 'cancelled'
  createdAt: string
  updatedAt: string
}

function runtimeSequence(message: ProjectChatMessage): bigint {
  const sequence = message.metadata.externalReplyRevision ?? message.metadata.runtime_event_sequence
  return typeof sequence === 'string' && /^[1-9]\d{0,19}$/.test(sequence)
    ? BigInt(sequence)
    : BigInt(0)
}

/** Private stream text belongs only to the viewer's currently authorized source. */
export function losesProjectChatSource(
  previous: ProjectChatMessage | undefined,
  next: ProjectChatMessage,
): boolean {
  return (
    previous?.traceState === 'available' &&
    (next.traceState !== 'available' || previous.traceRef !== next.traceRef)
  )
}

export function acceptsProjectChatMessage(
  previous: ProjectChatMessage,
  incoming: ProjectChatMessage,
  isDelta = false,
): boolean {
  const previousSequence = runtimeSequence(previous)
  const incomingSequence = runtimeSequence(incoming)
  if (previousSequence !== incomingSequence)
    return previousSequence < incomingSequence
  return (
    (!isDelta || incomingSequence === BigInt(0)) &&
    previous.updatedAt <= incoming.updatedAt
  )
}

type AuthorizedMessageSource = Pick<
  ProjectChatMessage,
  'traceRef' | 'traceState' | 'runtimeAddress' | 'metadata' | 'sender' | 'actorUserId' | 'actorDisplayName'
>

function authorizedMessageSource(message: ProjectChatMessage): AuthorizedMessageSource {
  const metadata: Record<string, unknown> = {}
  for (const key of ['workflow_task_title', 'public_execution_reply'] as const) {
    const value = message.metadata[key]
    if (typeof value === 'string') metadata[key] = value
  }
  return {
    // Room broadcasts have public authorship. Restore only the current viewer's exact source.
    sender: message.sender,
    actorUserId: message.actorUserId,
    actorDisplayName: message.actorDisplayName,
    traceRef: message.traceRef,
    traceState: message.traceState,
    runtimeAddress: message.runtimeAddress,
    metadata,
  }
}

function applyAuthorizedMessageSource(
  message: ProjectChatMessage,
  source: AuthorizedMessageSource,
): ProjectChatMessage {
  const metadata = { ...message.metadata }
  delete metadata.workflow_task_title
  delete metadata.public_execution_reply
  return { ...message, ...source, metadata: { ...metadata, ...source.metadata } }
}

/** Reconcile only a current viewer snapshot for the exact retained source. */
export function mergeVerifiedProjectChatSource(
  previous: ProjectChatMessage,
  message: ProjectChatMessage,
  publishedReply?: string,
): ProjectChatMessage {
  if (
    message.messageId !== previous.messageId ||
    message.projectId !== previous.projectId ||
    (message.taskId ?? undefined) !== (previous.taskId ?? undefined) ||
    !message.traceRef ||
    message.traceRef !== previous.traceRef ||
    !message.traceState
  )
    return previous
  if (previous.traceState === 'available' && message.traceState !== 'available') {
    return {
      ...message,
      updatedAt: previous.updatedAt,
      status: previous.status,
      metadata: {
        ...message.metadata,
        externalReplyRevision: previous.metadata.externalReplyRevision,
        runtime_event_sequence: previous.metadata.runtime_event_sequence,
      },
    }
  }
  const source = authorizedMessageSource(message)
  if (typeof publishedReply === 'string')
    source.metadata.public_execution_reply = publishedReply
  return applyAuthorizedMessageSource(previous, source)
}

export interface ProjectChatSubscription {
  messages: ProjectChatMessage[]
  latestSequence: number
  currentUserId: string
  /** Rows replaced by live callbacks during this page read. */
  supersededMessageIds?: string[]
}

export interface LoopItemChangedEvent {
  projectId: string
  itemId: string
  version: number
  reason: 'runtime_status' | 'delivery_finalized' | 'workflow_decision' | string
}

export interface ProjectTranscriptScope {
  projectId: string
  itemId: string
}

function projectTranscriptScopeKey({ projectId, itemId }: ProjectTranscriptScope) {
  return JSON.stringify([projectId, itemId])
}

export type ProjectChatVerifiedMessageKind = 'source' | 'page'

interface VerifiedPageUpdate {
  message: ProjectChatMessage
  kind: ProjectChatVerifiedMessageKind
}

export interface ProjectChatSubscribeOptions {
  previewMessageIds?: string[]
  latestLimit?: number
  onVerifiedPage?: (updates: VerifiedPageUpdate[]) => void
  onVerifiedMessage?: (message: ProjectChatMessage, kind: ProjectChatVerifiedMessageKind) => void
  waitForSourceRootId?: string
}

export interface ProjectChatClient {
  deleteComment?(projectId: string, taskId: string, messageId: string): Promise<{ badges_changed: boolean }>
  publishAssistantMessage?: (input: {
    projectId: string
    taskId: string
    clientMessageId: string
    text: string
    source: { deviceId: string; taskId: string }
  }) => Promise<ProjectChatMessage>
  reconcileExecutionSnapshot?: (
    snapshot: RuntimeExecutionSnapshot,
  ) => Promise<ProjectChatMessage[]>
  subscribe: (
    projectId: string,
    taskId: string | undefined,
    afterSequence: number,
    onMessage: (message: ProjectChatMessage) => void,
    onChunk?: (message: ProjectChatMessage) => void,
    options?: ProjectChatSubscribeOptions,
  ) => Promise<{ snapshot: ProjectChatSubscription; unsubscribe: () => void }>
  send: (input: {
    projectId: string
    taskId?: string
    clientMessageId: string
    text: string
    mentions?: ProjectChatMention[]
    replyToMessageId?: string | null
    model?: string | null
    assistantSource?: { deviceId: string; taskId: string }
    /** Bound local code project chosen by the user for this comment's run. */
    localProjectId?: number | null
  }) => Promise<ProjectChatMessage>
  startAgentResponse: (input: {
    projectId: string
    taskId?: string
    triggerMessageId?: string
    agentId: string
    runtimeDeviceId: string
    runtimeTaskId: string
    prompt?: string
    autoRetry?: boolean
    model?: string | null
  }) => Promise<ProjectChatMessage>
  failAgentResponse: (input: {
    projectId: string
    taskId?: string
    messageId: string
    error?: string
  }) => Promise<ProjectChatMessage>
  executeTaskComment?: (input: {
    humanRequestId?: string
    runnerSelection?: {
      execution_policy?: {
        mode: 'project_pool' | 'fixed' | 'user_select'
        environment_id?: string
      }
      model?: {
        runtime: 'codex' | 'claude_code'
        provider: string
        model_id: string
      }
    }
    projectId: string
    taskId: string
    triggerMessageId: string
    attachmentIds?: number[]
  }, requestRunnerSelection?: ProjectChatClientOptions['requestRunnerSelection']) => Promise<ProjectChatMessage[]>
  continueWegentTask?: (input: {
    projectId: string
    taskId: string
    triggerMessageId: string
    agentId: string
    attachmentIds?: number[]
  }) => Promise<ProjectChatMessage>
  subscribeRuntimeTranscriptChanges?: (
    scope: ProjectTranscriptScope,
    onChange: (event: ProjectTranscriptScope) => void,
  ) => Promise<() => void>
  watchWorkbench?: (
    sessionId: string,
    notify: (kind: 'access' | 'data' | 'ready' | 'resync') => void,
  ) => () => void
  subscribeLoopItemChanges?: (
    onChange: (event: LoopItemChangedEvent) => void,
  ) => Promise<() => void>
  onReconnect?: (callback: () => void) => () => void
  dispose: () => void
}

export interface RuntimeExecutionSnapshot {
  deviceId: string
  taskId: string
  running?: boolean
  completeHistory: boolean
  turns: {
    id: string
    userMessageIds: string[]
    status: 'done' | 'failed' | 'cancelled' | 'running' | 'unknown'
    completedAt?: string | number | null
  }[]
}

interface ProjectChatClientOptions {
  socketBaseUrl: string | (() => string | Promise<string>)
  socketPath: string
  getToken: () => string | null
  account?: SocketAccount
  clientOrigin?: 'wework' | 'web'
  requestRunnerSelection?: (request: unknown) => Promise<unknown>
}

interface SocketAck<T> {
  ok?: boolean
  result?: T
  error?: {
    code?: string
    message?: string
    detail?: { runner_selection_request?: unknown }
  }
}

export function createProjectChatClient(
  options: ProjectChatClientOptions,
): ProjectChatClient {
  const client = createSocketClient({
    socketBaseUrl:
      typeof options.socketBaseUrl === 'function'
        ? options.socketBaseUrl
        : () => options.socketBaseUrl as string,
    path: options.socketPath,
    namespace: NAMESPACE,
    getToken: options.getToken,
    account: options.account,
    auth: { client_origin: options.clientOrigin ?? 'wework' },
    logger: console,
  })
  const chat = bindProjectChatClient(client, options)
  return {
    ...chat,
    dispose() {
      chat.dispose()
      client.dispose()
    },
  }
}

/** Bind project rooms to an existing authenticated runtime socket owned by the host. */
export function bindProjectChatClient(
  client: AuthenticatedSocketClient,
  options: Pick<ProjectChatClientOptions, 'requestRunnerSelection'> = {}
): ProjectChatClient {
  const transcriptObservers = new Map<string, Set<(event: ProjectTranscriptScope) => void>>()
  const onTranscriptChanged = (event: ProjectTranscriptScope) => {
    if (!event || [event.projectId, event.itemId].some(value => typeof value !== 'string' || !value))
      return
    const scope = { projectId: event.projectId, itemId: event.itemId }
    transcriptObservers.get(projectTranscriptScopeKey(scope))?.forEach(listener => listener(scope))
  }
  client.socket.on(RUNTIME_TRANSCRIPT_CHANGED_EVENT, onTranscriptChanged)
  const workbenchLeases = new Map<string, number>()
  const subscriptionLeases = new Map<string, number>()
  const leaveUnusedRoom = (projectId: string, taskId?: string) => {
    if (!subscriptionLeases.has(JSON.stringify([projectId, taskId ?? null])))
      client.socket.emit(UNSUBSCRIBE_EVENT, { projectId, taskId })
  }

  const acquireSubscriptionLease = (projectId: string, taskId?: string) => {
    const key = JSON.stringify([projectId, taskId ?? null])
    subscriptionLeases.set(key, (subscriptionLeases.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (subscriptionLeases.get(key) ?? 1) - 1
      if (remaining > 0) {
        subscriptionLeases.set(key, remaining)
        return
      }
      subscriptionLeases.delete(key)
      leaveUnusedRoom(projectId, taskId)
    }
  }

  return {
    reconcileExecutionSnapshot(snapshot) {
      return emitWithAck<ProjectChatMessage[]>(
        client,
        'wework:project_chat:execution:snapshot',
        {
          ...snapshot,
        },
      )
    },
    async subscribe(projectId, taskId, afterSequence, onMessage, onChunk, options) {
      if (options?.previewMessageIds) {
        // Exact reads are authorized snapshots and never join a live room.
        const ids = new Set(options.previewMessageIds)
        const snapshot = await emitWithAck<ProjectChatSubscription>(client, SUBSCRIBE_EVENT, {
          projectId,
          taskId,
          afterSequence,
          messageIds: [...ids],
        })
        const messages = snapshot.messages.filter(
          row =>
            row.projectId === projectId &&
            (row.taskId ?? undefined) === taskId &&
            ids.has(row.messageId),
        )
        return { snapshot: { ...snapshot, messages }, unsubscribe: () => undefined }
      }
      await client.ensureConnected()
      const pageOptions = options?.latestLimit ? { limit: options.latestLimit } : {}
      const releaseSubscriptionLease = acquireSubscriptionLease(
        projectId,
        taskId,
      )
      let subscribed = false
      let active = true
      const revisions = new Map<string, number>()
      const latestMessages = new Map<string, ProjectChatMessage>()
      const resolvedSources = new Map<
        string,
        { source: AuthorizedMessageSource; connectionRevision: number }
      >()
      const sourceReads = new Map<string, Promise<void>>()
      const rootId = options?.waitForSourceRootId
      const pendingThreadReads = rootId ? new Set<string>() : undefined
      const returnedMessageIds = rootId ? new Set<string>() : undefined
      let wakeThreadRead: (() => void) | undefined
      const pendingCompletions = new Map<string, string>()
      let reconnectRevision = 0
      let liveDuringPage: Set<string> | undefined = new Set()
      const receiveVerifiedMessage = (
        message: ProjectChatMessage,
        kind: ProjectChatVerifiedMessageKind,
      ) => {
        if (options?.onVerifiedMessage) options.onVerifiedMessage(message, kind)
        else onMessage(message)
      }
      const retireSourceRead = (messageId: string) => {
        sourceReads.delete(messageId)
        if (pendingThreadReads?.delete(messageId)) wakeThreadRead?.()
      }
      const isThreadMessage = (message: ProjectChatMessage) =>
        message.messageId === rootId || message.rootMessageId === rootId
      const resolveSource = (message: ProjectChatMessage, revision: number) => {
        const { messageId, traceRef } = message
        if (!traceRef) return
        if (message.status === 'completed') pendingCompletions.set(messageId, traceRef)
        const connectedRevision = reconnectRevision
        // Resolve this viewer's exact persisted source; the first message's
        // sequence zero cursor otherwise selects the newest history page.
        const read = emitWithAck<ProjectChatSubscription>(
          client,
          SUBSCRIBE_EVENT,
          {
            projectId,
            taskId,
            messageId: message.messageId,
            afterSequence: message.sequenceNumber - 1,
            limit: 1,
          },
        )
          .then((snapshot) => {
            if (!active) {
              leaveUnusedRoom(projectId, taskId)
              return
            }
            const superseded =
              connectedRevision !== reconnectRevision ||
              (revisions.get(message.messageId) ?? 0) !== revision
            const resolved = snapshot.messages.find(
              (row) =>
                row.messageId === message.messageId &&
                row.projectId === projectId &&
                (row.taskId ?? undefined) === taskId,
            )
            console.debug('[Project chat source] Exact message read', JSON.stringify({
              messageId: message.messageId,
              matched: Boolean(resolved),
              superseded,
              traceMatches: resolved?.traceRef === message.traceRef,
              traceState: resolved?.traceState,
              hasRuntimeAddress: Boolean(resolved?.runtimeAddress),
              hasWorkflowTitle: Boolean(resolved?.metadata.workflow_task_title),
              liveSequence: latestMessages.get(message.messageId)?.metadata.runtime_event_sequence,
            }))
            if (superseded) return
            const latest = latestMessages.get(message.messageId)
            if (
              resolved &&
              latest &&
              resolved.traceRef === message.traceRef &&
              latest.traceRef === message.traceRef
            ) {
              const source = authorizedMessageSource(resolved)
              resolvedSources.set(message.messageId, {
                source,
                connectionRevision: connectedRevision,
              })
              const refreshed = mergeVerifiedProjectChatSource(latest, resolved)
              if (typeof source.metadata.public_execution_reply === 'string')
                pendingCompletions.delete(messageId)
              latestMessages.set(messageId, refreshed)
              receiveVerifiedMessage(refreshed, 'source')
            }
          })
          .catch((error) => {
            if (active)
              console.warn(
                '[Wework] Failed to resolve project chat source',
                error,
              )
          })
          .finally(() => {
            if (sourceReads.get(message.messageId) === read)
              retireSourceRead(message.messageId)
          })
        sourceReads.set(message.messageId, read)
        if (
          pendingThreadReads &&
          returnedMessageIds?.has(message.messageId) &&
          isThreadMessage(message)
        ) {
          pendingThreadReads.add(message.messageId)
          wakeThreadRead?.()
        }
      }
      const inScope = (message: ProjectChatMessage) =>
        message.projectId === projectId &&
        (message.taskId ?? undefined) === taskId
      const handler = (message: ProjectChatMessage) => {
        if (!inScope(message)) return
        const previous = latestMessages.get(message.messageId)
        const accepted = !previous || acceptsProjectChatMessage(previous, message)
        if (message.metadata.externalInvocation === true) {
          console.debug(
            '[Project chat] External reply received',
            JSON.stringify({
              messageId: message.messageId,
              revision: message.metadata.externalReplyRevision,
              previousRevision: previous?.metadata.externalReplyRevision,
              contentLength: message.content.length,
              accepted,
            }),
          )
        }
        if (!accepted) return
        liveDuringPage?.add(message.messageId)
        const revision = (revisions.get(message.messageId) ?? 0) + 1
        revisions.set(message.messageId, revision)
        retireSourceRead(message.messageId)
        resolvedSources.delete(message.messageId)
        latestMessages.set(message.messageId, message)
        onMessage(message)
        if (message.traceState === 'restricted') resolveSource(message, revision)
      }
      const chunkHandler = (message: ProjectChatMessage) => {
        if (!inScope(message)) return
        const cachedSource = resolvedSources.get(message.messageId)
        const source =
          cachedSource?.connectionRevision === reconnectRevision ? cachedSource.source : undefined
        const latest =
          source && source.traceRef === message.traceRef
            ? applyAuthorizedMessageSource(message, source)
            : message
        const previous = latestMessages.get(message.messageId)
        const isDelta = message.metadata.contentMode !== 'snapshot'
        if (previous && !acceptsProjectChatMessage(previous, message, isDelta))
          return
        liveDuringPage?.add(message.messageId)
        latestMessages.set(message.messageId, {
          ...latest,
          content: isDelta && !losesProjectChatSource(previous, latest)
            ? `${previous?.content ?? ''}${latest.content}`
            : latest.content,
        })
        onChunk?.(latest)
        // Streaming can be the first event carrying a Runtime binding. One
        // lookup per source avoids issuing a database read for every token.
        if (
          message.traceRef &&
          message.traceState === 'restricted' &&
          source?.traceRef !== message.traceRef &&
          !sourceReads.has(message.messageId)
        )
          resolveSource(message, revisions.get(message.messageId) ?? 0)
      }
      const acceptAuthorizedPage = (
        messages: ProjectChatMessage[],
        notify: boolean,
        receivedDuringRead: Set<string>,
      ) => {
        const effective: ProjectChatMessage[] = []
        const updates: VerifiedPageUpdate[] = []
        const supersededMessageIds: string[] = []
        for (const message of messages) {
          if (!inScope(message)) continue
          const key = message.messageId
          const previous = latestMessages.get(key)
          const accepted = !previous || acceptsProjectChatMessage(previous, message)
          if (
            previous &&
            receivedDuringRead.has(key) &&
            (!accepted || acceptsProjectChatMessage(message, previous))
          ) {
            // A delayed page cannot authorize an equal or newer room update.
            // Revalidate any pending exact read against that current update.
            effective.push(previous)
            supersededMessageIds.push(key)
            if (
              previous.traceRef &&
              ((previous.traceState !== 'available' && sourceReads.has(key)) ||
                (previous.status === 'completed' &&
                  pendingCompletions.get(key) === previous.traceRef))
            ) {
              const revision = (revisions.get(key) ?? 0) + 1
              revisions.set(key, revision)
              resolveSource(previous, revision)
            }
            continue
          }
          if (!accepted && (!message.traceRef || message.traceRef !== previous.traceRef))
            continue
          const cachedSource = resolvedSources.get(key)?.source
          const published =
            cachedSource?.traceRef === message.traceRef
              ? cachedSource?.metadata.public_execution_reply
              : undefined
          const current = accepted
            ? message
            : mergeVerifiedProjectChatSource(
                previous!,
                message,
                typeof published === 'string' ? published : undefined,
              )
          const source = authorizedMessageSource(current)
          const revision = (revisions.get(key) ?? 0) + 1
          revisions.set(key, revision)
          retireSourceRead(key)
          if (source.traceRef)
            resolvedSources.set(key, { source, connectionRevision: reconnectRevision })
          else resolvedSources.delete(key)
          latestMessages.set(key, current)
          effective.push(current)
          if (notify) {
            const kind = accepted ? 'page' : 'source'
            if (options?.onVerifiedPage) updates.push({ message: current, kind })
            else receiveVerifiedMessage(current, kind)
          }
          // A page can supersede the read without including the public reply.
          // Keep resolving that same completion until a fresh viewer read supplies it.
          const pendingTrace = pendingCompletions.get(key)
          if (!pendingTrace) continue
          if (
            current.status !== 'completed' ||
            pendingTrace !== current.traceRef ||
            (current.traceState !== 'available' && current.traceState !== 'restricted') ||
            typeof current.metadata.public_execution_reply === 'string'
          ) {
            pendingCompletions.delete(key)
          } else {
            resolveSource(current, revision)
          }
        }
        if (updates.length) options?.onVerifiedPage?.(updates)
        return { messages: effective, supersededMessageIds }
      }
      const reconnectHandler = () => {
        if (!subscribed) return
        const revision = ++reconnectRevision
        const receivedDuringRead = new Set<string>()
        liveDuringPage = receivedDuringRead
        sourceReads.clear()
        pendingThreadReads?.clear()
        wakeThreadRead?.()
        void emitWithAck<ProjectChatSubscription>(client, SUBSCRIBE_EVENT, {
          projectId,
          taskId,
          afterSequence: 0,
          ...pageOptions,
        })
          .then((snapshot) => {
            if (!active) {
              leaveUnusedRoom(projectId, taskId)
              return
            }
            if (reconnectRevision === revision) {
              liveDuringPage = undefined
              acceptAuthorizedPage(snapshot.messages, true, receivedDuringRead)
              wakeThreadRead?.()
            }
          })
          .catch((error) => {
            if (reconnectRevision === revision) {
              liveDuringPage = undefined
              wakeThreadRead?.()
            }
            console.warn(
              '[Wework] Failed to refresh project chat after reconnect',
              error,
            )
          })
      }
      client.socket.on(CREATED_EVENT, handler)
      client.socket.on(AGENT_CHUNK_EVENT, chunkHandler)
      client.socket.on('connect', reconnectHandler)
      try {
        const snapshot = await emitWithAck<ProjectChatSubscription>(
          client,
          SUBSCRIBE_EVENT,
          {
            projectId,
            taskId,
            afterSequence,
            ...pageOptions,
          },
        )
        subscribed = true
        const receivedDuringRead = liveDuringPage!
        liveDuringPage = undefined
        let { messages, supersededMessageIds } = acceptAuthorizedPage(snapshot.messages, false, receivedDuringRead)
        if (pendingThreadReads && returnedMessageIds) {
          for (const message of messages) {
            returnedMessageIds.add(message.messageId)
            if (isThreadMessage(message) && sourceReads.has(message.messageId))
              pendingThreadReads.add(message.messageId)
          }
          // Replacements and settlements wake the one-shot action. Never use
          // an obsolete read as a completion signal for a current source.
          const deadline = Date.now() + ACK_TIMEOUT_MS
          while (pendingThreadReads.size || liveDuringPage) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) throw new Error('Project chat thread source timed out')
            let timer: ReturnType<typeof setTimeout> | undefined
            try {
              await new Promise<void>((resolve, reject) => {
                wakeThreadRead = resolve
                timer = setTimeout(
                  () => reject(new Error('Project chat thread source timed out')),
                  remaining,
                )
              })
            } finally {
              clearTimeout(timer)
              wakeThreadRead = undefined
            }
          }
          messages = messages.map(message => latestMessages.get(message.messageId) ?? message)
        }
        return {
          snapshot: { ...snapshot, messages, supersededMessageIds },
          unsubscribe: () => {
            active = false
            client.socket.off(CREATED_EVENT, handler)
            client.socket.off(AGENT_CHUNK_EVENT, chunkHandler)
            client.socket.off('connect', reconnectHandler)
            releaseSubscriptionLease()
          },
        }
      } catch (error) {
        active = false
        client.socket.off(CREATED_EVENT, handler)
        client.socket.off(AGENT_CHUNK_EVENT, chunkHandler)
        client.socket.off('connect', reconnectHandler)
        releaseSubscriptionLease()
        throw error
      }
    },
    async send(input) {
      if (input.assistantSource)
        throw new Error(
          'Assistant publication provenance requires the activity transport',
        )
      return emitWithAck<ProjectChatMessage>(client, SEND_EVENT, {
        projectId: input.projectId,
        taskId: input.taskId,
        clientMessageId: input.clientMessageId,
        content: input.text,
        mentions: input.mentions ?? [],
        replyToMessageId: input.replyToMessageId ?? null,
        model: input.model ?? null,
      })
    },
    startAgentResponse(input) {
      return emitWithAck<ProjectChatMessage>(client, AGENT_START_EVENT, {
        projectId: input.projectId,
        taskId: input.taskId,
        triggerMessageId: input.triggerMessageId,
        agentId: input.agentId,
        runtimeDeviceId: input.runtimeDeviceId,
        runtimeTaskId: input.runtimeTaskId,
        prompt: input.prompt,
        autoRetry: input.autoRetry ?? false,
        model: input.model ?? null,
      })
    },
    failAgentResponse(input) {
      return emitWithAck<ProjectChatMessage>(client, AGENT_FAILED_EVENT, input)
    },
    async executeTaskComment(input, requestRunnerSelection = options.requestRunnerSelection) {
      try {
        return await emitWithAck<ProjectChatMessage[]>(
          client,
          'wework:project_chat:comment:execute',
          input,
          90_000,
        )
      } catch (error) {
        const request = (
          error as { detail?: { runner_selection_request?: unknown } }
        ).detail?.runner_selection_request
        if (!request || !requestRunnerSelection || input.runnerSelection) throw error
        const runnerSelection = await requestRunnerSelection(request)
        return emitWithAck<ProjectChatMessage[]>(
          client,
          'wework:project_chat:comment:execute',
          { ...input, runnerSelection },
          90_000,
        )
      }
    },
    async continueWegentTask(input) {
      const messages = await emitWithAck<ProjectChatMessage[]>(
        client,
        'wework:project_chat:comment:execute',
        input,
        90_000,
      )
      const message = messages.find(
        (message) => message.agentId === input.agentId,
      )
      if (!message)
        throw new Error('The saved comment did not start an agent response')
      return message
    },
    async subscribeRuntimeTranscriptChanges(scope, onChange) {
      const key = projectTranscriptScopeKey(scope)
      const observers = transcriptObservers.get(key) ?? new Set()
      transcriptObservers.set(key, observers)
      const listener = (event: ProjectTranscriptScope) => onChange(event)
      observers.add(listener)
      const unsubscribe = () => {
        observers.delete(listener)
        if (observers.size === 0 && transcriptObservers.get(key) === observers)
          transcriptObservers.delete(key)
      }
      try {
        await client.ensureConnected()
      } catch (error) {
        unsubscribe()
        throw error
      }
      return unsubscribe
    },
    watchWorkbench(sessionId, notify) {
      const event = 'wework:workbench:invalidate'
      let rooms: string[] = []
      let disposed = false
      let generation = 0
      const release = (channels: string[]) => {
        const leaving = channels.filter((channel) => !workbenchLeases.has(channel))
        if (leaving.length) client.socket.emit('wework:workbench:unwatch', leaving)
      }
      const changed = ({ channel }: { channel: string }) => {
        if (rooms.includes(channel))
          notify(channel.startsWith('workbench:data:') ? 'data' : 'access')
      }
      const join = async () => {
        const revision = ++generation
        try {
          const joined = await emitWithAck<string[]>(client, 'wework:workbench:watch', {
            sessionId,
          })
          if (disposed) return release(joined)
          if (revision !== generation) return
          if (!rooms.length) {
            rooms = joined
            for (const channel of rooms)
              workbenchLeases.set(channel, (workbenchLeases.get(channel) ?? 0) + 1)
          }
          notify(revision === 1 ? 'ready' : 'resync')
        } catch {
          if (!disposed && revision === generation) notify('access')
        }
      }
      client.socket.on(event, changed)
      const off = client.onReconnect(() => {
        void join()
      })
      void join()
      return () => {
        if (disposed) return
        disposed = true
        off()
        client.socket.off(event, changed)
        for (const channel of rooms) {
          const count = workbenchLeases.get(channel) ?? 0
          if (count <= 1) workbenchLeases.delete(channel)
          else workbenchLeases.set(channel, count - 1)
        }
        release(rooms)
      }
    },
    async subscribeLoopItemChanges(onChange) {
      const handler = (event: LoopItemChangedEvent) => {
        console.debug('[Wework] Loop-item change received', {
          projectId: event.projectId,
          itemId: event.itemId,
          version: event.version,
          reason: event.reason,
        })
        onChange(event)
      }
      client.socket.on(LOOP_ITEM_CHANGED_EVENT, handler)
      const unsubscribe = () => {
        client.socket.off(LOOP_ITEM_CHANGED_EVENT, handler)
      }
      try {
        await client.ensureConnected()
      } catch (error) {
        unsubscribe()
        throw error
      }
      return unsubscribe
    },
    onReconnect(callback) {
      return client.onReconnect(callback)
    },
    dispose() {
      client.socket.off(RUNTIME_TRANSCRIPT_CHANGED_EVENT, onTranscriptChanged)
      transcriptObservers.clear()
    },
  }
}

async function emitWithAck<T>(
  client: AuthenticatedSocketClient,
  event: string,
  payload: Record<string, unknown>,
  timeoutMs = ACK_TIMEOUT_MS,
): Promise<T> {
  await client.ensureConnected()
  return new Promise<T>((resolve, reject) => {
    const timeout = globalThis.setTimeout(
      () => reject(new Error(`${event} timed out`)),
      timeoutMs,
    )
    client.socket.emit(event, payload, (ack: SocketAck<T> | undefined) => {
      globalThis.clearTimeout(timeout)
      if (!ack || ack.ok === false || ack.error) {
        reject(
          Object.assign(
            new Error(ack?.error?.message || 'Project chat request failed'),
            {
              detail: ack?.error?.detail,
              code: ack?.error?.code,
            },
          ),
        )
        return
      }
      resolve(ack.result as T)
    })
  })
}
