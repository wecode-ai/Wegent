// @vitest-environment node

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { subscribeBusinessEvents } from '@/telemetry/businessEvents'
import {
  beginRuntimeConversationHydration,
  clearRuntimeConversationCacheForTests,
  completeRuntimeConversationHydration,
} from '../runtimeConversationCache'
import { RuntimeTaskLifecycleStore } from './RuntimeTaskLifecycleStore'

const optimistic = { deviceId: 'pending-device', taskId: 'pending-task' }
const resolved = { deviceId: 'resolved-device', taskId: 'resolved-task' }
const launchId = 'a27e5aef-7480-4b4f-a9c9-7cf50cfb6c7a'
const receive = vi.fn()
let unsubscribe: () => void

beforeEach(() => {
  receive.mockClear()
  unsubscribe = subscribeBusinessEvents(receive)
})

afterEach(() => {
  unsubscribe()
  clearRuntimeConversationCacheForTests()
})

it('holds an early terminal result for the matching first turn until the create RPC accepts', () => {
  const store = new RuntimeTaskLifecycleStore('first-turn-race')
  const launch = store.beginFirstTurnTelemetry(optimistic, 'first-user-message', launchId)

  store.turnStarted(resolved, 'first-turn', 'first-user-message')
  store.settleFirstTurn(resolved, 'first-turn', 'succeeded')
  expect(receive).not.toHaveBeenCalled()

  launch(resolved)
  store.settleFirstTurn(resolved, 'first-turn', 'succeeded')
  store.settleFirstTurn(resolved, 'later-turn', 'failed')

  expect(receive).toHaveBeenCalledExactlyOnceWith({
    name: 'conversation_first_turn_settled',
    properties: { launch_id: launchId, result: 'success' },
  })
})

it('uses the original message to recover the first turn after a provider renames it', () => {
  const store = new RuntimeTaskLifecycleStore('first-turn-history')
  const launch = store.beginFirstTurnTelemetry(optimistic, 'first-user-message', launchId)
  store.turnStarted(optimistic, 'provisional-turn', 'first-user-message')
  launch(resolved)

  store.syncTranscript(resolved, {
    messages: [],
    turns: [
      { id: 'later', status: 'completed', clientUserMessageId: 'later-user-message', items: [] },
    ],
  })
  expect(receive).not.toHaveBeenCalled()

  const transcript = {
    messages: [],
    supersededTurnIds: ['provisional-turn'],
    turns: [
      {
        id: 'canonical',
        status: 'cancelled',
        clientUserMessageId: 'first-user-message',
        items: [],
      },
      { id: 'later', status: 'completed', clientUserMessageId: 'later-user-message', items: [] },
    ],
  } satisfies Parameters<RuntimeTaskLifecycleStore['syncTranscript']>[1]
  completeRuntimeConversationHydration(
    resolved,
    beginRuntimeConversationHydration(resolved),
    transcript.turns,
    undefined,
    transcript.supersededTurnIds
  )
  store.syncTranscript(resolved, transcript)
  expect(receive).toHaveBeenCalledExactlyOnceWith({
    name: 'conversation_first_turn_settled',
    properties: { launch_id: launchId, result: 'cancelled' },
  })
})

it('drops a buffered terminal result when the launch is rejected', () => {
  const store = new RuntimeTaskLifecycleStore('first-turn-rejected')
  const launch = store.beginFirstTurnTelemetry(optimistic, 'first-user-message', launchId)

  store.turnStarted(optimistic, 'first-turn', 'first-user-message')
  store.settleFirstTurn(optimistic, 'first-turn', 'failed')
  launch()
  launch(optimistic)

  expect(receive).not.toHaveBeenCalled()
})
