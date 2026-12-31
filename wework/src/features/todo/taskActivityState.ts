import { createE2ELifecycleTrace } from '@/e2e/lifecycleTrace'
import { ApiError } from '@/api/http'
import type { ProjectChatClient, ProjectChatMessage } from '@/api/backend/projectChatSocket'
import type {
  CloudLoopItem,
  CloudProject,
  LoopItemTaskBinding,
  createDeliveryApi,
} from '@/api/deliveries'
import type { ProjectChatAgent, createProjectChatAgentApi } from '@/api/projectChatAgents'
import type { useNotificationEntity } from '@/features/notifications/NotificationEntityContext'
import { notificationCommentFocus } from '@/features/notifications/notificationCommentFocus'
import { isVersionConflict } from './taskActivityHelpers'
import { isExecutionTerminal } from './executionStatus'
import { TaskActivityMessages } from './taskActivityMessages'
import {
  mergeVerifiedProjectChatSource,
  type ProjectChatVerifiedMessageKind,
} from '@wegent/chat-core'

type DeliveryApi = ReturnType<typeof createDeliveryApi> | undefined
type AgentApi = ReturnType<typeof createProjectChatAgentApi> | undefined
export interface TaskActivityInput {
  lifecycleTrace?: { issueTimeline: boolean; linear: boolean }
  task: CloudLoopItem
  bindings: LoopItemTaskBinding[]
  notification: ReturnType<typeof useNotificationEntity>
  devices: Parameters<typeof notificationCommentFocus>[3]
  store: CloudProject['project_store']
  onTaskRead?(task: CloudLoopItem): void
  onTaskUpdated?(task: CloudLoopItem): void
  onRefreshExecutionArtifacts?(propagateFailure?: boolean): void | Promise<void>
  t(key: string): string
}
interface ActivitySnapshot {
  messages: ProjectChatMessage[]
  discussionStructureMessages: ProjectChatMessage[]
  projectChatAgents: ProjectChatAgent[]
  chatCurrentUserId: string | null
  loading: boolean
  sending: boolean
  loadedVersion: number | null
  error: string | null
  badgeRefreshError: string | null
  refreshError: string | null
  readError: string | null
  notificationFocus: { requestId: string; commentId: string | null } | null
}

