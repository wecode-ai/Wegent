import type { RequestUserInputPayload } from '@wegent/chat-core/runtime'
import {
  isAsyncRequestUserInputPayload,
  requestUserInputPayloadKey,
} from '@wegent/chat-core/runtime-user-input'
import type { RuntimeTaskAddress } from '@/types/api'
import { interactionId, isBusinessQuestion } from './runtimeInteractions'
import {
  INTERACTION_HISTORY_LIMIT,
  readInteractionAcceptance,
  saveInteractionState,
} from './interactionStorage'

/** Keep recent receipts available after transcript discovery retires their storage markers. */
export function createQuestionReceipts(prefix: string) {
  const accepted = new Set<string>()
  const listeners = new Map<string, Set<() => void>>()
  function receive(id: string) {
    if (accepted.has(id)) return
    accepted.add(id)
    if (accepted.size > INTERACTION_HISTORY_LIMIT) accepted.delete(accepted.values().next().value!)
    const callbacks = listeners.get(id)
    listeners.delete(id)
    callbacks?.forEach(notify => notify())
  }
  function observe(
    address: RuntimeTaskAddress,
    requests: readonly RequestUserInputPayload[],
    skip: (requests: RequestUserInputPayload[]) => void
  ) {
    const matched: RequestUserInputPayload[] = []
    const stops: (() => void)[] = []
    for (const request of requests) {
      const key = requestUserInputPayloadKey(request)
      if (!key || !isAsyncRequestUserInputPayload(request) || !isBusinessQuestion(request)) continue
      const id = interactionId({ address }, key)
      const watching = listeners.get(id)
      if (accepted.has(id) || (!watching && readInteractionAcceptance(prefix + id))) {
        receive(id)
        matched.push(request)
        continue
      }
      const callbacks = watching ?? new Set<() => void>()
      listeners.set(id, callbacks)
      const notify = () => skip([request])
      callbacks.add(notify)
      stops.push(() => {
        callbacks.delete(notify)
        if (!callbacks.size && listeners.get(id) === callbacks) listeners.delete(id)
      })
    }
    if (matched.length) skip(matched)
    return () => stops.forEach(stop => stop())
  }
  return {
    observe,
    receive,
    accept(id: string) {
      saveInteractionState(prefix + id, true)
      receive(id)
    },
  }
}
