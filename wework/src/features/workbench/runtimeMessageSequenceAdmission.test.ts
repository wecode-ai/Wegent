import { afterEach, expect, test, vi } from 'vitest'
import { createPaneSubmissionCommands } from '@/components/layout/workbenchPaneSubmissionCommands'
import type { RuntimeTaskAddress } from '@/types/api'
import type { RuntimePaneQueuedMessage } from '@/types/workbench'
import {
  cacheRuntimeConversationQueuePaused,
  clearRuntimeConversationCacheForTests,
  getRuntimeConversationMetadata,
  getRuntimeConversationQueuedMessages,
  hasWaitingSequenceFollowers,
} from './runtimeConversationCache'
import {
  admitSequence,
  enqueueSequenceFollower,
  readSequenceAdmission,
  readSequenceAdmissionMessages,
} from './runtimeMessageSequenceAdmission'
import { RuntimeTaskLifecycleStore } from './runtimeTaskLifecycle/RuntimeTaskLifecycleStore'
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

test('keeps a handoff draft out of a group during upload, failure and retry', async () => {
  const draftStore = createScopedDraftStore()
  const task = { deviceId: 'device', taskId: 'conversation', runtime: 'codex' } as const
  const scope = getRuntimeTaskChatScopeKey(task)
  const step = {
    id: 'first',
    content: 'Inspect the file',
    status: 'sending',
    createdAt: '',
  } as const
  const upload = Promise.withResolvers<RuntimeTaskAddress>()
  const retry = Promise.withResolvers<RuntimeTaskAddress>()
  const prepare = vi.fn(() => retry.promise).mockReturnValueOnce(upload.promise)
  admitSequence(draftStore, scope, [step], prepare, 'Upload failed')?.()
  draftStore.write(scope, 'Continue with this draft')
  const draft = draftStore.read(scope)
  const handoff = { target: { runtime: 'claude_code' as const }, onAccepted: vi.fn() }
  const frame = {
    draftStore,
    lifecycleStore: new RuntimeTaskLifecycleStore('handoff'),
    currentRuntime: task.runtime,
    currentRuntimeTask: task,
    inputScopeKey: scope,
    getInput: () => draftStore.read(scope).value,
    getInputRevisionForScope: () => draftStore.read(scope).revision,
    attachmentState: { captureAttachments: () => [] },
    codeCommentContexts: [],
    goalDraftActive: false,
    resetAttachments: vi.fn(),
  }
  const commands = {
    getDraftEditVersion: () => 0,
    readCurrentPaneBusy: () => false,
    setError: vi.fn(),
    setInput: (value: string) => draftStore.write(scope, value),
    setGoalDraftActive: (active: boolean) => {
      frame.goalDraftActive = active
    },
    clearCodeCommentsAfterCommit: vi.fn(),
    getRuntimeModelFields: () => ({}),
    sendRuntimeMessage: vi.fn().mockResolvedValue({ accepted: true }),
  }
  const { send } = createPaneSubmissionCommands({
    frame,
    commands,
    actions: {},
    live: { mounted: true, inputRevision: 0, activeInputScope: scope },
  } as unknown as Parameters<typeof createPaneSubmissionCommands>[0])

  try {
    await expect(send(undefined, { handoff })).resolves.toBe(false)
    upload.reject(new Error('Upload failed'))
    await vi.waitFor(() =>
      expect(readSequenceAdmission(draftStore, scope)?.error).toBe('Upload failed')
    )
    frame.goalDraftActive = true
    await expect(send(undefined, { handoff })).resolves.toBe(false)
    readSequenceAdmission(draftStore, scope)!.retry()
    expect(prepare).toHaveBeenCalledTimes(2)
    await expect(send(undefined, { handoff })).resolves.toBe(false)
    expect(readSequenceAdmissionMessages(draftStore, scope)).toEqual([step])
    expect(draftStore.read(scope)).toBe(draft)
    expect(frame.resetAttachments).not.toHaveBeenCalled()
    expect(frame.goalDraftActive).toBe(true)
    expect(commands.sendRuntimeMessage).not.toHaveBeenCalled()
  } finally {
    upload.resolve(task)
    retry.resolve(task)
  }
  await vi.waitFor(() => expect(readSequenceAdmission(draftStore, scope)).toBeUndefined())
  expect(getRuntimeConversationQueuedMessages(task)).toEqual([])
  await expect(
    send(undefined, {
      handoff: { ...handoff, target: { runtime: 'acp', providerInstanceId: 'example-provider' } },
    })
  ).resolves.toBe(false)
  expect(draftStore.read(scope)).toBe(draft)
  expect(commands.sendRuntimeMessage).not.toHaveBeenCalled()
  expect(getRuntimeConversationMetadata(task).goal).toBeNull()
  await expect(send(undefined, { handoff })).resolves.toBe(true)
  expect(getRuntimeConversationMetadata(task).goal?.objective).toBe(draft.value)
  expect(frame.goalDraftActive).toBe(false)
  expect(draftStore.read(scope).value).toBe('')
})
