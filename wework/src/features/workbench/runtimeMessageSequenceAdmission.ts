import type { QueuedWorkbenchMessage } from '@wegent/chat-core/conversation-queue'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  cacheRuntimeConversationQueuedMessages,
  getRuntimeConversationQueuedMessages,
} from './runtimeConversationCache'
import type { ScopedDraftStore } from './scopedDraftStore'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'

type Bind = (address: RuntimeTaskAddress) => void

interface Admission {
  steps: QueuedWorkbenchMessage[]
  followers: Map<string, RuntimePaneQueuedMessage>
  revision: symbol
  scopes: Set<string>
  retainQueue?: (address: RuntimeTaskAddress) => () => void
  error?: string
  /** Repeats the launch exactly as it was sent, so the device can recognise it. */
  relaunch?: () => Promise<RuntimeTaskAddress>
  /** Takes the scope and target of the pane now showing the message. */
  retry: (scopeKey?: string, target?: unknown) => void
}

interface AdmissionScope {
  current?: Admission
  listeners: Set<() => void>
}

const scopesByOwner = new WeakMap<ScopedDraftStore, Map<string, AdmissionScope>>()
const emptyMessages: QueuedWorkbenchMessage[] = []

function getScope(owner: ScopedDraftStore, key: string): AdmissionScope {
  let scopes = scopesByOwner.get(owner)
  if (!scopes) scopesByOwner.set(owner, (scopes = new Map()))
  let scope = scopes.get(key)
  if (!scope) scopes.set(key, (scope = { listeners: new Set() }))
  return scope
}

function publish(owner: ScopedDraftStore, admission: Admission) {
  admission.revision = Symbol()
  for (const key of admission.scopes) {
    getScope(owner, key).listeners.forEach(listener => listener())
  }
}

function clearAdmission(owner: ScopedDraftStore, admission: Admission) {
  for (const key of admission.scopes) {
    const scope = getScope(owner, key)
    if (scope.current !== admission) continue
    scope.current = undefined
    scope.listeners.forEach(listener => listener())
    if (!scope.listeners.size) scopesByOwner.get(owner)?.delete(key)
  }
}

export function subscribeSequenceAdmission(
  owner: ScopedDraftStore,
  key: string,
  listener: () => void
) {
  const scope = getScope(owner, key)
  scope.listeners.add(listener)
  return () => {
    scope.listeners.delete(listener)
    if (!scope.current && !scope.listeners.size) scopesByOwner.get(owner)?.delete(key)
  }
}

export function readSequenceAdmission(owner: ScopedDraftStore, key: string) {
  return scopesByOwner.get(owner)?.get(key)?.current
}

export function readSequenceAdmissionMessages(owner: ScopedDraftStore, key: string) {
  const admission = readSequenceAdmission(owner, key)
  if (!admission) return emptyMessages
  return [
    ...admission.steps.map(step =>
      admission.error ? { ...step, status: 'failed' as const, error: admission.error } : step
    ),
    ...admission.followers.values(),
  ]
}

export function enqueueSequenceFollower(
  owner: ScopedDraftStore,
  key: string,
  message: RuntimePaneQueuedMessage,
  retainQueue?: Admission['retainQueue']
) {
  const admission = readSequenceAdmission(owner, key)
  if (!admission) return false
  admission.retainQueue ??= retainQueue
  admission.followers.set(message.id, message)
  publish(owner, admission)
  return true
}

export function cancelSequenceAdmissionMessage(owner: ScopedDraftStore, key: string, id: string) {
  const admission = readSequenceAdmission(owner, key)
  if (admission?.followers.delete(id)) publish(owner, admission)
}

export function cancelFailedSequenceAdmission(owner: ScopedDraftStore, key: string) {
  const admission = readSequenceAdmission(owner, key)
  if (admission?.error && !admission.followers.size) {
    clearAdmission(owner, admission)
  }
}

export function admitSequence<Target>(
  owner: ScopedDraftStore,
  key: string,
  steps: QueuedWorkbenchMessage[],
  send: (bind: Bind, target?: Target) => Promise<RuntimeTaskAddress>,
  failureMessage: string
) {
  const scope = getScope(owner, key)
  if (scope.current) return null

  const admission: Admission = {
    steps,
    revision: Symbol(),
    scopes: new Set([key]),
    followers: new Map(),
    retry: (scopeKey, target) => {
      if (!admission.error) return
      // Opening the task replaced the submitting pane. Back on the blank pane, nothing was sent, so
      // the visible pane submits again. On the task, the request may have arrived: repeat it as is.
      if (scopeKey === key || !admission.relaunch) start(bind => send(bind, target as Target))
      else start(admission.relaunch)
    },
  }
  scope.current = admission
  publish(owner, admission)

  function bind(address: RuntimeTaskAddress) {
    const taskScope = getRuntimeTaskChatScopeKey(address)
    const target = getScope(owner, taskScope)
    target.current = admission
    admission.scopes.add(taskScope)
    target.listeners.forEach(listener => listener())
  }

  function start(launch: (bind: Bind) => Promise<RuntimeTaskAddress> = send) {
    if (admission.error !== undefined) {
      admission.error = undefined
      publish(owner, admission)
    }
    void launch(bind).then(
      address => {
        if (admission.followers.size) {
          const releaseQueue = admission.retainQueue?.(address)
          cacheRuntimeConversationQueuedMessages(address, [
            ...getRuntimeConversationQueuedMessages(address),
            ...Array.from(admission.followers.values(), message => ({
              ...message,
              sequenceFollower: true,
            })),
          ])
          releaseQueue?.()
        }
        clearAdmission(owner, admission)
      },
      cause => {
        admission.error = (cause instanceof Error && cause.message) || failureMessage
        publish(owner, admission)
      }
    )
  }

  return () => start()
}
