import { afterEach, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationQueuedMessages,
  hasWaitingSequenceFollowers,
} from './runtimeConversationCache'
import {
  admitSequence,
  enqueueSequenceFollower,
  readSequenceAdmission,
  readSequenceAdmissionMessages,
} from './runtimeMessageSequenceAdmission'
import { createScopedDraftStore } from './scopedDraftStore'
import { getRuntimeTaskChatScopeKey } from './workbenchProviderHelpers'

afterEach(clearRuntimeConversationCacheForTests)

test('admits later sends during preparation and releases them in order after creation', async () => {
  const owner = createScopedDraftStore()
  const blank = 'blank-conversation'
  const task = { deviceId: 'device', taskId: 'new-conversation' }
  const taskScope = getRuntimeTaskChatScopeKey(task)
  const step = {
    id: 'first',
    content: 'Review attachments',
    createdAt: '',
    status: 'sending',
  } as const
  const early = {
    id: 'second',
    content: 'Summarize findings',
    createdAt: '',
    status: 'queued',
  } as const
  const late: RuntimePaneQueuedMessage = {
    id: 'third',
    content: 'Apply the chosen fix',
    createdAt: '',
    status: 'queued',
    modelId: 'selected-model',
  }
  const receipt = Promise.withResolvers<RuntimeTaskAddress>()
  const send = vi.fn(async (bind: (address: RuntimeTaskAddress) => void) => {
    bind(task)
    return receipt.promise
  })

  const start = admitSequence(owner, blank, [step], send, 'Send failed')
  expect(readSequenceAdmissionMessages(owner, blank)).toEqual([step])
  expect(send).not.toHaveBeenCalled()
  expect(enqueueSequenceFollower(owner, blank, early)).toBe(true)
  start?.()
  expect(enqueueSequenceFollower(owner, taskScope, late)).toBe(true)
  expect(enqueueSequenceFollower(owner, 'another-conversation', late)).toBe(false)
  expect(readSequenceAdmissionMessages(owner, taskScope)).toEqual([step, early, late])
  expect(getRuntimeConversationQueuedMessages(task)).toEqual([])

  receipt.resolve(task)
  await vi.waitFor(() =>
    expect(getRuntimeConversationQueuedMessages(task)).toEqual([
      { ...early, sequenceFollower: true },
      { ...late, sequenceFollower: true },
    ])
  )
  expect(hasWaitingSequenceFollowers(task)).toBe(true)
  cacheRuntimeConversationQueuePaused(task, true)
  expect(hasWaitingSequenceFollowers(task)).toBe(false)
  cacheRuntimeConversationQueuePaused(task, false)
  expect(hasWaitingSequenceFollowers(task)).toBe(true)
  expect(readSequenceAdmissionMessages(owner, blank)).toEqual([])
  expect(readSequenceAdmissionMessages(owner, taskScope)).toEqual([])
})

test('keeps accepted local messages and their identities when preparation fails', async () => {
  const owner = createScopedDraftStore()
  const task = { deviceId: 'device', taskId: 'conversation' }
  const scope = getRuntimeTaskChatScopeKey(task)
  const step = {
    id: 'original',
    content: 'Read the file',
    createdAt: '',
    status: 'sending',
  } as const
  const follower = {
    id: 'follower',
    content: 'Summarize it',
    createdAt: '',
    status: 'queued',
  } as const
  const send = vi
    .fn<() => Promise<RuntimeTaskAddress>>()
    .mockRejectedValueOnce(new Error('Attachment preparation failed'))
    .mockResolvedValueOnce(task)

  admitSequence(owner, scope, [step], send, 'Send failed')?.()
  expect(enqueueSequenceFollower(owner, scope, follower)).toBe(true)
  await vi.waitFor(() =>
    expect(readSequenceAdmissionMessages(owner, scope)).toEqual([
      { ...step, status: 'failed', error: 'Attachment preparation failed' },
      follower,
    ])
  )
  expect(getRuntimeConversationQueuedMessages(task)).toEqual([])

  readSequenceAdmission(owner, scope)?.retry()
  await vi.waitFor(() =>
    expect(getRuntimeConversationQueuedMessages(task)).toEqual([
      { ...follower, sequenceFollower: true },
    ])
  )
  expect(readSequenceAdmissionMessages(owner, scope)).toEqual([])
  expect(send).toHaveBeenCalledTimes(2)
})