export function createTaskActivityState(
  client: ProjectChatClient | undefined,
  api: DeliveryApi,
  agentApi: AgentApi,
  projectId: string,
  issueId: string
) {
  const lifecycleTrace = createE2ELifecycleTrace('TaskActivityView')
  const messageStore = new TaskActivityMessages()
  let messageView = messageStore.snapshot()
  let structureView = messageView
  type ActivityFields = Omit<ActivitySnapshot, 'messages' | 'discussionStructureMessages'>
  let fields: ActivityFields = {
    projectChatAgents: [],
    chatCurrentUserId: null,
    sending: false,
    loading: Boolean(client),
    loadedVersion: null,
    error: null,
    badgeRefreshError: null,
    refreshError: null,
    readError: null,
    notificationFocus: null,
  }
  const createSnapshot = (): ActivitySnapshot => {
    const messages = messageView
    const structure = structureView
    return {
      ...fields,
      get messages() {
        return messages()
      },
      get discussionStructureMessages() {
        return structure()
      },
    }
  }
  let snapshot = createSnapshot()
  const observers = new Map<() => void, TaskActivityInput>()
  let input: TaskActivityInput | undefined
  let generation = 0
  let started = false
  let feedVersion: number | null = null
  let feedGeneration = 0
  let unsubscribeFeed: (() => void) | undefined
  let notificationKey: string | undefined
  let notificationCallback: ((messageId: string) => void) | undefined
  const pendingSends = new Set<object>()
  const seenTerminalMessages = new Set<string>()
  let pendingTerminalRefresh: ProjectChatMessage | undefined
  let badgeRefreshAttempt = 0
  let terminalRefreshAttempt = 0
  let terminalRecoveryRequired = false
  const bindingAddressFirstSeen = new Map<string, number>()
  let bindingAddressSequence = 0
  let terminalCoverageThrough: number | undefined
  let failedTerminalInput:
    | {
        generation: number
        version: number
        status: CloudLoopItem['status']
        devices: TaskActivityInput['devices']
        refresh: TaskActivityInput['onRefreshExecutionArtifacts']
      }
    | undefined
  const requestedBindings = new Set<string>()
  let indexedBindings: TaskActivityInput['bindings'] | undefined
  let boundTasks = new Map<string, Set<string>>()
  const active = () => observers.size > 0
  const taskUpdated = (updated: CloudLoopItem) => {
    if (active() && input && updated.version >= input.task.version) input.onTaskUpdated?.(updated)
  }
  const publish = (next: Partial<ActivityFields>) => {
    fields = { ...fields, ...next }
    snapshot = createSnapshot()
    observers.forEach((_, listener) => listener())
  }
  const reportError = (error: string | null) => {
    if (active()) publish({ error })
  }
  function locateNotification() {
    const current = input
    const notification = current?.notification
    if (
      !current ||
      !notification ||
      notification.projectId !== projectId ||
      notification.issueId !== issueId ||
      notification.store !== current.store
    ) {
      notificationKey = undefined
      notificationCallback = undefined
      if (snapshot.notificationFocus) publish({ notificationFocus: null })
      return
    }
    const commentId = notificationCommentFocus(
      messageStore.notificationCandidates(notification.sourceMessageIds, issueId),
      notification.address,
      notification.sourceMessageIds,
      current.devices
    )
    const key = JSON.stringify([notification.id, notification.sourceMessageIds, commentId])
    if (key === notificationKey && notification.onFocusedMessage === notificationCallback) return
    notificationKey = key
    notificationCallback = notification.onFocusedMessage
    const previous = snapshot.notificationFocus
    if (previous?.requestId !== notification.id || previous.commentId !== commentId) {
      // Reveal the public Issue comment without giving the renderer a native execution address.
      publish({ notificationFocus: { requestId: notification.id, commentId } })
    }
    console.debug('[Wework] Notification comment location resolved', {
      requestId: notification.id,
      sourceMessageIds: JSON.stringify(notification.sourceMessageIds ?? []),
      commentId,
    })
    if (commentId) notification.onFocusedMessage?.(commentId)
  }
  function observeMessageBatch(messages: ProjectChatMessage[]) {
    for (const message of messages) {
      if (message.taskId !== issueId || message.sender.type !== 'agent') continue
      if (message.runtimeAddress) {
        const { deviceId, taskId } = message.runtimeAddress
        const key = `${deviceId}:${taskId}`
        if (!bindingAddressFirstSeen.has(key))
          bindingAddressFirstSeen.set(key, ++bindingAddressSequence)
      }
      if (isExecutionTerminal(message.status) && !seenTerminalMessages.has(message.messageId)) {
        seenTerminalMessages.add(message.messageId)
        pendingTerminalRefresh = message
        failedTerminalInput = undefined
      }
    }
  }
  const canRetryTerminal = (current: TaskActivityInput) =>
    !failedTerminalInput ||
    failedTerminalInput.generation !== generation ||
    failedTerminalInput.version !== current.task.version ||
    failedTerminalInput.status !== current.task.status ||
    failedTerminalInput.devices !== current.devices ||
    failedTerminalInput.refresh !== current.onRefreshExecutionArtifacts
  function refreshExecutionFacts() {
    const current = input
    if (!current || !active()) return
    const epoch = generation
    if (
      api?.getLoopItem &&
      (current.task.status !== 'completed' || terminalRecoveryRequired) &&
      pendingTerminalRefresh &&
      canRetryTerminal(current)
    ) {
      // The issue and artifact endpoints return the whole current state. A
      // history batch needs one refresh, even when several messages completed.
      const terminal = pendingTerminalRefresh
      pendingTerminalRefresh = undefined
      failedTerminalInput = undefined
      const attempt = ++terminalRefreshAttempt
      const refresh = current.onRefreshExecutionArtifacts
      const isCurrent = () => active() && generation === epoch && terminalRefreshAttempt === attempt
      // This full artifact read covers bindings known when the request starts.
      // A distinct runtime address arriving later may still need its own read.
      terminalCoverageThrough = bindingAddressSequence
      console.info('[Wework] Task activity terminal AI message received; refreshing task', {
        taskId: issueId,
        messageId: terminal.messageId,
        messageStatus: terminal.status,
        runtimeDeviceId: terminal.runtimeAddress?.deviceId,
        runtimeTaskId: terminal.runtimeAddress?.taskId,
      })
      void Promise.all([
        api.getLoopItem(issueId).then(updated => {
          if (isCurrent() && input?.onRefreshExecutionArtifacts === refresh)
            input?.onTaskUpdated?.(updated)
        }),
        Promise.resolve().then(() => {
          if (isCurrent()) return refresh?.(true)
        }),
      ])
        .then(() => {
          if (isCurrent()) {
            if (input?.onRefreshExecutionArtifacts !== refresh)
              throw new DOMException('Execution artifact read scope changed', 'AbortError')
            terminalRecoveryRequired = false
            terminalCoverageThrough = undefined
            if (snapshot.refreshError) publish({ refreshError: null })
          }
        })
        .catch(cause => {
          // A newer whole-state refresh supersedes older failures. Binding and
          // delivery refreshes can resubscribe on their own, so wait for a new
          // terminal message or a changed task, device list or observation.
          if (terminalRefreshAttempt !== attempt) return
          terminalCoverageThrough = undefined
          terminalRecoveryRequired = true
          if (!pendingTerminalRefresh) {
            pendingTerminalRefresh = terminal
            failedTerminalInput = {
              generation: epoch,
              version: current.task.version,
              status: current.task.status,
              devices: current.devices,
              refresh,
            }
          }
          if (isCurrent()) {
            console.warn('[Wework] Task activity execution refresh failed', {
              taskId: issueId,
              messageId: terminal.messageId,
              errorName: cause instanceof Error ? cause.name : typeof cause,
              ...(cause instanceof ApiError ? { status: cause.status } : {}),
            })
            publish({ refreshError: current.t('workbench.project_chat_execution_refresh_failed') })
            // The issue response may already have changed the observation
            // before the other read failed. Retry on that changed input once.
            if (input && canRetryTerminal(input))
              queueMicrotask(() => {
                if (isCurrent() && input && canRetryTerminal(input)) refreshExecutionFacts()
              })
          }
        })
      return
    }
    if (!current.onRefreshExecutionArtifacts) return
    let missing: ProjectChatMessage['runtimeAddress']
    if (indexedBindings !== current.bindings) {
      indexedBindings = current.bindings
      boundTasks = new Map()
      for (const binding of current.bindings) {
        const tasks = boundTasks.get(binding.device_id) ?? new Set<string>()
        tasks.add(binding.task_id)
        boundTasks.set(binding.device_id, tasks)
      }
    }
    for (const address of messageStore.runtimeAddresses()) {
      const key = address.deviceId + ':' + address.taskId
      const firstSeen = bindingAddressFirstSeen.get(key)
      if (
        !boundTasks.get(address.deviceId)?.has(address.taskId) &&
        !requestedBindings.has(key) &&
        !(
          terminalCoverageThrough !== undefined &&
          firstSeen !== undefined &&
          firstSeen <= terminalCoverageThrough
        )
      ) {
        missing = address
        break
      }
    }
    if (!missing) return
    const key = `${missing.deviceId}:${missing.taskId}`
    requestedBindings.add(key)
    void Promise.resolve()
      .then(() => {
        if (active() && generation === epoch) return input?.onRefreshExecutionArtifacts?.()
        requestedBindings.delete(key)
      })
      .catch(() => requestedBindings.delete(key))
  }
  const hasBody = new WeakMap<ProjectChatMessage, boolean>()
  function changedBodyVisibility(previous: ProjectChatMessage, chunk: ProjectChatMessage) {
    const current = messageStore.get(previous.messageId)
    if (!current || current === previous) return false
    const before = hasBody.get(previous) ?? /\S/.test(previous.content)
    const after =
      current.content === previous.content
        ? before
        : chunk.metadata.contentMode === 'snapshot'
          ? /\S/.test(current.content)
          : before || /\S/.test(chunk.content)
    hasBody.set(current, after)
    return before !== after
  }
  function receiveMessages(
    incoming: ProjectChatMessage[],
    previousChunkMessage?: ProjectChatMessage,
    verifiedKind?: ProjectChatVerifiedMessageKind,
    chunk?: ProjectChatMessage
  ) {
    if (!active()) return
    const previous = verifiedKind === 'source' ? messageStore.get(incoming[0].messageId) : undefined
    const verified = previous && mergeVerifiedProjectChatSource(previous, incoming[0])
    if (previous && verified === previous) return
    observeMessageBatch(verified ? [verified] : incoming)
    if (verified) messageStore.set(verified)
    else
      messageStore.merge(
        incoming,
        verifiedKind === 'page' ? new Set(incoming.map(message => message.messageId)) : undefined
      )
    messageView = messageStore.snapshot()
    // A stream changes discussion membership only when its body becomes visible or empty.
    if (
      previousChunkMessage?.status !== 'streaming' ||
      !chunk ||
      changedBodyVisibility(previousChunkMessage, chunk)
    ) {
      structureView = messageView
    }
    publish({})
    locateNotification()
    refreshExecutionFacts()
  }
  function subscribeFeed() {
    if (!client || !input || feedVersion === input.task.version) return
    feedVersion = input.task.version
    const version = feedVersion
    messageStore.beginSubscription()
    const epoch = ++feedGeneration
    unsubscribeFeed?.()
    unsubscribeFeed = undefined
    const liveMessageIds = new Set<string>()
    void client
      .subscribe(
        projectId,
        issueId,
        0,
        message => {
          if (epoch !== feedGeneration || !active()) return
          if (!unsubscribeFeed) liveMessageIds.add(message.messageId)
          receiveMessages([message])
        },
        chunk => {
          if (epoch !== feedGeneration || !active()) return
          if (!unsubscribeFeed) liveMessageIds.add(chunk.messageId)
          const existing = messageStore.get(chunk.messageId)
          receiveMessages(
            [
              existing
                ? {
                    ...existing,
                    content:
                      chunk.metadata.contentMode === 'snapshot'
                        ? chunk.content
                        : `${existing.content}${chunk.content}`,
                    status: 'streaming',
                    updatedAt: chunk.updatedAt,
                  }
                : chunk,
            ],
            existing,
            undefined,
            chunk
          )
        },
        {
          onVerifiedMessage: (message, kind) => {
            if (epoch !== feedGeneration || !active()) return
            if (!unsubscribeFeed) liveMessageIds.add(message.messageId)
            receiveMessages([message], undefined, kind)
          },
        }
      )
      .then(subscription => {
        if (epoch !== feedGeneration) {
          subscription.unsubscribe()
          return
        }
        unsubscribeFeed = subscription.unsubscribe
        const supersededIds = new Set(subscription.snapshot.supersededMessageIds)
        const incoming = subscription.snapshot.messages.filter(
          message => !supersededIds.has(message.messageId) || !liveMessageIds.has(message.messageId)
        )
        const verifiedSourceIds = new Set(
          incoming.map(message => message.messageId).filter(id => !liveMessageIds.has(id))
        )
        liveMessageIds.clear()
        observeMessageBatch(incoming)
        messageStore.merge(incoming, verifiedSourceIds)
        messageView = messageStore.snapshot()
        structureView = messageView
        publish({
          chatCurrentUserId: subscription.snapshot.currentUserId,
          loading: false,
          loadedVersion: version,
        })
        if (active()) {
          locateNotification()
          refreshExecutionFacts()
        }
      })
      .catch(cause => {
        if (epoch !== feedGeneration) return
        publish({
          loading: false,
          error:
            cause instanceof Error
              ? cause.message
              : (input?.t('workbench.project_chat_load_failed') ?? ''),
        })
      })
  }
  function start() {
    if (started) return
    started = true
    const epoch = generation
    if (agentApi)
      void agentApi
        .list(projectId)
        .then(projectChatAgents => {
          if (epoch === generation) publish({ projectChatAgents })
        })
        .catch(cause => {
          if (epoch === generation)
            reportError(
              cause instanceof Error
                ? cause.message
                : (input?.t('workbench.project_chat_agents_load_failed') ?? '')
            )
        })
  }
  async function changeTask(action: 'accept' | 'approve' | 'reject', reason?: string) {
    const current = input
    if (!api || !current || !active()) return
    const epoch = generation
    const isCurrent = () => active() && generation === epoch
    reportError(null)
    try {
      let updated: CloudLoopItem
      if (action === 'accept') {
        try {
          updated = await api.updateLoopItem(issueId, {
            version: current.task.version,
            status: 'completed',
          })
        } catch (cause) {
          if (!isVersionConflict(cause)) throw cause
          const latest = await api.getLoopItem(issueId)
          if (!isCurrent()) return
          updated =
            latest.status === 'completed'
              ? latest
              : await api.updateLoopItem(issueId, {
                  version: latest.version,
                  status: 'completed',
                })
        }
      } else if (action === 'approve') {
        updated = await api.approveLoopItemRun(projectId, issueId, current.task.version)
      } else {
        updated = await api.rejectLoopItemRun(projectId, issueId, current.task.version, reason)
      }
      if (isCurrent()) input?.onTaskUpdated?.(updated)
    } catch (cause) {
      if (isCurrent())
        reportError(
          cause instanceof Error
            ? cause.message
            : current.t(
                action === 'accept'
                  ? 'workbench.task_activity_accept_failed'
                  : action === 'approve'
                    ? 'workbench.task_activity_approve_failed'
                    : 'workbench.task_activity_reject_failed'
              )
        )
    }
  }
  return {
    getSnapshot: () => snapshot,
    beginSend() {
      const operation = {}
      pendingSends.add(operation)
      publish({ sending: true })
      return () => {
        pendingSends.delete(operation)
        publish({ sending: pendingSends.size > 0 })
      }
    },
    subscribe(listener: () => void, next: TaskActivityInput) {
      observers.set(listener, next)
      input = next
      lifecycleTrace.update({
        taskId: issueId,
        projectId,
        ...next.lifecycleTrace,
        clientReady: Boolean(client),
        executionSupport: Boolean(client?.executeTaskComment),
      })
      start()
      subscribeFeed()
      locateNotification()
      refreshExecutionFacts()
      return () => {
        observers.delete(listener)
        input = [...observers.values()].at(-1) ?? input
        queueMicrotask(() => {
          if (active()) return
          lifecycleTrace.dispose()
          generation++
          feedGeneration++
          unsubscribeFeed?.()
          unsubscribeFeed = undefined
          feedVersion = null
          started = false
          notificationKey = undefined
        })
      }
    },
    captureScope() {
      const epoch = generation
      return () => active() && generation === epoch
    },
    acceptTask: () => changeTask('accept'),
    approveTaskRun: () => changeTask('approve'),
    rejectTaskRun: (reason?: string) => changeTask('reject', reason),
    async deleteComment(id: string) {
      if (!client?.deleteComment) throw new Error('Comment deletion unavailable')
      const { badges_changed } = await client.deleteComment(projectId, issueId, id)
      messageStore.remove(id)
      messageView = structureView = messageStore.snapshot()
      publish({})
      if (api && active() && badges_changed) {
        const epoch = generation
        const attempt = ++badgeRefreshAttempt
        const current = () => active() && generation === epoch && attempt === badgeRefreshAttempt
        void api
          .getLoopItem(issueId)
          .then(updated => {
            if (!current()) return
            if (snapshot.badgeRefreshError) publish({ badgeRefreshError: null })
            taskUpdated(updated)
          })
          .catch(() => {
            if (current())
              publish({ badgeRefreshError: input?.t('workbench.project_chat_load_failed') })
          })
      }
    },
    receiveMessages,
    reportError,
    taskUpdated,
    async markRead(sequence: number, revision: number) {
      if (!api) return
      if (!active() || !input) throw new DOMException('Activity read scope changed', 'AbortError')
      const epoch = generation
      try {
        const updated = await api.markLoopItemRead(issueId, sequence, revision)
        if (!active() || generation !== epoch)
          throw new DOMException('Activity read scope changed', 'AbortError')
        publish({ readError: null })
        input?.onTaskRead?.(updated)
      } catch (cause) {
        if (active() && generation === epoch)
          publish({
            readError:
              cause instanceof Error ? cause.message : (input?.t('workbench.save_failed') ?? ''),
          })
        throw cause
      }
    },
  }
}
