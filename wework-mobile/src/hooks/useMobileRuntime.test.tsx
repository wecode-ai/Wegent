import { Buffer } from 'node:buffer'
import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createWorkbenchDeviceResolver } from '../../../packages/chat-core/src/runtime-device-identity'

import {
  mocks,
  config,
  computer,
  deferred,
  workFor,
  emptyWork,
  resetMobileRuntimeMocks,
} from './mobileRuntimeTestFixtures'

import type { MobileRuntimeState } from './useMobileRuntime'
import { useMobileRuntime } from './useMobileRuntime'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { adaptRuntimeWorkListResponse } from '@/domain/runtimeWorkAdapter'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import { openTaskNotification } from '@/domain/taskNotification'
import { flattenConversations, fromTaskLookup } from '@/domain/work'
import { assistantConversationItem } from '@/domain/mobileAssistant'
import { readPendingRuntime } from '@/services/pendingRuntime'
import { projectAssistantWork } from '@/services/assistantWorkOverview'
import { projectAssistantTimeline } from '@/domain/messagePresentation'
import type { RuntimeSessionConfig } from '@/services/backendConfig'
import { LocalRuntime, type NativeLocalRuntime } from '@/services/localRuntime'
import { LocalRuntimeApi } from '@/services/localRuntimeApi'
import { RuntimeApiError } from '@/services/mobileAbort'
import { MobileRuntimeCache } from '@/services/runtimeCache'
import { takeMobileTaskOutcome } from '@/telemetry/taskOutcome'
import type { Attachment, DeviceInfo, RuntimeWorkListResponse } from '@/types/runtime'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

describe('creating a conversation on the only computer', () => {
  let renderer: ReactTestRenderer
  let state: MobileRuntimeState
  const socketDevice: DeviceInfo = {
    ...computer,
    device_type: 'cloud',
    device_id: 'cloud',
    execution_target_id: null,
  }
  function Harness({
    session = config,
    userId = 7,
  }: {
    session?: RuntimeSessionConfig
    userId?: number
  }) {
    state = useMobileRuntime(session, userId, undefined, 'guide')
    return null
  }

  beforeEach(resetMobileRuntimeMocks)
  afterEach(async () => {
    if (renderer) await act(() => renderer.unmount())
  })

  async function mount(expectedModelName = 'public-model') {
    await act(async () => {
      renderer = create(<Harness />)
    })
    expect(state.selectedDeviceId).toBe('app-record-11')
    expect(state.selectedModel?.name).toBe(expectedModelName)
    await act(() => state.startNewConversation())
  }

  const attachment: Attachment = {
    id: 42,
    filename: 'note.txt',
    file_size: 1,
    mime_type: 'text/plain',
    status: 'ready',
    file_extension: 'txt',
    created_at: '2026-11-14T10:00:00Z',
  }
  async function openRunning(work = workFor('app-record-11')) {
    mocks.listWork.mockResolvedValue(work)
    await mount()
    mocks.transcript.mockResolvedValue({ taskId: 'task', running: true, messages: [] })
    await act(() => state.openConversation(state.conversations[0]!))
    const address = state.currentAddress!
    const complete = () =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, {
        name: 'response.completed',
        payload: {},
      })
    return { actions: state.followUp!, address, complete }
  }

  async function denyOnReconnect() {
    mocks.transcript.mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 403 }))
    await act(async () => {
      mocks.conversationSubscribe.mock.lastCall![2]()
    })
    expect(state.messages).toEqual([])
    expect(state.historyFailure).toBeDefined()
  }

  async function retryDeniedHistory() {
    await act(async () => {
      await state.historyFailure!.retry()
    })
  }

  it.each(['guide', 'interrupt'] as const)(
    'does not recreate a revoked transcript from late %s receipts',
    async mode => {
      const { address } = await openRunning()
      const item = state.conversations[0]!
      for (const reopen of [false, true]) {
        await act(() =>
          mocks.lifecycleSubscribe.mock.lastCall![0](address, {
            name: 'response.created',
            payload: { subtaskId: 'turn' },
          })
        )
        const reply = deferred<{ accepted: true }>()
        const api = mode === 'guide' ? mocks.guideTask : mocks.sendMessage
        api.mockReturnValueOnce(reply.promise)
        let sent!: Promise<string>
        await act(() => {
          sent = state.followUp!.submit(mode, 'old draft', [])
        })
        expect(api.mock.lastCall?.[1]).toBe('old draft')
        await denyOnReconnect()
        if (reopen) await act(() => state.openConversation(item))
        await act(async () => {
          reply.resolve({ accepted: true })
          await sent
        })
        expect(state.messages).toEqual([])
        if (!reopen) await retryDeniedHistory()
        expect(state.historyLoaded).toBe(true)
        expect(state.failures).toEqual([])
      }
    }
  )

  it.each(['before', 'after', 'roundtrip', 'native', 'admitted', 'early', 'unrelated'])(
    'binds an interrupt receipt only to its confirmed thread (%s)',
    async order => {
      const { address } = await openRunning()
      const history = (threadId: string) => ({
        taskId: address.taskId,
        threadId,
        running: true,
        messages: [
          { id: threadId, role: 'user', content: threadId, subtaskId: 'turn-' + threadId },
        ],
      })
      const reconnect = () =>
        act(async () => {
          mocks.conversationSubscribe.mock.lastCall![2]()
        })
      mocks.transcript.mockResolvedValue(history('first'))
      await reconnect()
      const receipt = deferred<{ accepted: true }>()
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      let send!: Promise<string>
      await act(() => {
        send = state.followUp!.submit('interrupt', 'old draft', [])
      })
      expect(mocks.sendMessage.mock.lastCall?.[1]).toBe('old draft')
      const pending = deferred<ReturnType<typeof history>>()
      mocks.transcript.mockReturnValueOnce(pending.promise)
      await reconnect()
      const confirm = () =>
        act(async () => {
          receipt.resolve({ accepted: true })
          await send
        })
      if (order === 'before') await confirm()
      const admitted = order === 'admitted' || order === 'early'
      const earlyReceipt = order === 'early' || order === 'unrelated'
      const native = order === 'native' || admitted || earlyReceipt
      if (native) {
        const task = {
          taskId: address.taskId,
          threadId: 'second',
          runtimeHandle: { threadId: 'second', conversationSessions: [{ threadId: 'first' }] },
        }
        const event = {
          name: 'response.created',
          payload: {
            taskId: address.taskId,
            subtaskId: 'next',
            clientUserMessageId: admitted ? mocks.sendMessage.mock.lastCall![2] : 'other',
            data: { task },
          },
        }
        const publish = (value: typeof event) =>
          act(() => {
            mocks.lifecycleSubscribe.mock.lastCall![0](address, value)
            mocks.conversationSubscribe.mock.lastCall![1](value)
          })
        if (order !== 'native') {
          await publish({
            name: 'runtime.turn.updated',
            payload: { ...event.payload, clientUserMessageId: undefined },
          })
          if (earlyReceipt) {
            await confirm()
            expect(state.messages.some(row => row.content === 'old draft')).toBe(false)
          }
        }
        await publish(event)
      }
      await act(async () => {
        pending.resolve(history('second'))
      })
      if (order === 'roundtrip') await reconnect()
      if (order !== 'before' && !earlyReceipt) await confirm()
      expect(state.messages.map(m => m.content)).toEqual([
        order === 'roundtrip' ? 'first' : 'second',
        ...(admitted ? ['old draft'] : []),
        ...(native ? [''] : []),
      ])
      mocks.randomUUID.mockReturnValueOnce('next-interrupt')
      await act(async () => {
        await state.followUp!.submit('interrupt', 'current draft', [])
      })
      expect(state.messages.at(-1)?.content).toBe('current draft')
    }
  )

  it.each([
    'queue',
    'announced',
    'direct',
    'retry',
    'item-only',
    'archived',
    'second-switch',
    'later-turn',
    'partial',
    'reopened',
    'queued-boundary',
    'announced-boundary',
    'direct-boundary',
    'native-cursor',
    'wrong-task',
    'wrong-previous',
    'wrong-client',
    'wrong-session',
    'ascending',
    'malformed',
  ])('uses only the next explicit opening client to recover a lost receipt (%s)', async mode => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const { address } = item
    const reconnect = () =>
      act(async () => {
        mocks.conversationSubscribe.mock.lastCall![2]()
      })
    const history = {
      taskId: address.taskId,
      threadId: 'previous',
      running: mode !== 'direct' && mode !== 'direct-boundary',
      messages: [],
    }
    mocks.transcript.mockResolvedValueOnce(history)
    await act(() => state.openConversation(item))
    const actions = state.followUp!
    const receipt = deferred<{ accepted: boolean }>()
    mocks.sendMessage.mockReturnValueOnce(receipt.promise)
    let direct: Promise<boolean> | undefined
    try {
      if (mode === 'direct' || mode === 'direct-boundary') {
        await act(async () => {
          direct = state.send('Open', { attachmentIds: [42], attachments: [attachment] })
        })
      } else {
        await act(async () => {
          await actions.submit('queue', 'Open', [attachment])
          mocks.lifecycleSubscribe.mock.lastCall![0](address, {
            name: 'response.completed',
            payload: {},
          })
        })
      }
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
      const client = mocks.sendMessage.mock.lastCall![2]
      const loseReceipt = () =>
        act(async () => {
          receipt.reject(new TypeError('Network request failed'))
          if (direct) expect(await direct).toBe(true)
        })
      if (mode === 'retry') {
        await loseReceipt()
        expect(actions.queue!.getSnapshot()).toMatchObject([{ id: client, status: 'failed' }])
      }
      if (mode === 'announced' || mode === 'announced-boundary') {
        const task = {
          taskId: address.taskId,
          threadId: 'current',
          runtimeHandle: { threadId: 'current', conversationSessions: [{ threadId: 'previous' }] },
        }
        await act(() =>
          mocks.conversationSubscribe.mock.lastCall![1]({
            name: 'runtime.turn.updated',
            payload: { taskId: address.taskId, subtaskId: 'turn', data: { task } },
          })
        )
      }
      if (mode === 'second-switch') {
        mocks.transcript.mockResolvedValueOnce({ ...history, threadId: 'between' })
        await reconnect()
      }
      if (mode === 'reopened') {
        await denyOnReconnect()
        mocks.transcript.mockResolvedValueOnce(history)
        await act(() => state.openConversation(item))
      }
      // The first page of a new session has a previous-session cursor even
      // though the entire current segment has already been returned.
      const cursor = {
        task: mode === 'wrong-task' ? 'another' : address.taskId,
        thread:
          mode === 'native-cursor' ? 'current' : mode === 'wrong-previous' ? 'other' : 'previous',
        native: mode === 'native-cursor' ? 'offset:5' : null,
        ascending: mode === 'ascending',
      }
      const beforeCursor =
        'wework-session:v1:' +
        (mode === 'malformed'
          ? 'invalid'
          : Buffer.from(JSON.stringify(cursor)).toString('base64url'))
      const paging =
        mode.endsWith('-boundary') ||
        mode.startsWith('wrong-') ||
        ['native-cursor', 'ascending', 'malformed'].includes(mode)
          ? {
              beforeCursor,
              hasMoreBefore: true,
              sessionThreadId: mode === 'wrong-session' ? 'previous' : 'current',
            }
          : { hasMoreBefore: mode === 'partial' }
      mocks.transcript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...history,
          ...paging,
          workspacePath: '/workspace',
          runtime: 'codex',
          running: false,
          threadId: 'current',
          turns: [
            ...(mode === 'later-turn' || mode === 'queue'
              ? [
                  {
                    id: 'prior',
                    status: 'completed',
                    sessionOffset: mode === 'queue' ? -1 : 0,
                    items: [
                      { type: 'assistant_text' as const, id: 'prior-reply', content: 'Earlier' },
                    ],
                  },
                ]
              : []),
            {
              id: 'turn',
              sessionOffset: mode === 'archived' ? -1 : 0,
              status: 'completed',
              items: [
                {
                  type: 'user_message',
                  id: 'native',
                  message: {
                    role: 'user',
                    id: mode === 'item-only' ? client : 'native',
                    clientUserMessageId:
                      mode === 'item-only' ? undefined : mode === 'wrong-client' ? 'other' : client,
                    content: 'Open',
                  },
                },
                { type: 'assistant_text', id: 'answer', content: 'Done' },
              ],
            },
          ],
        })
      )
      await reconnect()
      expect(state.messages.slice(-2).map(message => message.content)).toEqual(['Open', 'Done'])
      if (mode === 'queue' || mode === 'later-turn')
        expect(state.messages[0]?.content).toBe('Earlier')
      if (mode === 'retry') {
        await act(async () => {
          await actions.queue!.expedite(client, 'queue')
        })
      } else await loseReceipt()
      if (['direct', 'queue', 'announced', 'retry'].includes(mode) || mode.endsWith('-boundary')) {
        expect(actions.queue!.getSnapshot()).toEqual([])
        expect(state.messages.at(-2)).toMatchObject({ id: client, attachments: [attachment] })
      } else {
        expect(actions.queue!.getSnapshot()).toMatchObject([{ id: client, status: 'failed' }])
        expect(state.messages.at(-2)?.attachments).toBeUndefined()
      }
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
    } finally {
      await act(async () => receipt.resolve({ accepted: true }))
    }
  })

  it.each([true, false])(
    'holds a direct receipt between thread rollover and prompt confirmation (accepted=%s)',
    async accepted => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      const { taskId } = item.address
      mocks.transcript.mockResolvedValue({
        taskId,
        threadId: 'previous',
        running: false,
        messages: [],
      })
      await act(() => state.openConversation(item))
      const receipt = deferred<{ accepted: boolean }>()
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      let send!: Promise<boolean>
      await act(async () => {
        send = state.send('Question', { attachmentIds: [42], attachments: [attachment] })
      })
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
      const client = mocks.sendMessage.mock.lastCall![2]
      const task = {
        taskId,
        threadId: 'current',
        runtimeHandle: { threadId: 'current', conversationSessions: [{ threadId: 'previous' }] },
      }
      const publish = (name: string, clientUserMessageId?: string) =>
        act(() => {
          const event = {
            name,
            payload: { taskId, subtaskId: 'opening', clientUserMessageId, data: { task } },
          }
          mocks.lifecycleSubscribe.mock.lastCall![0](item.address, event)
          mocks.conversationSubscribe.mock.lastCall![1](event)
        })
      await publish('runtime.turn.updated')
      await act(async () => {
        receipt.resolve({ accepted })
        expect(await send).toBe(accepted)
      })
      expect(state.messages).toEqual([])
      await publish('response.created', client)
      expect(state.messages.filter(m => m.role === 'user')).toMatchObject(
        accepted
          ? [{ id: client, content: 'Question', pendingDelivery: false, attachments: [attachment] }]
          : []
      )
    }
  )
  it('keeps a completed answer idle if its receipt arrives after the turn and transcript', async () => {
    const { item, initial, reply, pending } = await startAsyncAnswer()
    const id = mocks.sendMessage.mock.lastCall![2]
    const emit = (name: string, data: Record<string, unknown> = {}) => {
      const payload = { ...item.address, clientUserMessageId: id, subtaskId: 'new-turn', data }
      mocks.lifecycleSubscribe.mock.lastCall![0](item.address, { name, payload })
      mocks.conversationSubscribe.mock.lastCall![1]({ name, payload })
    }
    await act(() => {
      emit('response.created')
      emit('response.output_text.delta', { item_id: 'answer', delta: 'Ok', item_offset_chars: 0 })
    })
    mocks.transcript.mockResolvedValueOnce({
      ...initial,
      messages: [
        ...initial.messages,
        {
          id,
          role: 'user',
          subtaskId: 'new-turn',
          turnId: 'new-turn',
          clientUserMessageId: id,
          content: 'One',
        },
        {
          id: 'runtime-view:new-turn:assistant',
          role: 'assistant',
          subtaskId: 'new-turn',
          turnId: 'new-turn',
          content: 'Ok',
          status: 'completed',
        },
      ],
    })
    await act(async () =>
      emit('response.completed', { response: { status: 'completed', output_text: 'Ok' } })
    )
    expect(state.running).toBe(false)
    await act(async () => {
      reply.resolve({ accepted: true })
      expect(await pending).toBe(true)
    })
    expect(state.running).toBe(false)
    expect(state.messages.slice(-2).map(m => m.content)).toEqual(['One', 'Ok'])
    mocks.randomUUID.mockReturnValueOnce('next-id')
    await act(async () => {
      expect(await state.send('Next')).toBe(true)
    })
    expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
  })

  async function startAsyncAnswer(running = false) {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const question = {
      kind: 'request_user_input',
      requestId: 0,
      interactionScope: 'turn',
      delivery: 'async',
      questions: [{ id: 'choice', question: 'Choose' }],
    }
    const initial = {
      taskId: 'task',
      running,
      messages: [
        {
          id: 'assistant',
          subtaskId: 'turn',
          role: 'assistant',
          content: '',
          blocks: [
            {
              id: 'question',
              type: 'tool',
              toolName: 'request_user_input',
              status: 'pending',
              renderPayload: question,
            },
          ],
        },
      ],
    }
    mocks.transcript.mockResolvedValue(initial)
    await act(() => state.openConversation(item))
    if (running) {
      await act(() =>
        mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
          name: 'response.created',
          payload: { ...item.address, subtaskId: 'turn' },
        })
      )
    }
    const response = {
      requestId: 0,
      interactionScope: 'turn',
      answers: { choice: { answers: ['One'] } },
    }
    const reply = deferred<{ accepted: true } | { accepted: false; code: string }>()
    const transport = running ? mocks.guideTask : mocks.sendMessage
    transport.mockReturnValueOnce(reply.promise)
    let pending!: Promise<boolean>
    await act(() => {
      pending = state.respondToUserInput(response)
    })
    expect(transport.mock.lastCall?.[1]).toBe('One')
    return { item, initial, response, reply, pending, transport }
  }

  it.each([false, true])(
    'rechecks the question before sending after no_active_turn (busy=%s)',
    async busy => {
      const { initial, reply, pending } = await startAsyncAnswer(true)
      mocks.transcript.mockResolvedValue({ ...initial, running: busy })
      await act(async () => {
        reply.resolve({ accepted: false, code: 'no_active_turn' })
        if (busy) await expect(pending).rejects.toThrow()
        else expect(await pending).toBe(true)
      })
      expect(mocks.sendMessage).toHaveBeenCalledTimes(busy ? 0 : 1)
      expect(state.running).toBe(true)
    }
  )

  it.each([
    { running: false, match: true },
    { running: true, match: true },
    { running: false, match: false },
    { running: true, match: false },
  ])(
    'requires the matching native async answer before settling a lost HTTP receipt %j',
    async ({ running, match }) => {
      const { item, response, reply, pending, transport } = await startAsyncAnswer(running)
      const id = transport.mock.lastCall![2]
      const payload = { ...item.address, subtaskId: running && match ? 'turn' : 'new-turn' }
      const event = running
        ? {
            name: 'response.guidance.applied',
            payload: { ...payload, data: { clientGuidanceId: id, message: 'One' } },
          }
        : {
            name: 'response.created',
            payload: { ...payload, clientUserMessageId: match ? id : 'other' },
          }
      try {
        await act(() => {
          mocks.lifecycleSubscribe.mock.lastCall![0](item.address, event)
          mocks.conversationSubscribe.mock.lastCall![1](event)
        })
        await act(async () => {
          reply.reject(new TypeError('Network request failed'))
          if (match) expect(await pending).toBe(true)
          else await expect(pending).rejects.toThrow('Network request failed')
        })
        expect(transport).toHaveBeenCalledOnce()
        if (!match) {
          expect(state.messages[0]?.blocks?.[0]).not.toHaveProperty('renderPayload.response')
          return
        }
        expect(state.messages[0]?.blocks?.[0]).toMatchObject({
          status: 'done',
          renderPayload: { response },
        })
        expect(state.messages.filter(row => row.role === 'user')).toMatchObject([
          { id, content: 'One', status: 'completed' },
        ])
        await expect(state.respondToUserInput(response)).rejects.toThrow('不再等待')
        expect(transport).toHaveBeenCalledOnce()
      } finally {
        reply.resolve({ accepted: true })
      }
    }
  )

  it('does not settle a new question or start a turn with an answer accepted after revocation', async () => {
    const { response, reply, pending } = await startAsyncAnswer()
    await denyOnReconnect()
    await retryDeniedHistory()
    const fresh = state.messages
    expect(state.running).toBe(false)
    await act(async () => {
      reply.resolve({ accepted: true })
      expect(await pending).toBe(true)
    })
    expect(state.messages).toBe(fresh)
    expect(state.running).toBe(false)
    await act(async () => {
      expect(await state.respondToUserInput(response)).toBe(true)
    })
    expect(state.messages.at(-1)?.content).toBe('One')
    expect(state.running).toBe(true)
  })

  it.each(['before', 'after'])(
    'pauses messages queued %s access is revoked until history recovers',
    async when => {
      const { actions, complete } = await openRunning()
      if (when === 'before') await actions.submit('queue', 'pending', [])
      await denyOnReconnect()
      if (when === 'after') await state.followUp!.submit('queue', 'pending', [])
      await act(complete)
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(actions.queue!.getSnapshot()).toHaveLength(1)
      mocks.transcript.mockResolvedValueOnce({ taskId: 'task', running: false, messages: [] })
      await retryDeniedHistory()
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
      expect(actions.queue!.getSnapshot()).toEqual([])
    }
  )

  it('keeps a rebuilt queue paused until the same grant loads successfully', async () => {
    const { address, complete } = await openRunning()
    const item = state.conversations[0]!
    const project = { ...address, projectSession: { projectId: 'project', issueId: 'issue' } }
    await denyOnReconnect()
    for (const status of [403, 502, 200]) {
      await act(() => state.openConversation({ ...item, address: project }))
      expect(state.historyFailure).toBeUndefined()
      const page = deferred<{ taskId: string; running: boolean; messages: [] }>()
      mocks.transcript.mockReturnValueOnce(page.promise)
      let opening!: Promise<unknown>
      await act(() => {
        opening = state.openConversation(item)
      })
      const actions = state.followUp!
      const queue = actions.queue!
      try {
        expect(state.historyFailure).toBeDefined()
        await actions.submit('queue', 'draft-' + status, [])
        await act(complete)
        expect(mocks.sendMessage).not.toHaveBeenCalled()
        expect(queue.getSnapshot()).toHaveLength(1)
      } finally {
        await act(async () => {
          if (status === 200) page.resolve({ taskId: 'task', running: false, messages: [] })
          else page.reject(Object.assign(new Error('Unavailable'), { status }))
          await opening
        })
      }
      if (status !== 200) {
        expect(mocks.sendMessage).not.toHaveBeenCalled()
        expect(state.historyFailure).toBeDefined()
        expect(queue.getSnapshot()).toHaveLength(1)
        queue.cancel(queue.getSnapshot()[0]!.id)
      }
      expect(queue.getSnapshot()).toEqual([])
    }
    expect(mocks.sendMessage.mock.calls.map(call => call[1])).toEqual(['draft-200'])
  })

  it('keeps pending drafts and sends separate across grants for the same execution', async () => {
    const { actions, address, complete } = await openRunning()
    const item = state.conversations[0]!
    const project = { ...address, projectSession: { projectId: 'project', issueId: 'issue' } }
    const openProject = () => act(() => state.openConversation({ ...item, address: project }))
    await act(() =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, {
        name: 'response.created',
        payload: { subtaskId: 'turn' },
      })
    )
    mocks.randomUUID
      .mockReturnValueOnce('personal')
      .mockReturnValueOnce('guidance')
      .mockReturnValueOnce('project')
    await actions.submit('queue', 'private', [])
    await openProject()
    expect(state.followUp!.queue!.getSnapshot()).toEqual([])
    await expect(actions.submit('guide', 'stale', [])).rejects.toThrow('会话已切换')
    await act(async () => {
      await state.followUp!.submit('guide', 'new draft', [])
    })
    expect(mocks.guideTask.mock.lastCall?.[0]).toEqual(project)
    await state.followUp!.submit('queue', 'scoped', [])
    await act(() => state.openConversation(item))
    expect(state.followUp!.queue!.getSnapshot().map(m => m.content)).toEqual(['private'])
    await openProject()
    expect(state.followUp!.queue!.getSnapshot().map(m => m.content)).toEqual(['scoped'])
    const results: string[] = []
    const stop = state.pendingSignals.subscribe((_target, _event, _id, reminder) => {
      if (reminder) results.push(reminder.kind)
    })
    await act(() => state.startNewConversation())
    await act(complete)
    expect(mocks.sendMessage.mock.calls.map(([target, text]) => [target, text])).toEqual([
      [address, 'private'],
    ])
    await act(complete)
    expect(mocks.sendMessage.mock.calls.map(([target, text]) => [target, text])).toEqual([
      [address, 'private'],
      [project, 'scoped'],
    ])
    expect(results).toEqual([])
    await act(complete)
    expect(results).toEqual(['completed'])
    stop()
  })

  it.each([false, true])('orders queued prompts before replies (disconnect=%s)', async lost => {
    const { actions, address } = await openRunning()
    const emit = (name: string, subtaskId: string, data: Record<string, unknown>) => {
      const { taskId, deviceId } = address
      const clientUserMessageId = mocks.sendMessage.mock.lastCall?.[2]
      const event = { name, payload: { taskId, deviceId, subtaskId, clientUserMessageId, data } }
      mocks.lifecycleSubscribe.mock.lastCall![0](address, event)
      mocks.conversationSubscribe.mock.lastCall![1](event)
    }
    const first = deferred<{ accepted: true }>()
    const second = deferred<{ accepted: true }>()
    mocks.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    mocks.randomUUID.mockReturnValueOnce('client-one').mockReturnValueOnce('client-two')
    try {
      await act(async () => {
        await actions.submit('queue', 'One', [attachment])
        await actions.submit('queue', 'Two', [])
        emit('response.completed', 'previous', { value: 'Previous reply' })
      })
      for (const [turn, receipt, prompt, answer] of [
        ['turn-one', first, 'One', 'First reply'],
        ['turn-two', second, 'Two', 'Second reply'],
      ] as const) {
        expect(mocks.sendMessage.mock.lastCall?.[1]).toBe(prompt)
        const client = mocks.sendMessage.mock.lastCall![2]
        await act(async () => {
          emit('response.created', turn, {})
          emit('response.output_text.delta', turn, {
            item_id: 'reply',
            delta: answer,
            item_offset_chars: 0,
          })
          mocks.transcript.mockRejectedValueOnce(new Error('offline-' + turn))
          emit('response.completed', turn, {})
        })
        expect(state.failures).toMatchObject([{ error: 'offline-' + turn }])
        const before = state.messages
        expect(before.at(-1)).toMatchObject({ content: answer, status: 'completed' })
        await act(async () => {
          if (lost) receipt.reject(new TypeError('Network request failed'))
          else receipt.resolve({ accepted: true })
        })
        expect(state.messages.slice(-2)).toMatchObject([
          { role: 'user', id: client, turnId: turn, subtaskId: turn },
          { role: 'assistant', subtaskId: turn, content: answer, status: 'completed' },
        ])
        expect(before.at(-1)?.content).toBe(answer)
      }
      expect(state.messages.map(row => row.content)).toEqual([
        'Previous reply',
        'One',
        'First reply',
        'Two',
        'Second reply',
      ])
      expect(state.messages[1]?.attachments).toEqual([attachment])
      expect(actions.queue!.getSnapshot()).toEqual([])
      expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
      expect(state.running).toBe(false)
    } finally {
      await act(async () => {
        first.resolve({ accepted: true })
        second.resolve({ accepted: true })
      })
    }
  })

  it('holds an edit across completion and delivers the saved text once to its original conversation', async () => {
    const { actions, address, complete } = await openRunning()
    expect(actions.canGuide).toBe(true)
    expect(actions.behavior).toBe('guide')
    await actions.submit('queue', 'later', [attachment])
    const queue = actions.queue!
    const id = queue.getSnapshot()[0]!.id
    expect(queue.startEdit(id, 1)).toBe(false)
    expect(queue.startEdit(id, 0)).toBe(true)
    expect(state.messages).toEqual([])
    await act(() => state.startNewConversation())
    await act(complete)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await act(() => queue.finishEdit(id, 'edited'))
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      address,
      'edited',
      id,
      expect.anything(),
      { attachmentIds: [42] }
    )
    expect(queue.getSnapshot()).toEqual([])
    expect(state.messages).toEqual([])
    await expect(actions.submit('queue', 'stale', [])).rejects.toThrow('会话已切换')
  })

  async function restoreDisconnectedDraft(interrupt = false) {
    const { actions, address, complete } = await openRunning()
    const queue = actions.queue!
    const disconnect = new TypeError('Network request failed')
    mocks.sendMessage.mockRejectedValueOnce(disconnect)
    await actions.submit('queue', 'Original', [attachment])
    const id = queue.getSnapshot()[0]!.id
    if (interrupt) {
      await act(() =>
        mocks.lifecycleSubscribe.mock.lastCall![0](address, {
          name: 'response.created',
          payload: { ...address, subtaskId: 'previous' },
        })
      )
      await act(async () => {
        await queue.expedite(id, 'interrupt')
      })
      expect(mocks.sendMessage.mock.lastCall?.[4]).toMatchObject({ interrupt: true })
    }
    await act(complete)
    expect(queue.getSnapshot()).toMatchObject([{ id, status: 'failed' }])
    expect(mocks.sendMessage.mock.lastCall?.[2]).toBe(id)
    mocks.transcript.mockResolvedValueOnce({
      taskId: address.taskId,
      running: false,
      messages: [
        {
          id: 'native',
          clientUserMessageId: id,
          role: 'user',
          content: 'Original',
          subtaskId: 'first',
        },
        { id: 'reply', role: 'assistant', content: 'Done', subtaskId: 'first' },
      ],
    })
    await act(async () => {
      mocks.conversationSubscribe.mock.lastCall![2]()
    })
    expect(state.messages.map(row => row.content)).toEqual(['Original', 'Done'])
    return { queue, address, id, disconnect }
  }

  it.each(['guide', 'interrupt'] as const)(
    'targets the new turn when a restored draft is sent with %s',
    async action => {
      const { queue, address, id } = await restoreDisconnectedDraft(action === 'interrupt')
      const emit = (name: string, data: Record<string, unknown>) => {
        const event = { name, payload: { ...address, subtaskId: 'other', data } }
        mocks.lifecycleSubscribe.mock.lastCall![0](address, event)
        mocks.conversationSubscribe.mock.lastCall![1](event)
      }
      await act(() => {
        emit('response.created', {})
        emit('response.output_text.delta', { item_id: 'next', delta: 'Working' })
      })
      expect(state.messages.at(-1)?.content).toBe('Working')
      await act(async () => {
        await queue.expedite(id, action)
      })
      if (action === 'guide') {
        expect(mocks.guideTask).toHaveBeenCalledExactlyOnceWith(
          address,
          'Original',
          expect.any(String),
          { attachmentIds: [42] }
        )
      } else {
        expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
        expect(mocks.sendMessage.mock.lastCall?.[4]).toEqual({
          attachmentIds: [42],
          interrupt: true,
        })
      }
      const client = (action === 'guide' ? mocks.guideTask : mocks.sendMessage).mock.lastCall![2]
      expect(client).not.toBe(id)
      expect(state.messages.filter(row => row.role === 'user').map(row => row.id)).toEqual([
        id,
        client,
      ])
      expect(queue.getSnapshot()).toEqual([])
    }
  )

  it('keeps the queue position but isolates every submitted edit from prior deliveries', async () => {
    const { queue, id, disconnect } = await restoreDisconnectedDraft()
    const sentIds = new Set([id])
    for (const content of ['Edited', 'Original', 'Edited']) {
      expect(queue.startEdit(id, 0)).toBe(true)
      mocks.sendMessage.mockRejectedValueOnce(disconnect)
      await act(() => queue.finishEdit(id, content))
      expect(queue.getSnapshot()).toMatchObject([{ id, content, status: 'failed' }])
      expect(state.running).toBe(false)
      const call = mocks.sendMessage.mock.lastCall!
      expect(call[1]).toBe(content)
      expect(sentIds.has(call[2])).toBe(false)
      sentIds.add(call[2])
      expect(call[4]).toEqual({ attachmentIds: [42] })
    }
    const client = mocks.sendMessage.mock.lastCall![2]
    await act(async () => {
      await queue.expedite(id, 'queue')
    })
    expect(mocks.sendMessage.mock.lastCall?.[2]).toBe(client)
    expect(state.messages.map(row => row.content)).toEqual(['Original', 'Done', 'Edited'])
    expect(state.messages.at(-1)).toMatchObject({ id: client, attachments: [attachment] })
    expect(mocks.sendMessage).toHaveBeenCalledTimes(5)
    expect(queue.getSnapshot()).toEqual([])
  })

  it('restores the attachments of an unchanged draft without sending it twice', async () => {
    const { queue, id } = await restoreDisconnectedDraft()
    expect(queue.startEdit(id, 0)).toBe(true)
    await act(() => queue.finishEdit(id, 'Original'))
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(state.running).toBe(false)
    expect(state.messages[0]).toMatchObject({ id, attachments: [attachment] })
    expect(queue.getSnapshot()).toEqual([])
  })

  it('releases completion notifications when a queued draft fails', async () => {
    const { actions, address, complete } = await openRunning()
    const results: string[] = []
    const stop = state.pendingSignals.subscribe((_target, _event, _id, reminder) => {
      if (reminder) results.push(reminder.kind)
    })
    const start = (subtaskId: string) =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, {
        name: 'response.created',
        payload: { ...address, subtaskId },
      })
    mocks.randomUUID.mockReturnValueOnce('draft')
    mocks.sendMessage.mockRejectedValueOnce(new Error('send failed'))
    await actions.submit('queue', 'First', [])
    await act(() => state.startNewConversation())
    await act(complete)
    expect(actions.queue!.getSnapshot()).toMatchObject([{ status: 'failed' }])
    expect(results).toEqual([])
    await act(() => start('independent'))
    await act(complete)
    expect(results).toEqual(['completed'])
    stop()
  })

  it('drains one follow-up per turn when a background completion precedes acceptance', async () => {
    const { actions, complete } = await openRunning()
    const results: string[] = []
    const stop = state.pendingSignals.subscribe((_target, _event, _id, reminder) => {
      if (reminder) results.push(reminder.kind)
    })
    mocks.randomUUID.mockReturnValueOnce('first').mockReturnValueOnce('second')
    await actions.submit('queue', 'One', [])
    await actions.submit('queue', 'Two', [])
    const receipt = deferred<{ accepted: boolean }>()
    const second = deferred<{ accepted: boolean }>()
    mocks.sendMessage.mockReturnValueOnce(receipt.promise).mockReturnValueOnce(second.promise)
    await act(() => state.startNewConversation())
    await act(complete)
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    await act(complete)
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    await act(() => receipt.resolve({ accepted: true }))
    expect(mocks.sendMessage.mock.calls.map(call => call[1])).toEqual(['One', 'Two'])
    expect(results).toEqual([])
    await act(complete)
    expect(results).toEqual(['completed'])
    await act(() => second.resolve({ accepted: true }))
    expect(actions.queue!.getSnapshot()).toEqual([])
    stop()
  })

  it('keeps a busy rejection queued until the executor finishes the intervening turn', async () => {
    const { actions, complete } = await openRunning()
    await actions.submit('queue', 'deferred', [])
    await act(() => state.startNewConversation())
    mocks.sendMessage.mockResolvedValueOnce({
      accepted: false,
      error: 'runtime task is already running',
    })
    await act(complete)
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(actions.queue!.getSnapshot()[0]?.status).toBe('queued')
    await act(complete)
    expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
    expect(actions.queue!.getSnapshot()).toEqual([])
  })

  it('withdraws pending messages and never replays a promoted guidance on completion', async () => {
    const { actions, address, complete } = await openRunning()
    const queue = actions.queue!
    await actions.submit('queue', 'discard', [])
    queue.cancel(queue.getSnapshot()[0]!.id)
    expect(queue.getSnapshot()).toEqual([])
    await actions.submit('queue', 'now', [attachment])
    const id = queue.getSnapshot()[0]!.id
    mocks.guideTask.mockResolvedValueOnce({ success: false, code: 'turn_not_active' })
    await act(async () => {
      await queue.expedite(id, 'guide')
    })
    expect(queue.getSnapshot()[0]).toMatchObject({
      status: 'failed',
      content: 'now',
      error: expect.stringContaining('guide · turn_not_active'),
    })
    expect(state.messages).toEqual([])
    await queue.expedite(id, 'queue')
    expect(queue.getSnapshot()[0]).toMatchObject({ status: 'queued', content: 'now', id })
    await act(() =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, {
        name: 'response.created',
        payload: { subtaskId: 'request' },
      })
    )
    mocks.guideTask.mockResolvedValueOnce({ accepted: true, turnId: 'native-turn' })
    await act(async () => {
      await queue.expedite(id, 'guide')
    })
    expect(mocks.guideTask).toHaveBeenLastCalledWith(address, 'now', id, { attachmentIds: [42] })
    expect(queue.getSnapshot()).toEqual([])
    expect(state.running).toBe(true)
    expect(state.messages[0]).toMatchObject({ runtimeGuidance: true, content: 'now' })
    expect(state.messages[1]?.blocks?.[0]).toMatchObject({
      status: 'streaming',
      subtaskId: 'request',
    })
    await act(() =>
      mocks.conversationSubscribe.mock.lastCall![1]({
        name: 'response.guidance.applied',
        payload: {
          taskId: address.taskId,
          subtaskId: 'request',
          data: { clientGuidanceId: id, message: 'now' },
        },
      })
    )
    expect(state.messages).toHaveLength(2)
    expect(state.messages[1]?.blocks?.[0]?.status).toBe('done')
    await act(complete)
    expect(mocks.sendMessage).not.toHaveBeenCalled()
  })

  it.each([
    'direct',
    'queued',
    'other id',
    'other turn',
    'reopened',
    'rejected',
    'denied',
    'late accepted',
    'late unrelated',
  ])(
    'retains only matching applied guidance across a lost or late HTTP receipt (%s)',
    async scenario => {
      const { actions, address, complete } = await openRunning()
      const queue = actions.queue!
      const files = [attachment, { ...attachment, id: 17, filename: 'second.txt' }]
      const payload = {
        deviceId: address.deviceId,
        taskId: address.taskId,
        subtaskId: 'request',
        clientUserMessageId: 'original-prompt',
      }
      await act(() =>
        mocks.lifecycleSubscribe.mock.lastCall![0](address, { name: 'response.created', payload })
      )
      const receipt = deferred<{ accepted: boolean }>()
      mocks.guideTask.mockReturnValueOnce(receipt.promise)
      const id = 'client-guidance'
      mocks.randomUUID.mockReturnValueOnce(id)
      const direct = scenario === 'direct'
      const late = scenario === 'late accepted' || scenario === 'late unrelated'
      if (!direct) await actions.submit('queue', 'now', files)
      const sent = direct
        ? actions.submit('guide', 'now', files)
        : queue.expedite(queue.getSnapshot()[0]!.id, 'guide')
      try {
        expect(mocks.guideTask).toHaveBeenCalledExactlyOnceWith(address, 'now', id, {
          attachmentIds: [42, 17],
        })
        if (scenario === 'reopened') {
          const item = state.conversations[0]!
          await denyOnReconnect()
          await act(() => state.openConversation(item))
        }
        const clientGuidanceId =
          scenario === 'other id' || scenario === 'late unrelated' ? 'another' : id
        const subtaskId = scenario === 'other turn' ? 'another' : 'request'
        await act(() =>
          mocks.conversationSubscribe.mock.lastCall![1]({
            name: 'response.guidance.applied',
            payload: {
              ...payload,
              subtaskId,
              data: { guidanceId: 'native', clientGuidanceId, message: 'now' },
            },
          })
        )
        expect(state.messages).toMatchObject([
          { id: clientGuidanceId, subtaskId, runtimeGuidance: true, status: 'completed' },
          { role: 'assistant', blocks: [{ status: 'done' }] },
        ])
        if (late) {
          mocks.transcript.mockRejectedValueOnce(new Error('offline'))
          const event = { name: 'response.completed', payload }
          await act(async () => {
            mocks.lifecycleSubscribe.mock.lastCall![0](address, event)
            mocks.conversationSubscribe.mock.lastCall![1](event)
          })
          expect(state.running).toBe(false)
        }
        await act(async () => {
          if (late) receipt.resolve({ accepted: true })
          else if (scenario === 'rejected') receipt.resolve({ accepted: false })
          else if (scenario === 'denied') receipt.reject(new RuntimeApiError('denied', 403))
          else receipt.reject(new TypeError('Network request failed'))
          const status = await sent
          if (direct) expect(status).toBe('已发送引导')
        })
        if (scenario === 'late unrelated') {
          expect(queue.getSnapshot()).toEqual([])
          expect(state.messages).toMatchObject([{ id: 'another' }, { role: 'assistant' }])
          expect(state.messages[0]?.attachments).toBeUndefined()
        } else if (direct || scenario === 'queued' || late) {
          expect(queue.getSnapshot()).toEqual([])
          expect(state.messages).toMatchObject([
            { id, subtaskId: 'request', status: 'completed', attachments: files },
            { role: 'assistant', blocks: [{ status: 'done' }] },
          ])
        } else {
          expect(queue.getSnapshot()).toMatchObject([{ id, status: 'failed', attachments: files }])
          expect(state.messages[0]?.attachments).toBeUndefined()
        }
      } finally {
        receipt.resolve({ accepted: true })
        await sent
      }
      if (late) expect(state.running).toBe(false)
      else await act(complete)
      expect(mocks.guideTask).toHaveBeenCalledOnce()
      expect(mocks.sendMessage).not.toHaveBeenCalled()
    }
  )

  it('only forces guidance for the executing persistent turn while the work list is idle', async () => {
    function QueueHarness() {
      state = useMobileRuntime(config, 7)
      return null
    }
    const work = workFor('app-record-11')
    const task = work.chats[0]!.tasks[0]!
    task.running = false
    task.executionState = {
      phase: 'idle',
      revision: '1',
      turnId: null,
      latestTurnId: 'last',
      outcome: 'succeeded',
    }
    mocks.listWork.mockResolvedValue(work)
    mocks.transcript.mockResolvedValue({ taskId: 'task', running: false, messages: [] })
    await act(() => {
      renderer = create(<QueueHarness />)
    })
    await act(() => state.openConversation(state.conversations[0]!))
    const emit = (name: string, payload: Record<string, unknown>) =>
      mocks.lifecycleSubscribe.mock.lastCall![0](state.currentAddress, { name, payload })
    for (const reasoning of ['persistent', 'high', 'persistent', 'high']) {
      const persistent = reasoning === 'persistent'
      await act(() => state.selectModel(state.selectedModel!, { reasoning }))
      await act(async () => {
        expect(await state.send('Continue')).toBe(true)
      })
      const modelSelection = mocks.sendMessage.mock.lastCall![3]
      expect(modelSelection.options.reasoning).toBe(reasoning)
      expect(state.followUp!.behavior).toBe('queue')
      const subtaskId = String(mocks.sendMessage.mock.calls.length)
      const runningList = state.conversations
      await act(() => emit('response.created', { subtaskId, data: { task: { modelSelection } } }))
      expect(state.conversations).toBe(runningList)
      expect(state.followUp!.behavior).toBe(persistent ? 'send-only' : 'queue')
      await act(() =>
        state.selectModel(state.selectedModel!, { reasoning: persistent ? 'high' : 'persistent' })
      )
      await act(() => emit('response.in_progress', { subtaskId }))
      expect(state.followUp!.behavior).toBe(persistent ? 'send-only' : 'queue')
      if (persistent) {
        mocks.randomUUID.mockReturnValueOnce('guide-' + subtaskId)
        await act(async () => {
          await state.followUp!.submit('guide', 'steer', [])
        })
        expect(state.messages).toContainEqual(
          expect.objectContaining({ runtimeGuidance: true, subtaskId })
        )
      }
      await act(() => emit('response.completed', { subtaskId, modelSelection }))
      expect(state.followUp!.behavior).toBe('queue')
    }
    expect(mocks.guideTask).toHaveBeenCalledTimes(2)
  })

  it('sends between goal turns and guides a live turn even before the work list updates', async () => {
    const work = workFor('app-record-11')
    const task = work.chats[0]!.tasks[0]!
    task.running = true
    task.goalStatus = 'active'
    task.executionState = {
      phase: 'recovering',
      revision: '7',
      turnId: null,
      latestTurnId: 'last',
      outcome: null,
    }
    const { actions, address } = await openRunning(work)
    await act(async () => {
      expect(await actions.submit('guide', 'next', [attachment])).toBe('已发送')
    })
    expect(mocks.guideTask).not.toHaveBeenCalled()
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      address,
      'next',
      expect.any(String),
      expect.anything(),
      { attachmentIds: [42] }
    )
    expect(state.messages.at(-1)?.runtimeGuidance).toBe(false)
    await act(() =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, {
        name: 'response.created',
        payload: {},
      })
    )
    await act(async () => {
      await actions.submit('queue', 'steer', [])
      const queue = actions.queue!
      await queue.expedite(queue.getSnapshot()[0]!.id, 'guide')
    })
    expect(mocks.guideTask).toHaveBeenCalledExactlyOnceWith(address, 'steer', expect.any(String), {
      attachmentIds: [],
    })
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
  })

  it.each(['live', 'other', 'rejected', 'reopened', 'history'])(
    'accepts an interrupted send only with confirmation from its original conversation (%s)',
    async source => {
      const { actions, address } = await openRunning()
      const receipt = deferred<{ accepted: boolean; error?: string }>()
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      const sent = actions.submit('interrupt', 'replace', [attachment])
      try {
        expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
          address,
          'replace',
          expect.any(String),
          expect.anything(),
          { attachmentIds: [42], interrupt: true }
        )
        const id = mocks.sendMessage.mock.lastCall![2]
        const clientUserMessageId = source === 'other' ? 'unrelated' : id
        const subtaskId = 'replacement'
        if (source === 'reopened') {
          const item = state.conversations[0]!
          await denyOnReconnect()
          await act(() => state.openConversation(item))
        }
        if (source === 'history') {
          mocks.transcript.mockResolvedValueOnce({
            taskId: address.taskId,
            running: true,
            messages: [
              { id: 'native', clientUserMessageId, role: 'user', content: 'replace', subtaskId },
              { id: 'reply', role: 'assistant', content: 'Reply', subtaskId, status: 'streaming' },
            ],
          })
          await act(async () => {
            mocks.conversationSubscribe.mock.lastCall![2]()
          })
        } else {
          const emit = (name: string, data: Record<string, unknown>) => {
            const event = { name, payload: { ...address, clientUserMessageId, subtaskId, data } }
            mocks.lifecycleSubscribe.mock.lastCall![0](address, event)
            mocks.conversationSubscribe.mock.lastCall![1](event)
          }
          await act(() => {
            emit('response.created', {})
            emit('response.output_text.delta', {
              item_id: 'reply',
              delta: 'Reply',
              item_offset_chars: 0,
            })
          })
        }
        expect(state.messages.at(-1)?.content).toBe('Reply')
        const accepted = source === 'live' || source === 'history'
        await act(async () => {
          if (source === 'rejected') receipt.resolve({ accepted: false, error: 'Rejected' })
          else receipt.reject(new TypeError('Network request failed'))
          if (accepted) await expect(sent).resolves.toBe('已打断并发送')
          else
            await expect(sent).rejects.toThrow(
              source === 'rejected' ? 'Rejected' : 'Network request failed'
            )
        })
        expect(state.running).toBe(true)
        expect(mocks.sendMessage).toHaveBeenCalledOnce()
        if (accepted) {
          expect(state.messages).toMatchObject([
            { role: 'user', id, content: 'replace', subtaskId, attachments: [attachment] },
            { role: 'assistant', content: 'Reply', subtaskId, status: 'streaming' },
          ])
        } else expect(state.messages).toMatchObject([{ role: 'assistant', content: 'Reply' }])
      } finally {
        receipt.resolve({ accepted: true })
      }
    }
  )

  it('keeps the failed interrupt status with its original queue item', async () => {
    const { actions } = await openRunning()
    await actions.submit('queue', 'replace', [attachment])
    const queue = actions.queue!
    const id = queue.getSnapshot()[0]!.id
    mocks.sendMessage.mockRejectedValueOnce(Object.assign(new Error('denied'), { status: 403 }))
    await act(async () => {
      await queue.expedite(id, 'interrupt')
    })
    expect(queue.getSnapshot()[0]).toMatchObject({
      id,
      status: 'failed',
      error: 'denied\ninterrupt · HTTP 403',
    })
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
  })

  it('atomically interrupts with the selected queued content and preserves the id', async () => {
    const { actions, address } = await openRunning()
    await actions.submit('queue', 'replace', [attachment])
    const queue = actions.queue!
    const id = queue.getSnapshot()[0]!.id
    await act(async () => {
      await queue.expedite(id, 'interrupt')
    })
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      address,
      'replace',
      id,
      expect.anything(),
      { attachmentIds: [42], interrupt: true }
    )
    expect(queue.getSnapshot()).toEqual([])
    const emit = (name: string, subtaskId: string) =>
      mocks.lifecycleSubscribe.mock.lastCall![0](address, { name, payload: { subtaskId } })
    await act(() => emit('response.created', 'replacement'))
    await actions.submit('queue', 'next', [])
    await act(() => emit('response.completed', 'previous'))
    expect(state.running).toBe(true)
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(queue.getSnapshot()[0]?.content).toBe('next')
    await act(() => emit('response.completed', 'replacement'))
    expect(mocks.sendMessage.mock.calls.map(call => call[1])).toEqual(['replace', 'next'])
  })

  it.each([true, false])(
    'corrects guidance with running=%s and retains attachment ownership',
    async running => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      mocks.transcript.mockResolvedValue({
        taskId: 'task',
        running,
        messages: [
          {
            role: 'user',
            id: 'original',
            clientUserMessageId: 'guide',
            content: 'old',
            runtimeGuidance: true,
            attachments: [attachment],
          },
          { role: 'assistant', id: 'reply', content: 'reply', status: 'completed' },
        ],
      })
      await act(() => state.openConversation(state.conversations[0]!))
      const target = state.messages[0]!
      await act(() => state.followUp!.correct!(target, 'updated', running))
      if (running) {
        expect(mocks.guideTask).toHaveBeenCalledExactlyOnceWith(
          state.currentAddress,
          expect.stringContaining('updated'),
          expect.any(String),
          { attachmentIds: [42] }
        )
        expect(state.messages[0]!.content).toBe('old')
        expect(state.messages.at(-1)?.runtimeGuidance).toBe(true)
      } else {
        expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
          state.currentAddress,
          expect.stringContaining('updated'),
          expect.any(String),
          expect.anything(),
          {
            attachmentIds: [42],
            guidanceCorrection: { clientGuidanceId: 'guide', content: 'updated' },
          }
        )
        expect(state.messages.map(item => item.content)).toEqual(['updated', 'reply'])
      }
    }
  )

  it('offers only the current completed assistant turn and retires it when sending', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    expect(state.replyPrediction).toBeNull()
    mocks.transcript.mockResolvedValue({
      taskId: 'task',
      running: false,
      messages: [
        { id: 'answer', role: 'assistant', turnId: 'turn-1', content: 'Done', status: 'completed' },
      ],
    })
    await act(() => state.openConversation(state.conversations[0]!))
    expect(state.replyPrediction?.key).toContain('turn-1')
    await act(async () => {
      await state.send('Continue')
    })
    expect(state.replyPrediction).toBeNull()
  })

  it.each(['new', 'existing'] as const)(
    'keeps complete %s message attachments through sending, confirmation and transcript reload',
    async kind => {
      const attachment: Attachment = {
        id: 42,
        filename: 'report.pdf',
        file_size: 150,
        mime_type: 'application/pdf',
        status: 'ready',
        file_extension: 'pdf',
        created_at: '2026-11-14T10:00:00Z',
        workspace_file: {
          device_id: 'storage-device',
          workspace_path: '/project',
          path: 'report.pdf',
        },
        ui_group_id: 'files',
        ui_group_role: 'primary',
      }
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (kind === 'existing') await act(() => state.openConversation(state.conversations[0]!))
      const response = deferred<{ accepted: boolean; taskId: string; workspacePath: string }>()
      const operation = kind === 'new' ? mocks.create : mocks.sendMessage
      operation.mockReturnValue(response.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Inspect', { attachmentIds: [42], attachments: [attachment] })
      })
      expect(state.messages[0]).toMatchObject({ attachments: [attachment], pendingDelivery: true })
      const currentAddress = state.currentAddress!
      await act(async () => {
        response.resolve({ accepted: true, taskId: currentAddress.taskId, workspacePath: '/work' })
        expect(await send).toBe(true)
      })
      expect(state.messages[0]).toMatchObject({ attachments: [attachment], pendingDelivery: false })
      if (kind === 'new') {
        expect(mocks.create.mock.calls[0]![0].attachmentIds).toEqual([42])
        expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('attachments')
      } else {
        expect(mocks.sendMessage.mock.calls[0]).toHaveLength(5)
        expect(mocks.sendMessage.mock.calls[0]![4]).toEqual({ attachmentIds: [42] })
      }
      mocks.transcript.mockResolvedValue({
        taskId: currentAddress.taskId,
        workspacePath: '/work',
        runtime: 'codex',
        messages: [
          {
            id: 'provider-user',
            clientUserMessageId: 'user-message-id',
            role: 'user',
            content: 'Inspect',
          },
        ],
      })
      await act(() =>
        state.openConversation({
          address: currentAddress,
          sourceWorkspacePath: '/work',
          title: 'Inspect',
          deviceName: 'Computer',
          projectName: null,
          updatedAt: 10,
          running: false,
        })
      )
      expect(state.messages).toHaveLength(1)
      expect(state.messages[0].attachments).toEqual([attachment])
    }
  )

  it('returns the same API instance and resolves the storage device and final worktree after work refresh', async () => {
    const work = workFor('app-record-11')
    const workspace = {
      ...work.chats[0],
      workspaceSource: 'remote',
      remoteHostId: 'storage-device',
      workspaceKind: 'worktree',
      worktreeId: 'task',
      workspacePath: '/worktree',
      tasks: [{ ...work.chats[0].tasks[0], status: 'queued' }],
    }
    mocks.listWork.mockResolvedValue({ ...work, chats: [workspace] })
    await mount()
    const api = state.api
    await act(() => state.openConversation(state.conversations[0]!))
    expect(state.fileTarget).toBeNull()
    mocks.listWork.mockResolvedValue({
      ...work,
      chats: [
        {
          ...workspace,
          tasks: [{ ...workspace.tasks[0], status: 'running' }],
        },
      ],
    })
    await act(() => state.refresh())
    expect(state.api).toBe(api)
    expect(state.fileTarget).toEqual({
      deviceId: 'storage-device',
      path: '/worktree',
      taskId: 'task',
      workspaceSource: 'remote',
    })
  })

  it('never exposes the project source while a newly requested worktree is provisional or queued', async () => {
    const work = workFor('app-record-11')
    mocks.listWork.mockResolvedValue(work)
    await mount()
    await act(() => state.startNewConversation(work.chats[0]))
    expect(state.fileTarget?.path).toBe('/work')
    const response = deferred<{
      accepted: boolean
      taskId: string
      workspacePath: string
      status: string
    }>()
    mocks.create.mockReturnValue(response.promise)
    let send!: Promise<boolean>
    await act(() => {
      send = state.send('Inspect', {
        executionMode: 'git_worktree',
        worktreeBranch: 'feature/preview',
      })
    })
    expect(state.fileTarget).toBeNull()
    const taskId = state.currentAddress!.taskId
    await act(async () => {
      response.resolve({ accepted: true, taskId, workspacePath: '/work', status: 'queued' })
      expect(await send).toBe(true)
    })
    expect(state.fileTarget).toBeNull()
    const ready = {
      ...work.chats[0],
      workspaceKind: 'worktree',
      worktreeId: taskId,
      workspacePath: '/final-worktree',
      tasks: [{ ...work.chats[0].tasks[0], taskId, status: 'running' }],
    }
    mocks.listWork.mockResolvedValue({ ...work, chats: [ready] })
    await act(() => state.refresh())
    expect(state.fileTarget).toEqual({ deviceId: 'app-record-11', path: '/final-worktree', taskId })
  })

  it.each([null, 'feature/starting-point'])(
    'creates a managed worktree with optional starting branch %s',
    async branch => {
      const work = workFor('app-record-11')
      mocks.listWork.mockResolvedValue(work)
      await mount()
      await act(() => state.startNewConversation(work.chats[0]))
      await act(async () => {
        expect(
          await state.send('Inspect in isolation', {
            executionMode: 'git_worktree',
            worktreeBranch: branch,
          })
        ).toBe(true)
      })
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: 'app-record-11',
          workspacePath: '/work',
          execution: { workspace: { source: 'git_worktree', ...(branch ? { branch } : {}) } },
        })
      )
      expect(state.currentAddress?.workspaceKind).toBe('worktree')
    }
  )

  it('binds the first task to the newly created project when two projects share a path', async () => {
    await mount()
    const deviceId = 'app-record-11'
    const workspace = { ...workFor(deviceId).chats[0]!, tasks: [] }
    state.api.upsertLocalProject = async input => ({ ...input, accepted: true })
    mocks.randomUUID.mockReturnValueOnce('new-project')
    const projects = ['existing-project', 'new-project'].map(key => ({
      project: {
        key,
        name: key,
        source: 'local_project',
        roots: (key === 'existing-project'
          ? [workspace.workspacePath, '/extra']
          : [workspace.workspacePath]
        ).map(path => ({ kind: 'local', path })),
      },
      deviceWorkspaces: [{ ...workspace }],
    }))
    mocks.listWork.mockResolvedValue({
      ...emptyWork,
      projects,
    })
    await act(async () => {
      const created = await state.createProject(
        { deviceId, workspacePath: workspace.workspacePath, name: 'new-project' },
        () => true
      )
      expect(created.ready).toBe(true)
    })
    expect(state.selectedProject?.key).toBe('new-project')
    for (const group of [...projects, ...projects]) {
      await act(() => state.selectWorkspace(group.deviceWorkspaces[0]!, group.project))
      expect(state.selectedProject?.key).toBe(group.project.key)
    }
    await act(async () => {
      expect(await state.send('Inspect this project')).toBe(true)
    })
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({
      deviceId,
      workspacePath: workspace.workspacePath,
      runtimeProjectKey: 'new-project',
      runtimeWorkspaceRoots: [workspace.workspacePath],
    })
    expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('runtimeProjectName')
    await act(() => state.startNewConversation(workspace))
    await act(async () => {
      expect(await state.send('Use the path alone')).toBe(true)
    })
    expect(mocks.create.mock.calls[1]![0]).not.toHaveProperty('runtimeProjectKey')
    expect(mocks.create.mock.calls[1]![0]).not.toHaveProperty('runtimeWorkspaceRoots')
  })

  it('keeps the source project when opening a chat and starting another on a shared path', async () => {
    const deviceId = 'app-record-11'
    const workspace = workFor(deviceId).chats[0]!
    const projects = ['first', 'second'].map(key => ({
      project: {
        key,
        name: key,
        source: 'local_project' as const,
        stateDeviceId: deviceId,
        sidebarStateKey: `sidebar-${key}`,
        roots: (key === 'second' ? ['/work', '/extra'] : ['/work']).map(path => ({
          kind: 'local' as const,
          path,
        })),
      },
      deviceWorkspaces: [
        {
          ...workspace,
          tasks: [{ ...workspace.tasks[0]!, taskId: key, workspacePath: `/worktrees/${key}` }],
        },
      ],
    }))
    mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
    mocks.listWork.mockImplementation(async (id: string) =>
      id === deviceId ? { projects, chats: [workspace], totalTasks: 3 } : workFor(id)
    )
    await mount()
    const standalone = state.conversations.find(row => !row.projectKey)!
    const first = state.conversations.find(row => row.projectKey === 'sidebar-first')!
    for (const item of [
      standalone,
      { ...first, projectStateDeviceId: 'other-device' },
      { ...first, projectKey: 'sidebar-second' },
      { ...first, sourceWorkspacePath: '/moved' },
    ]) {
      await act(() => state.openConversation(item))
      expect(state.selectedProject).toBeNull()
      expect(state.selectedWorkspace).toEqual(item === standalone ? workspace : null)
    }
    for (const group of [...projects, ...projects]) {
      const item = state.conversations.find(
        row => row.projectKey === group.project.sidebarStateKey
      )!
      // Work Overview can open another device's task while the list shows a different device.
      if (group === projects[1]) await act(() => state.selectDevice(socketDevice.device_id))
      await act(() => state.openConversation(item))
      expect(state.selectedDeviceId).toBe(deviceId)
      expect(state.currentAddress?.workspacePath).toBe(`/worktrees/${group.project.key}`)
      expect(state.selectedProject).toEqual(group.project)
      expect(state.selectedWorkspace?.tasks[0]?.taskId).toBe(group.project.key)
    }
    await act(() => state.startNewConversation(state.selectedWorkspace!, state.selectedProject!))
    await act(async () => {
      expect(await state.send('Inspect the second project')).toBe(true)
    })
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({
      deviceId,
      runtimeProjectKey: 'second',
      workspacePath: '/work',
      runtimeWorkspaceRoots: ['/work', '/extra'],
    })
    expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('runtimeProjectName')
    state.api.removeWorkspace = async input => ({ ...input, accepted: true, runtime: 'codex' })
    mocks.listWork.mockResolvedValue({
      projects: [projects[1]!],
      chats: [workspace],
      totalTasks: 2,
    })
    await act(() => state.removeProject(projects[0]!))
    expect(state.selectedProject?.key).toBe('second')
    mocks.listWork.mockResolvedValue(workFor(deviceId))
    await act(() => state.removeProject(projects[1]!))
    expect(state.selectedProject).toBeNull()
    expect(state.selectedWorkspace).toBeNull()
  })

  it('coalesces rapid opens from one pending task inventory', async () => {
    const deviceId = socketDevice.device_id
    const base = workFor(deviceId).chats[0]!
    const tasks = ['one', 'two', 'three'].map(taskId => ({
      ...base.tasks[0]!,
      taskId,
      updatedAt: 1,
      interactionStatus: 'awaitingUserReply' as const,
    }))
    const project = { key: 'source', name: 'Source', stateDeviceId: deviceId }
    const work = {
      projects: [{ project, deviceWorkspaces: [{ ...base, tasks }] }],
      chats: [],
      totalTasks: tasks.length,
    }
    mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
    await mount()
    const pending = deferred<RuntimeWorkListResponse>()
    const newer = deferred<RuntimeWorkListResponse>()
    mocks.listWork.mockClear().mockReturnValueOnce(pending.promise).mockReturnValue(newer.promise)
    const updated = [tasks[0]!, { ...tasks[1]!, updatedAt: 2 }, { ...tasks[2]!, updatedAt: 2 }]
    const latest = {
      ...work,
      projects: [{ project, deviceWorkspaces: [{ ...base, tasks: updated }] }],
    }
    state.api.pendingRuntimeWork = vi.fn().mockResolvedValueOnce(work).mockResolvedValue(latest)
    state.api.getPendingTranscript = vi.fn().mockImplementation(async ({ taskId }) => ({
      taskId,
      runtime: 'codex',
      workspacePath: '/work',
      turns: [],
      messages: [
        {
          id: 'ask',
          turnId: 'turn',
          subtaskId: 'turn',
          role: 'assistant',
          createdAt: '2026-10-29T00:00:00Z',
          content: 'Check.',
          blocks: [
            {
              id: 'question',
              type: 'tool',
              tool_name: 'request_user_input',
              status: 'done',
              render_payload: {
                kind: 'request_user_input',
                itemId: 'choice',
                delivery: 'async',
                questions: [{ id: 'release', question: 'Which release?' }],
              },
            },
          ],
        },
      ],
    }))
    const signal = new AbortController().signal
    const first = await readPendingRuntime(state.api, deviceId, signal)
    vi.mocked(state.api.getPendingTranscript).mockRejectedValueOnce(new Error('Unavailable'))
    const onError = vi.fn()
    const refreshed = await readPendingRuntime(state.api, deviceId, signal, {
      previous: first,
      onError,
    })
    expect(onError).toHaveBeenCalledTimes(1)
    expect(state.api.getPendingTranscript).toHaveBeenCalledTimes(5)
    for (const [i, rows] of [first, refreshed].entries()) {
      expect(rows).toHaveLength(3)
      for (const row of [...rows, ...rows]) {
        await act(() => state.openConversation(row.conversation!))
        expect(mocks.listWork).toHaveBeenCalledTimes(i + 1)
      }
    }
    await act(async () => newer.resolve(latest))
    await act(async () => pending.resolve(emptyWork))
    expect(state.selectedProject).toEqual(project)
    expect(state.selectedWorkspace?.tasks).toEqual(updated)
    const moved = { ...project, roots: [{ kind: 'local', path: '/changed' }] }
    const changed = {
      ...latest,
      projects: [{ ...latest.projects[0]!, project: moved }],
    }
    state.api.pendingRuntimeWork = vi.fn().mockResolvedValue(changed)
    const stable = await readPendingRuntime(state.api, deviceId, signal, { previous: refreshed })
    const reads = vi.mocked(state.api.getPendingTranscript).mock.calls.length
    const relocated = { ...moved, roots: [{ kind: 'local', path: '/relocated' }] }
    const latestRoots = { ...changed, projects: [{ ...changed.projects[0]!, project: relocated }] }
    mocks.listWork.mockResolvedValue(changed)
    await act(() => state.openConversation(stable[0]!.conversation!))
    state.api.pendingRuntimeWork = vi.fn().mockResolvedValue(latestRoots)
    const rows = await readPendingRuntime(state.api, deviceId, signal, { previous: stable })
    expect(state.api.getPendingTranscript).toHaveBeenCalledTimes(reads)
    mocks.listWork.mockClear().mockResolvedValue(latestRoots)
    for (const row of rows) await act(() => state.openConversation(row.conversation!))
    expect(state.selectedProject).toEqual(relocated)
    expect(mocks.listWork).toHaveBeenCalledOnce()
  })

  it.each([
    'uncached',
    'stale',
    'refreshing',
    'interrupted',
    'inbox-only',
    'inbox-only-stale',
    'standalone',
    'standalone-stale',
    'standalone-refreshing',
    'listed',
    'lookup',
    'lookup-stale',
    'lookup-refreshing',
  ])('loads a missing task workspace once (%s)', async scenario => {
    const deviceId = socketDevice.device_id
    const base = workFor(deviceId).chats[0]!
    const task = { ...base.tasks[0]!, taskId: 'new-overview-task', workspacePath: '/checkout' }
    const inboxTasks = [task, { ...task, taskId: 'other-inbox-task' }]
    const standalone = scenario.startsWith('standalone')
    const inboxOnly = scenario.startsWith('inbox-only')
    const workspace = {
      ...base,
      tasks: standalone || scenario === 'listed' ? inboxTasks : [task],
    }
    const project = { key: 'source', name: 'Source', stateDeviceId: deviceId }
    const work = {
      projects: standalone ? [] : [{ project, deviceWorkspaces: [workspace] }],
      chats: standalone ? [workspace] : [],
      totalTasks: workspace.tasks.length,
    }
    mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
    mocks.listWork.mockImplementation(async (id: string) => workFor(id))
    await mount()
    if (scenario.endsWith('stale')) await act(() => state.selectDevice(deviceId))
    const earlier = deferred<RuntimeWorkListResponse>()
    if (scenario.endsWith('refreshing')) {
      mocks.listWork.mockReturnValueOnce(earlier.promise)
      await act(() => state.selectDevice(deviceId))
    }
    const pending = deferred<RuntimeWorkListResponse>()
    mocks.listWork.mockClear()
    mocks.listWork.mockImplementation((id: string) =>
      id === deviceId ? pending.promise : Promise.resolve(workFor(id))
    )
    const inbox =
      inboxOnly || standalone || scenario === 'listed'
        ? projectAssistantWork(
            [{ id: '@primary', ownerId: 7, deviceId, name: 'Assistant' }],
            {
              work: inboxOnly ? undefined : work,
              inbox: {
                items: inboxTasks.map(entry => ({
                  taskId: entry.taskId,
                  roleId: '@primary',
                  title: 'Inbox task',
                  status: 'sending' as const,
                  updatedAt: '2026-12-01T00:00:00Z',
                  messageCount: 1,
                  task: entry,
                })),
                sourceErrors: [],
              },
            },
            'Cloud'
          )
        : undefined
    const address = { deviceId, taskId: task.taskId, workspacePath: task.workspacePath }
    const item = scenario.startsWith('lookup')
      ? fromTaskLookup(assistantConversationItem(address, task.title, deviceId), task)
      : (inbox?.[0]?.item ?? flattenConversations(work)[0]!)
    const other = inbox ? inbox[1]!.item : item
    for (const row of [item, other, item, other, item]) await act(() => state.openConversation(row))
    if (scenario === 'inbox-only-stale') {
      expect(mocks.listWork).not.toHaveBeenCalled()
      expect(state.selectedWorkspace).toBeNull()
      expect(state.selectedProject).toBeNull()
      return
    }
    expect(mocks.listWork).toHaveBeenCalledTimes(1)
    expect(state.selectedProject).toBeNull()
    if (scenario === 'interrupted') await act(() => state.startNewConversation())
    await act(async () => pending.resolve(work))
    expect(state.selectedProject).toEqual(scenario === 'interrupted' || standalone ? null : project)
    if (scenario.endsWith('refreshing')) {
      await act(async () => earlier.resolve(workFor(deviceId)))
      expect(state.selectedProject).toEqual(standalone ? null : project)
      expect(state.selectedWorkspace).toEqual(workspace)
    }
    if (inbox) {
      await act(() => state.openConversation(other))
      expect(state.selectedProject).toEqual(scenario === 'listed' ? project : null)
      expect(state.listSnapshotReady).toBe(true)
    }
    await act(() => state.openConversation(item))
    expect(state.selectedProject).toEqual(standalone ? null : project)
    expect(state.selectedWorkspace).toEqual(workspace)
    expect(mocks.listWork).toHaveBeenCalledTimes(1)
  })

  it.each(['empty', 'loading', 'moved', 'switch', 'switch-loading'])(
    'opens a notification sharing the first device list read (%s)',
    async scenario => {
      const switching = scenario.startsWith('switch')
      const deviceId = switching ? 'app-record-12' : 'app-record-11'
      const work = workFor(deviceId)
      const workspace = work.chats[0]!
      const task = workspace.tasks[0]!
      const initial = deferred<RuntimeWorkListResponse>()
      const previous = deferred<RuntimeWorkListResponse>()
      if (switching) {
        const next = { ...computer, id: 12, device_id: 'other', execution_target_id: deviceId }
        mocks.devices.mockResolvedValue({ items: [computer, next] })
        mocks.listWork.mockImplementation((id: string) =>
          id === deviceId ? initial.promise : previous.promise
        )
      }
      if (scenario === 'loading') mocks.listWork.mockReturnValueOnce(initial.promise)
      if (scenario === 'moved') {
        const stale = workFor(deviceId)
        stale.chats[0]!.tasks[0]!.workspacePath = '/previous'
        mocks.listWork.mockResolvedValueOnce(stale)
      }
      await act(async () => {
        renderer = create(<Harness />)
      })
      expect(state.selectedDeviceId).toBe('app-record-11')
      if (scenario === 'switch-loading') {
        await act(async () => {
          void state.refreshWork(deviceId)
        })
      }
      await act(async () => {
        await openTaskNotification(
          { deviceId, taskId: task.taskId, scope: 'current' },
          {
            scope: 'current',
            deviceName: deviceId,
            active: () => true,
            readTask: async () => ({ ...task, title: '' }),
            open: state.openConversation,
          }
        )
      })
      expect(state.currentAddress?.taskId).toBe(task.taskId)
      expect(mocks.transcript).toHaveBeenCalledOnce()
      expect(state.selectedDeviceId).toBe(deviceId)
      expect(mocks.listWork.mock.calls.map(([id]) => id)).toEqual(
        switching ? ['app-record-11', deviceId] : [deviceId]
      )
      expect(state.selectedWorkspace).toBeNull()
      expect(state.currentTitle).toBe('会话')
      if (switching) await act(async () => previous.resolve(emptyWork))
      if (switching || scenario === 'loading') await act(async () => initial.resolve(work))
      else {
        mocks.listWork.mockResolvedValueOnce(work)
        await act(async () => {
          await state.refreshWork(deviceId)
        })
      }
      expect(state.selectedWorkspace).toEqual(workspace)
      expect(state.loading).toBe(false)
      expect(state.currentTitle).toBe(task.title)
    }
  )

  function overviewProject(deviceId: string, key = 'source', extraRoot = '/extra') {
    const workspace = workFor(deviceId).chats[0]!
    workspace.tasks[0]!.runtimeHandle = { origin: { initiatedBy: 'stand_in', userId: 7 } }
    const project = {
      key,
      name: 'Source',
      source: 'local_project' as const,
      stateDeviceId: deviceId,
      roots: [workspace.workspacePath, extraRoot].map(path => ({ kind: 'local' as const, path })),
    }
    const work = {
      projects: [{ project, deviceWorkspaces: [workspace] }],
      chats: [],
      totalTasks: 1,
    }
    const item = projectAssistantWork(
      [{ id: '@primary', ownerId: 7, deviceId, name: 'Assistant' }],
      { work },
      workspace.deviceName
    )[0]!.item
    return { item, work, project, workspace }
  }

  it.each(['key', 'roots'])(
    'updates a cached overview task after a project %s change',
    async field => {
      const deviceId = 'app-record-11'
      const before = overviewProject(deviceId)
      mocks.listWork.mockResolvedValue(before.work)
      await mount()
      await act(() => state.openConversation(before.item))
      expect(state.selectedProject).toEqual(before.project)
      const next =
        field === 'key'
          ? overviewProject(deviceId, 'moved')
          : overviewProject(deviceId, 'source', '/updated')
      const pending = deferred<RuntimeWorkListResponse>()
      mocks.listWork.mockClear().mockReturnValueOnce(pending.promise)
      if (field === 'roots') {
        await act(() => state.refreshActiveWorkspace(next.item))
        await act(() => state.refreshActiveWorkspace(before.item))
      } else await act(() => state.openConversation(next.item))
      expect(state.workspacePending).toBe(true)
      expect(state.selectedProject).toBeNull()
      expect(state.selectedWorkspace).toBeNull()
      await act(async () => pending.resolve(next.work))
      expect(state.workspacePending).toBe(false)
      expect(state.selectedProject).toEqual(next.project)
      expect(state.selectedWorkspace).toEqual(next.workspace)
      await act(() => state.openConversation(next.item))
      expect(state.selectedProject).toEqual(next.project)
      expect(mocks.listWork.mock.calls.map(([id]) => id)).toEqual([deviceId])
    }
  )

  function setCloudConnected(connected: boolean) {
    return act(() => {
      mocks.cloudConnection = { connected, error: null }
      mocks.cloudListeners.forEach(listener => listener())
    })
  }

  it('shares a newer device read across alternating overview snapshots', async () => {
    const first = overviewProject('app-record-11')
    const next = overviewProject('app-record-11', 'source', '/updated')
    await mount()
    mocks.listWork.mockClear().mockResolvedValue(first.work)
    await act(() => state.openConversation(first.item))
    const pending = deferred<RuntimeWorkListResponse>()
    mocks.listWork.mockReturnValue(pending.promise)
    await act(() => state.openConversation(next.item))
    await act(() => state.openConversation(first.item))
    await act(async () => pending.resolve(next.work))
    expect(state.selectedProject).toEqual(next.project)
    for (const row of [next, first, next, first]) {
      await act(() => state.openConversation(row.item))
      expect(state.selectedProject).toEqual(next.project)
    }
    expect(mocks.listWork).toHaveBeenCalledTimes(2)
  })

  it.each(['discovery', 'connection', 'left', 'all', 'offline', 'other-device'])(
    'loads only the still-open overview task once when its device becomes ready (%s)',
    async scenario => {
      const cloud = ['discovery', 'all', 'offline', 'other-device'].includes(scenario)
      const deviceId = cloud ? socketDevice.device_id : 'app-record-11'
      const { item, work, project } = overviewProject(deviceId)
      if (scenario === 'offline' || scenario === 'other-device')
        mocks.devices.mockResolvedValue({
          items: [
            computer,
            { ...socketDevice, status: scenario === 'offline' ? 'offline' : 'online' },
          ],
        })
      await mount()
      if (scenario === 'all') await act(() => state.selectAllDevices())
      mocks.listWork.mockClear().mockResolvedValue(work)
      if (!cloud || scenario === 'other-device') await setCloudConnected(false)
      await act(() => state.openConversation(item))
      expect(state.currentAddress).toEqual(item.address)
      expect(mocks.listWork).not.toHaveBeenCalled()
      if (scenario === 'left') await act(() => state.startNewConversation())
      if (cloud && scenario !== 'other-device') {
        mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
        await act(async () => {
          await state.refreshDevices()
        })
      } else await setCloudConnected(true)
      const reads = scenario === 'left' ? [] : [deviceId]
      for (let cycle = 0; cycle <= 2; cycle++) {
        if (cycle) {
          await setCloudConnected(false)
          await setCloudConnected(true)
        }
        expect(mocks.listWork.mock.calls.map(([id]) => id)).toEqual(reads)
        expect(state.selectedProject).toEqual(scenario === 'left' ? null : project)
      }
    }
  )

  it('uses the initial device read for an overview opened before discovery finishes', async () => {
    const discovery = deferred<{ items: DeviceInfo[] }>()
    mocks.devices.mockReturnValueOnce(discovery.promise)
    const { item, work, project } = overviewProject('app-record-11')
    await act(async () => {
      renderer = create(<Harness />)
    })
    mocks.listWork.mockResolvedValue(work)
    await act(() => state.openConversation(item))
    expect(mocks.listWork).not.toHaveBeenCalled()
    await act(async () => discovery.resolve({ items: [computer] }))
    expect(state.selectedProject).toEqual(project)
    expect(mocks.listWork).toHaveBeenCalledOnce()
  })

  it('accepts a manual refresh after an overview read failed with cached roots', async () => {
    const before = overviewProject('app-record-11')
    const next = overviewProject('app-record-11', 'source', '/updated')
    mocks.listWork.mockResolvedValue(before.work)
    await mount()
    mocks.listWork.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(next.work)
    await act(() => state.openConversation(next.item))
    expect(state.selectedProject).toBeNull()
    await act(() => state.refresh())
    expect(state.selectedProject).toEqual(next.project)
  })

  it.each(['rejected', 'missing the task'])(
    'recovers the overview workspace on reopen when the first read is %s',
    async result => {
      const deviceId = socketDevice.device_id
      const { item, work, project, workspace } = overviewProject(deviceId)
      mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
      await mount()
      const pending = deferred<RuntimeWorkListResponse>()
      mocks.listWork.mockClear().mockReturnValueOnce(pending.promise).mockResolvedValue(work)
      await act(() => state.openConversation(item))
      expect(mocks.listWork).toHaveBeenCalledTimes(1)
      await act(async () => {
        if (result === 'rejected') pending.reject(new Error('Device unavailable'))
        else pending.resolve(emptyWork)
      })
      expect(state.failures.map(failure => failure.id)).toEqual(
        result === 'rejected' ? [`work:${deviceId}`] : []
      )
      expect(state.selectedProject).toBeNull()
      expect(mocks.listWork).toHaveBeenCalledTimes(1)

      await setCloudConnected(false)
      await setCloudConnected(true)
      expect(mocks.listWork).toHaveBeenCalledTimes(1)
      await act(() => state.openConversation(item))
      expect(mocks.listWork.mock.calls.map(([id]) => id)).toEqual([deviceId, deviceId])
      expect(state.selectedProject).toEqual(project)
      expect(state.selectedWorkspace).toEqual(workspace)
      expect(state.failures).toEqual([])
      await act(() => state.openConversation(item))
      expect(mocks.listWork).toHaveBeenCalledTimes(2)
    }
  )

  it('does not infer worktree mode from a saved branch when working in the current workspace', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.startNewConversation(state.work.chats[0]))
    await act(async () => {
      expect(
        await state.send('Use the current workspace', {
          executionMode: 'current_workspace',
          worktreeBranch: 'stale',
        })
      ).toBe(true)
    })
    expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('execution')
  })

  it('creates the worktree on the selected remote workspace owner', async () => {
    const owner: DeviceInfo = {
      ...computer,
      id: 12,
      device_id: 'storage',
      device_type: 'remote',
      execution_target_id: null,
    }
    mocks.devices.mockResolvedValue({ items: [computer, owner] })
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() =>
      state.startNewConversation({
        ...state.work.chats[0]!,
        workspaceSource: 'remote',
        remoteHostId: 'storage',
      })
    )
    expect(state.selectedDeviceId).toBe('storage')
    await act(async () => {
      expect(await state.send('Isolate on owner', { executionMode: 'git_worktree' })).toBe(true)
    })
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: 'storage',
        workspacePath: '/work',
        execution: { workspace: { source: 'git_worktree' } },
      })
    )
  })

  it('starts model loading before the device request finishes', async () => {
    const devices = deferred<{ items: DeviceInfo[] }>()
    mocks.devices.mockReturnValue(devices.promise)
    await act(() => {
      renderer = create(<Harness />)
    })
    expect(mocks.models).toHaveBeenCalledOnce()
    expect(state.selectedModel?.name).toBe('public-model')
    expect(mocks.listWork).not.toHaveBeenCalled()
    await act(async () => {
      devices.resolve({ items: [computer] })
    })
    expect(mocks.devices).toHaveBeenCalledOnce()
    expect(mocks.listWork).toHaveBeenCalledOnce()
  })

  it.each(['new', 'existing'] as const)(
    'routes the selected computer model and reasoning through the existing %s contract',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.nativeModels.mockResolvedValue({
        models: [
          {
            runtime: 'codex',
            provider: 'openai',
            model_id: 'gpt-6.1-sol',
            local_model_id: 'gpt-6.1-sol',
            label: 'GPT-6.1 Sol',
            account_label: 'ChatGPT',
            is_default: true,
            default_reasoning_effort: 'low',
            supported_reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
          },
        ],
      })
      await mount('gpt-6.1-sol')
      if (kind === 'existing') await act(() => state.openConversation(state.conversations[0]!))
      await act(() => state.loadModels())
      expect(mocks.nativeModels).toHaveBeenCalledExactlyOnceWith(11, 'app-record-11')
      await act(() => state.selectModel(state.models[0], { reasoning: 'ultra' }))
      await act(async () => {
        expect(await state.send('本机模型验证')).toBe(true)
      })
      const identity = {
        runnerModelProvider: 'openai',
        codexProviderId: 'openai',
        reasoning: 'ultra',
        permissionMode: 'full-access',
      }
      if (kind === 'new') {
        expect(mocks.create).toHaveBeenCalledWith(
          expect.objectContaining({
            deviceId: 'app-record-11',
            modelId: 'gpt-6.1-sol',
            modelType: 'runtime',
            modelOptions: expect.objectContaining(identity),
          })
        )
      } else {
        expect(mocks.sendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ deviceId: 'app-record-11', taskId: 'task' }),
          '本机模型验证',
          'user-message-id',
          expect.objectContaining({
            modelName: 'gpt-6.1-sol',
            modelType: 'runtime',
            options: expect.objectContaining(identity),
          }),
          {}
        )
      }
    }
  )

  it('restores full cached identities before refresh, including hidden installations', async () => {
    const optedOut: DeviceInfo = {
      ...computer,
      id: 12,
      device_id: 'second-computer',
      execution_target_id: 'app-record-12',
      socket_device_id: 'hidden-socket',
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: false },
      },
    }
    mocks.cachedDevices = [{ ...computer, socket_device_id: 'cached-socket' }, optedOut]
    const pending = deferred<{ items: DeviceInfo[] }>()
    mocks.devices.mockReturnValue(pending.promise)
    await act(async () => {
      renderer = create(<Harness />)
    })
    const inventory = mocks.streamInventory.mock.calls[0]![0] as () => DeviceInfo[]
    expect(createWorkbenchDeviceResolver(inventory()).resolve('cached-socket')?.id).toBe(11)
    expect(createWorkbenchDeviceResolver(inventory()).resolve('hidden-socket')?.id).toBe(12)
    expect(state.devices.map(device => device.id)).toEqual([11])
    const refreshed = [{ ...computer, socket_device_id: 'fresh-socket' }, optedOut]
    await act(async () => {
      pending.resolve({ items: refreshed })
    })
    expect(createWorkbenchDeviceResolver(inventory()).resolve('fresh-socket')?.id).toBe(11)
    expect(mocks.writeCache.mock.calls.at(-1)![0].devices).toEqual(refreshed)
    expect(state.devices.map(device => device.id)).toEqual([11])
  })

  it('keeps transports and loaded state when config objects or access tokens change', async () => {
    await mount()
    const conversations = state.conversations
    await act(() => renderer.update(<Harness session={{ ...config }} />))
    await act(() => renderer.update(<Harness session={{ ...config, accessToken: 'renewed' }} />))
    expect(mocks.streamCreated).toHaveBeenCalledOnce()
    expect(mocks.devices).toHaveBeenCalledOnce()
    expect(mocks.models).toHaveBeenCalledOnce()
    expect(mocks.listWork).toHaveBeenCalledOnce()
    expect(mocks.updateAccessToken).toHaveBeenLastCalledWith('renewed')
    expect(state.conversations).toBe(conversations)
  })

  it('does not wait for cache writes before loading a device task list', async () => {
    const write = deferred<void>()
    mocks.writeCache.mockReturnValue(write.promise)
    await act(() => {
      renderer = create(<Harness />)
    })
    expect(mocks.listWork).toHaveBeenCalledOnce()
    expect(state.loading).toBe(false)
    await act(() => write.resolve())
  })

  it('keeps failures quiet and retries each source independently after token renewal', async () => {
    mocks.devices.mockRejectedValueOnce(new Error('Expired token'))
    mocks.models.mockRejectedValueOnce(new Error('Expired token'))
    await act(() => {
      renderer = create(<Harness />)
    })
    expect(state.error).toBeNull()
    expect(state.connectionError).toBe('Expired token')
    await act(() => renderer.update(<Harness session={{ ...config, accessToken: 'fresh' }} />))
    expect(mocks.devices).toHaveBeenCalledOnce()
    expect(mocks.models).toHaveBeenCalledOnce()
    await act(() => state.refresh())
    expect(mocks.devices).toHaveBeenCalledOnce()
    expect(mocks.models).toHaveBeenCalledOnce()
    expect(mocks.listWork).not.toHaveBeenCalled()
    await act(() => state.retryFailure(state.failures.find(item => item.id === 'cloud-devices')!))
    expect(state.selectedDeviceId).toBe('app-record-11')
    expect(mocks.models).toHaveBeenCalledOnce()
    expect(mocks.listWork).not.toHaveBeenCalled()
    await act(() => state.retryFailure(state.failures.find(item => item.id === 'cloud-models')!))
    expect(state.selectedModel?.name).toBe('public-model')
    expect(state.connectionError).toBeNull()
    await act(() => state.refresh())
    expect(mocks.listWork).toHaveBeenCalledOnce()
    expect(mocks.conversationSubscribe).not.toHaveBeenCalled()
    expect(mocks.reconnectCloud).not.toHaveBeenCalled()
    expect(mocks.devices).toHaveBeenCalledTimes(2)
    expect(mocks.streamCreated).toHaveBeenCalledOnce()
  })

  it('recovers a silently completed turn without navigation and cancels checks on departure', async () => {
    vi.useFakeTimers()
    try {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.transcript.mockResolvedValue({ taskId: 'task', running: true, messages: [] })
      mocks.collaborationTask.mockResolvedValue({ taskId: 'task', running: false })
      await mount()
      const item = state.conversations[0]!
      await act(() => state.openConversation(item))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000)
      })
      expect(state.running).toBe(false)
      expect(state.conversations[0]?.running).toBe(false)
      await act(() => state.startNewConversation())
      await act(() => state.openConversation(item))
      expect(state.running).toBe(true)
      await act(() => state.startNewConversation())
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180000)
      })
      expect(mocks.collaborationTask).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('checks only silent foreground turns and stops after an idle read despite stale history', async () => {
    vi.useFakeTimers()
    try {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.transcript.mockResolvedValue({ taskId: 'task', running: true, messages: [] })
      await mount()
      await act(() => state.openConversation(state.conversations[0]!))
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms)
        })
      await advance(25000)
      await act(() =>
        mocks.conversationSubscribe.mock.lastCall![1]({ name: 'response.in_progress', payload: {} })
      )
      await advance(29000)
      expect(mocks.collaborationTask).not.toHaveBeenCalled()
      mocks.collaborationTask.mockResolvedValue({ taskId: 'task', running: true })
      await advance(1000)
      await advance(59000)
      expect(mocks.collaborationTask).toHaveBeenCalledTimes(1)
      await act(() => {
        for (const listener of mocks.appListeners) listener('background')
      })
      await advance(180000)
      expect(mocks.collaborationTask).toHaveBeenCalledTimes(1)
      mocks.collaborationTask.mockResolvedValue({ taskId: 'task', running: false })
      await act(async () => {
        for (const listener of mocks.appListeners) listener('active')
      })
      expect(state.running).toBe(false)
      await advance(180000)
      expect(mocks.collaborationTask).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('coalesces work changes during a running snapshot into one trailing read', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    mocks.transcript.mockResolvedValue({ taskId: 'task', running: true, messages: [] })
    await mount()
    const item = state.conversations[0]!
    await act(() => state.openConversation(item))
    const status = deferred<{ taskId: string; running: boolean }>()
    mocks.collaborationTask
      .mockReturnValueOnce(status.promise)
      .mockResolvedValue({ taskId: 'task', running: false })
    const [event] = mocks.lifecycleSubscribe.mock.lastCall!
    await act(async () => {
      for (let i = 0; i < 5; i++) event(item.address, { name: 'runtime.work.changed', payload: {} })
      status.resolve({ taskId: 'task', running: true })
    })
    expect(mocks.collaborationTask).toHaveBeenCalledTimes(2)
    expect(state.running).toBe(false)
  })

  it.each([false, true])(
    'retains completion during a trailing read (overlapping list=%s)',
    async overlapping => {
      const work = workFor('app-record-11')
      if (overlapping) work.chats[0]!.tasks[0]!.running = true
      mocks.listWork.mockResolvedValue(work)
      await mount()
      const item = state.conversations[0]!
      const pending = deferred<RuntimeWorkListResponse>()
      let refresh: Promise<unknown> | undefined
      if (overlapping) {
        mocks.listWork.mockReturnValueOnce(pending.promise)
        await act(async () => {
          refresh = state.refreshWork(item.address.deviceId)
        })
      }
      const next = deferred<{ taskId: string; running: boolean }>()
      mocks.collaborationTask
        .mockResolvedValueOnce({ taskId: 'task', running: true })
        .mockReturnValueOnce(next.promise)
        .mockResolvedValue({ taskId: 'task', running: false })
      const [event] = mocks.lifecycleSubscribe.mock.lastCall!
      vi.useFakeTimers()
      try {
        const notify = () => event(item.address, { name: 'runtime.work.changed', payload: {} })
        await act(async () => {
          notify()
          notify()
        })
        expect(mocks.collaborationTask).toHaveBeenCalledTimes(2)
        await act(async () => {
          notify()
          next.resolve({ taskId: 'task', running: true })
        })
        expect(mocks.collaborationTask).toHaveBeenCalledTimes(2)
        if (overlapping)
          await act(async () => {
            pending.resolve({ ...work })
            await refresh
          })
        await act(async () => {
          await vi.advanceTimersByTimeAsync(1000)
        })
        expect(mocks.collaborationTask).toHaveBeenCalledTimes(3)
        expect(state.conversations[0]?.running).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('coalesces recovery reads and ignores a completion snapshot overtaken by a new turn', async () => {
    const work = workFor('app-record-11')
    work.chats[0]!.tasks[0]!.running = true
    mocks.listWork.mockResolvedValue(work)
    await mount()
    const { address } = state.conversations[0]!
    const status = deferred<{ taskId: string; running: boolean }>()
    mocks.collaborationTask.mockReturnValueOnce(status.promise)
    const [event, reconnect] = mocks.lifecycleSubscribe.mock.lastCall!
    await act(async () => {
      reconnect(false)
      event(address, { name: 'runtime.work.changed', payload: {} })
      event(address, { name: 'response.created', payload: { ...address, subtaskId: 'new' } })
      status.resolve({ taskId: address.taskId, running: false })
    })
    expect(mocks.collaborationTask).toHaveBeenCalledTimes(1)
    expect(state.conversations[0]?.running).toBe(true)
  })

  it('recovers a missed completion on foreground without opening history or refreshing lists', async () => {
    const work = workFor('app-record-11')
    work.chats[0]!.tasks[0]!.running = true
    mocks.listWork.mockResolvedValue(work)
    await mount()
    expect(state.conversations[0]?.running).toBe(true)
    const before = mocks.listWork.mock.calls.length
    mocks.collaborationTask.mockResolvedValue({ taskId: 'task', running: false })
    await act(async () => {
      for (const listener of mocks.appListeners) {
        listener('background')
        listener('active')
      }
    })
    expect(state.conversations[0]?.running).toBe(false)
    expect(mocks.listWork).toHaveBeenCalledTimes(before)
    expect(mocks.transcript).not.toHaveBeenCalled()
  })

  it('does not reload list snapshots for foreground transitions, realtime events or reconnects', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const before = mocks.listWork.mock.calls.length
    const conversations = state.conversations
    const [event, reconnect] = mocks.lifecycleSubscribe.mock.lastCall!
    await act(() => {
      for (const name of [
        'response.created',
        'response.output_text.delta',
        'runtime.task.title.updated',
        'response.completed',
      ])
        event({ deviceId: 'app-record-11', taskId: 'new-task' }, { name, payload: {} })
      reconnect()
      for (const listener of mocks.appListeners) {
        listener('background')
        listener('active')
      }
    })
    expect(mocks.listWork).toHaveBeenCalledTimes(before)
    expect(state.conversations.map(item => item.title)).toEqual(
      conversations.map(item => item.title)
    )
    await act(() => state.refresh())
    expect(mocks.listWork).toHaveBeenCalledTimes(before + 1)
  })

  it('retains the list and connection badge during a pending manual retry, then clears on recovery', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    mocks.listWork.mockRejectedValueOnce(new Error('Peer unavailable'))
    await act(() => state.refresh())
    expect(state.error).toBeNull()
    expect(state.connectionError).toBe('Peer unavailable')
    const snapshot = state.work
    const pending = deferred<RuntimeWorkListResponse>()
    mocks.listWork.mockReturnValueOnce(pending.promise)
    let retry!: Promise<void>
    await act(() => {
      retry = state.refresh()
    })
    expect(state.refreshing).toBe(true)
    expect(state.work).toBe(snapshot)
    expect(state.connectionError).toBe('Peer unavailable')
    const before = mocks.devices.mock.calls.length
    await act(() => state.refresh())
    expect(mocks.devices).toHaveBeenCalledTimes(before)
    await act(async () => {
      pending.resolve(workFor('app-record-11'))
      await retry
    })
    expect(state.connectionError).toBeNull()
    expect(state.refreshing).toBe(false)
  })

  it.each([true, false])(
    'keeps the latest task status across idle list and history (status first=%s)',
    async statusFirst => {
      const work = workFor('app-record-11')
      work.chats[0]!.tasks[0]!.running = true
      mocks.listWork.mockResolvedValue(work)
      await mount()
      const item = state.conversations[0]!
      const transcript = deferred<{ taskId: string; running: boolean; messages: [] }>()
      const pending = deferred<RuntimeWorkListResponse>()
      mocks.transcript.mockReturnValueOnce(transcript.promise)
      mocks.listWork.mockReturnValueOnce(pending.promise)
      const status = deferred<{ taskId: string; running: boolean }>()
      mocks.collaborationTask.mockReturnValueOnce(status.promise)
      let open!: Promise<void>
      let refresh!: Promise<unknown>
      await act(() => {
        open = state.openConversation(item)
      })
      await act(() => {
        refresh = state.refreshWork(item.address.deviceId)
      })
      await act(async () => {
        mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
          name: 'runtime.work.changed',
          payload: {},
        })
      })
      const confirm = () => act(async () => status.resolve({ taskId: 'task', running: true }))
      if (statusFirst) await confirm()
      const idle = workFor(item.address.deviceId)
      idle.chats[0]!.tasks[0]!.running = false
      await act(async () => {
        pending.resolve(idle)
        await refresh
      })
      if (statusFirst) expect(state.running).toBe(true)
      await act(async () => {
        transcript.resolve({ taskId: 'task', running: false, messages: [] })
        await open
      })
      if (!statusFirst) await confirm()
      expect(state.running).toBe(true)
    }
  )

  it.each([true, false])(
    'keeps a newer list running=%s when earlier history delivers messages late',
    async running => {
      const initial = workFor('app-record-11')
      initial.chats[0]!.tasks[0]!.running = !running
      mocks.listWork.mockResolvedValue(initial)
      await mount()
      const item = state.conversations[0]!
      const messages = [{ id: 'reply', role: 'assistant', content: 'History' }]
      const page = { taskId: item.address.taskId, running: !running, messages }
      const history = deferred<typeof page>()
      mocks.transcript.mockReturnValueOnce(history.promise)
      let open!: Promise<void>
      await act(() => {
        open = state.openConversation(item)
      })
      expect(mocks.transcript).toHaveBeenCalledOnce()
      const next = workFor(item.address.deviceId)
      next.chats[0]!.tasks[0]!.running = running
      mocks.listWork.mockResolvedValueOnce(next)
      await act(async () => {
        await state.refreshWork(item.address.deviceId)
      })
      expect(state.running).toBe(running)
      await act(async () => {
        history.resolve(page)
        await open
      })
      expect(state.messages.map(message => message.content)).toEqual(['History'])
      expect(state.running).toBe(running)
      expect(state.conversations[0]?.running).toBe(running)
    }
  )

  it.each([true, false])(
    'reconciles history before a newer background list even if returning fails (running=%s)',
    async running => {
      mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
      mocks.listWork.mockImplementation(async (id: string) => workFor(id))
      await mount()
      const item = state.conversations[0]!
      const { deviceId, taskId } = item.address
      const history = deferred<{ taskId: string; running: boolean; messages: [] }>()
      mocks.transcript.mockReturnValueOnce(history.promise)
      let open!: Promise<void>
      await act(() => {
        open = state.openConversation(item)
      })
      const pending = deferred<RuntimeWorkListResponse>()
      mocks.listWork.mockReturnValueOnce(pending.promise)
      let refresh!: Promise<unknown>
      await act(() => {
        refresh = state.refreshWork(deviceId)
      })
      await act(() => state.selectDevice(socketDevice.device_id))
      await act(async () => {
        history.resolve({ taskId, running: !running, messages: [] })
        await open
      })
      expect(state.running).toBe(!running)
      const sidebar = state.taskRunningByKey
      const next = workFor(deviceId)
      next.chats[0]!.tasks[0]!.running = running
      await act(async () => {
        pending.resolve(adaptRuntimeWorkListResponse(next, deviceId))
        await refresh
      })
      expect(state.taskRunningByKey).toBe(sidebar)
      expect(state.running).toBe(running)
      mocks.listWork.mockRejectedValue(new Error('unavailable'))
      await act(() => state.selectDevice(deviceId))
      expect(state.failures.map(failure => failure.id)).toContain('work:' + deviceId)
      expect(state.conversations[0]?.running).toBe(running)
      expect(state.running).toBe(running)
    }
  )

  it.each(['open', 'started', 'closed', 'all'])(
    'keeps a background list across device switches (%s)',
    async scenario => {
      mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
      mocks.listWork.mockImplementation(async (id: string) => workFor(id))
      await mount()
      const item = state.conversations[0]!
      if (scenario !== 'open') {
        await act(() =>
          mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
            name: 'response.created',
            payload: { ...item.address, subtaskId: 'current-turn' },
          })
        )
      }
      const history = deferred<{ taskId: string; running: boolean; messages: [] }>()
      mocks.transcript.mockReturnValueOnce(history.promise)
      let open!: Promise<void>
      await act(() => {
        open = state.openConversation(item)
      })
      const pending = deferred<RuntimeWorkListResponse>()
      mocks.listWork.mockReturnValueOnce(pending.promise)
      let refresh!: Promise<unknown>
      await act(() => {
        refresh = state.refreshWork(item.address.deviceId)
      })
      await act(() => state.selectDevice(socketDevice.device_id))
      const closed = scenario === 'closed' || scenario === 'all'
      if (closed) await act(() => state.startNewConversation())
      const next = workFor(item.address.deviceId)
      next.chats[0]!.tasks[0]!.running = true
      await act(async () => {
        pending.resolve(adaptRuntimeWorkListResponse(next, item.address.deviceId))
        await refresh
      })
      if (scenario === 'started') {
        mocks.listWork.mockRejectedValue(new Error('unavailable'))
        await act(() => state.selectDevice(item.address.deviceId))
        await act(() =>
          mocks.lifecycleSubscribe.mock.lastCall![0](
            { ...item.address, taskId: 'other' },
            {
              name: 'response.completed',
              payload: { taskId: 'other', modelSelection: { modelName: 'other-model' } },
            }
          )
        )
      } else expect(state.selectedDeviceId).toBe(socketDevice.device_id)
      await act(async () => {
        history.resolve({ taskId: item.address.taskId, running: false, messages: [] })
        await open
      })
      if (closed) {
        await act(() =>
          mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
            name: 'response.completed',
            payload: { ...item.address, subtaskId: 'previous-turn' },
          })
        )
      } else {
        expect(state.currentAddress?.deviceId).toBe(item.address.deviceId)
        expect(state.running).toBe(true)
      }
      mocks.listWork.mockRejectedValue(new Error('unavailable'))
      if (scenario === 'all') await act(() => state.selectAllDevices())
      else await act(() => state.selectDevice(item.address.deviceId))
      const row = state.conversations.find(row => row.address.deviceId === item.address.deviceId)
      expect(row?.running).toBe(true)
    }
  )

  it.each([true, false])(
    'rejects an idle query superseded by a background list (refresh=%s)',
    async refresh => {
      mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
      const { actions, address } = await openRunning()
      await actions.submit('queue', 'next', [])
      const query = deferred<{ taskId: string; running: boolean }>()
      mocks.collaborationTask.mockReturnValueOnce(query.promise)
      await act(async () => {
        mocks.lifecycleSubscribe.mock.lastCall![0](address, {
          name: 'runtime.work.changed',
          payload: {},
        })
      })
      expect(mocks.collaborationTask).toHaveBeenCalledOnce()
      mocks.listWork.mockImplementation(async (id: string) => workFor(id))
      await act(() => state.selectDevice(socketDevice.device_id))
      const next = workFor(address.deviceId)
      next.chats[0]!.tasks[0]!.running = true
      mocks.listWork.mockResolvedValueOnce(adaptRuntimeWorkListResponse(next, address.deviceId))
      await act(async () => {
        await state.refreshWork(address.deviceId)
        query.resolve({ taskId: address.taskId, running: false })
      })
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(state.running).toBe(true)
      if (refresh)
        mocks.listWork.mockResolvedValueOnce(adaptRuntimeWorkListResponse(next, address.deviceId))
      else mocks.listWork.mockRejectedValue(new Error('unavailable'))
      await act(() => state.selectDevice(address.deviceId))
      await act(() =>
        mocks.lifecycleSubscribe.mock.lastCall![0](address, {
          name: 'runtime.task.updated',
          payload: { modelSelection: { modelName: 'another-model' } },
        })
      )
      await act(() => state.selectDevice(socketDevice.device_id))
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(state.running).toBe(true)
      const current = state.currentAddress!
      expect(runtimeTaskKey(current)).toBe(runtimeTaskKey(address))
      await act(async () => {
        expect(await state.stop()).toBe(true)
      })
      expect(mocks.cancelTask).toHaveBeenCalledWith(current)
    }
  )

  it.each(['cached', 'live'])(
    'can stop consecutive %s replies when a hidden list confirms cancellation before history',
    async source => {
      const id = computer.execution_target_id!
      const work = workFor(id)
      work.chats[0]!.tasks[0]!.running = true
      mocks.cachedDevices = [computer, socketDevice]
      mocks.devices.mockResolvedValue({ items: mocks.cachedDevices })
      if (source === 'cached') {
        mocks.cachedWork = { [id]: work }
        mocks.listWork.mockRejectedValue(new Error('unavailable'))
      } else {
        mocks.listWork.mockImplementation(async (device: string) =>
          adaptRuntimeWorkListResponse(device === id ? work : emptyWork, device)
        )
      }
      const history = deferred<{ taskId: string; running: boolean; messages: [] }>()
      mocks.transcript.mockReturnValue(history.promise)
      await mount()
      const item = state.conversations[0]!
      await act(() => {
        void state.openConversation(item)
      })
      expect(state.running).toBe(true)
      for (const device of [socketDevice.device_id, id, socketDevice.device_id]) {
        await act(() => state.selectDevice(device))
        expect(state.running).toBe(true)
      }
      const idle = workFor(id)
      idle.chats[0]!.tasks[0]!.running = false
      idle.chats[0]!.tasks[0]!.status = 'cancelled'
      const stopped = vi.fn()
      const unsubscribe = state.pendingSignals.subscribeHiddenStop(stopped)
      for (const turn of [1, 2]) {
        if (turn === 2)
          await act(() =>
            mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
              name: 'response.created',
              payload: { ...item.address, subtaskId: 'next' },
            })
          )
        expect(state.running).toBe(true)
        const sidebar = state.taskRunningByKey
        mocks.listWork.mockResolvedValueOnce(adaptRuntimeWorkListResponse(idle, id))
        await act(async () => {
          expect(await state.stop()).toBe(true)
        })
        expect(state.taskRunningByKey).toBe(sidebar)
        if (turn === 1)
          await act(async () => {
            history.resolve({ taskId: item.address.taskId, running: true, messages: [] })
          })
        expect(state.running).toBe(false)
        expect(state.stopping).toBe(false)
        expect(await state.stop()).toBe(false)
        expect(mocks.cancelTask).toHaveBeenCalledTimes(turn)
        expect(stopped).toHaveBeenCalledTimes(turn)
        await act(async () => {
          await state.refreshDevices()
        })
        expect(state.taskRunningByKey.get(runtimeTaskKey(item.address))).not.toBe(true)
        const settled = state.taskRunningByKey
        await act(async () => {
          await state.refreshDevices()
        })
        expect(state.taskRunningByKey).toBe(settled)
      }
      expect(stopped).toHaveBeenCalledWith(item.address, 'cancelled')
      unsubscribe()
    }
  )

  it('can stop the same remote task again after changing accounts before confirmation', async () => {
    const work = workFor('app-record-11')
    work.chats[0]!.tasks[0]!.running = true
    await openRunning(work)
    for (const account of [8, 7, 8]) {
      await act(async () => {
        expect(await state.stop()).toBe(true)
      })
      expect(state.stopping).toBe(true)
      expect(await state.stop()).toBe(false)
      await act(() => renderer.update(<Harness userId={account} />))
      await act(() => state.openConversation(state.conversations[0]!))
      expect(state.running).toBe(true)
      expect(state.stopping).toBe(false)
    }
    expect(mocks.cancelTask).toHaveBeenCalledTimes(3)
  })

  it.each(['listed', 'settled', 'started', 'unlisted'])(
    'isolates %s goals across backend accounts',
    async source => {
      let running = true
      let empty = false
      mocks.listWork.mockImplementation(
        async (id: string, name: string, onListed?: (id: string) => void) => {
          if (empty) return adaptRuntimeWorkListResponse(emptyWork, id, name, onListed)
          const work = workFor(id)
          Object.assign(work.chats[0]!.tasks[0]!, { running, goalStatus: 'active' })
          return adaptRuntimeWorkListResponse(work, id, name, onListed)
        }
      )
      await mount()
      const { address } = state.conversations[0]!
      const emit = (name: string) =>
        mocks.lifecycleSubscribe.mock.lastCall![0](address, {
          name,
          payload: { ...address, subtaskId: 'shared', data: {} },
        })
      for (const userId of [8, 7]) {
        await act(() => {
          if (source === 'started' || source === 'unlisted') emit('response.created')
          emit('runtime.goal.cleared')
        })
        if (source === 'settled') {
          running = false
          await act(async () => {
            await state.refreshWork(address.deviceId)
          })
          running = true
        }
        empty = source === 'unlisted'
        const previous = state.taskRunningByKey
        await act(() => renderer.update(<Harness userId={userId} />))
        if (empty) {
          expect(state.pendingSignals.isRunning(address)).toBe(false)
          expect(state.taskRunningByKey.has(runtimeTaskKey(address))).toBe(false)
          expect([...previous]).toEqual([[runtimeTaskKey(address), true]])
          expect([...state.taskRunningByKey.keys()]).toEqual([])
        }
        const results: unknown[] = []
        const stop = state.pendingSignals.subscribe((_target, event, _id, reminder) => {
          if (event === 'terminal') results.push(reminder)
        })
        await act(() => emit('response.completed'))
        stop()
        if (empty) expect(results).toEqual([undefined])
        else expect(results).toMatchObject([{ kind: 'completed', deferred: { goal: true } }])
        empty = false
        await act(async () => {
          await state.refreshWork(address.deviceId)
        })
      }
    }
  )

  it.each(['event', 'snapshot'])(
    'ignores prior %s completions between queued messages after a hidden idle list',
    async source => {
      mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
      const { actions, address } = await openRunning()
      const emit = (name: string, subtaskId: string) =>
        mocks.lifecycleSubscribe.mock.lastCall![0](address, {
          name,
          payload: { ...address, subtaskId },
        })
      if (source === 'event') await act(() => emit('response.created', 'original'))
      mocks.randomUUID.mockReturnValueOnce('first').mockReturnValueOnce('second')
      await actions.submit('queue', 'One', [])
      await actions.submit('queue', 'Two', [])
      mocks.listWork.mockImplementation(async (id: string) => workFor(id))
      await act(() => state.selectDevice(socketDevice.device_id))
      const idle = workFor(address.deviceId)
      idle.chats[0]!.tasks[0]!.running = false
      if (source === 'snapshot')
        idle.chats[0]!.tasks[0]!.executionState = {
          revision: '2',
          phase: 'idle',
          turnId: null,
          latestTurnId: 'original',
          outcome: 'succeeded',
        }
      mocks.listWork.mockImplementationOnce(
        async (id: string, name: string, onListed?: (id: string) => void) =>
          adaptRuntimeWorkListResponse(idle, id, name, onListed)
      )
      await act(async () => {
        await state.refreshWork(address.deviceId)
      })
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
      await act(() => emit('response.completed', 'original'))
      expect(mocks.sendMessage).toHaveBeenCalledOnce()
      expect(actions.queue!.getSnapshot()).toMatchObject([{ content: 'Two' }])
      await state.followUp!.submit('queue', 'Three', [])
      await act(() => emit('response.created', 'first-turn'))
      await act(() => emit('response.completed', 'first-turn'))
      expect(mocks.sendMessage.mock.calls.map(call => call[1])).toEqual(['One', 'Two'])
      await act(() => emit('response.completed', 'original'))
      expect(mocks.sendMessage).toHaveBeenCalledTimes(2)
      await act(() => emit('response.created', 'second-turn'))
      await act(() => emit('response.completed', 'second-turn'))
      expect(mocks.sendMessage.mock.calls.map(call => call[1])).toEqual(['One', 'Two', 'Three'])
    }
  )

  it('delivers the queued message once when a hidden idle list precedes completion', async () => {
    mocks.devices.mockResolvedValue({ items: [computer, socketDevice] })
    const { actions, address, complete } = await openRunning()
    await actions.submit('queue', 'next', [])
    mocks.listWork.mockImplementation(async (id: string) => workFor(id))
    await act(() => state.selectDevice(socketDevice.device_id))
    await act(() => state.startNewConversation())
    const idle = workFor(address.deviceId)
    idle.chats[0]!.tasks[0]!.running = false
    mocks.listWork.mockImplementationOnce(
      async (id: string, name: string, onListed?: (id: string) => void) =>
        adaptRuntimeWorkListResponse(idle, id, name, onListed)
    )
    await act(async () => {
      await state.refreshWork(address.deviceId)
    })
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    await act(async () => complete())
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(actions.queue!.getSnapshot()).toEqual([])
  })

  it('shares one causal observation when reads overlap a newer running event', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    const transcript = deferred<{ taskId: string; running: boolean; messages: [] }>()
    mocks.transcript.mockReturnValue(transcript.promise)
    await act(() => {
      renderer = create(<Harness />)
    })
    let first!: Promise<void>
    let second!: Promise<void>
    const item = state.conversations[0]!
    await act(() => {
      first = state.openConversation(item)
    })
    expect(state.conversationLoading).toBe(true)
    expect(state.loading).toBe(false)
    await act(() =>
      mocks.lifecycleSubscribe.mock.calls[0]![0](item.address, {
        name: 'runtime.task.started',
        payload: {},
      })
    )
    expect(state.running).toBe(true)
    await act(() => {
      second = state.openConversation(item)
    })
    expect(mocks.transcript).toHaveBeenCalledOnce()
    await act(async () => {
      transcript.resolve({ taskId: 'task', running: false, messages: [] })
      await Promise.all([first, second])
    })
    expect(state.running).toBe(true)
  })

  it('does not preflight an existing conversation or a locally shared computer', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await act(() => {
      renderer = create(<Harness />)
    })
    await act(async () => {
      await state.openConversation(state.conversations[0]!)
    })
    expect(mocks.transcript).toHaveBeenCalledOnce()
    expect(mocks.preflight).not.toHaveBeenCalled()
    await act(() => state.startNewConversation(state.work.chats[0]))
    expect(mocks.preflight).not.toHaveBeenCalled()
  })

  it('cannot change a cached computer grant while the connection is unavailable', async () => {
    await mount()
    await act(() => state.selectPermissionMode('workspace-write', 'manual'))
    for (let cycle = 0; cycle < 2; cycle++) {
      await act(() => {
        mocks.cloudConnection = { connected: false, error: new Error('Socket unavailable') }
        mocks.cloudListeners.forEach(listener => listener())
      })
      expect(state.devices).toEqual([])
      await act(() => state.selectPermissionMode('full-access', 'automatic'))
      expect(state.permissionMode).toBe('read-only')
      await act(() => {
        mocks.cloudConnection = { connected: true, error: null }
        mocks.cloudListeners.forEach(listener => listener())
      })
      expect(state.permissionMode).toBe('workspace-write')
      expect(state.commandApproval).toBe('manual')
    }
  })

  it('shows an App conversation from history while its realtime connection is unavailable', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const messages = [
      { id: 'reply', role: 'assistant', content: 'Latest page', status: 'completed' },
    ]
    mocks.transcript.mockResolvedValue({ taskId: item.address.taskId, messages })
    await act(() => {
      mocks.cloudConnection = { connected: false, error: new Error('Socket unavailable') }
      mocks.cloudListeners.forEach(listener => listener())
    })
    mocks.subscribeReady.mockRejectedValueOnce(new Error('Realtime unavailable'))
    await act(() => state.openConversation(item))
    expect(mocks.subscribeReady).not.toHaveBeenCalled()
    expect(mocks.transcript).toHaveBeenCalledExactlyOnceWith(item.address)
    expect(state.historyLoaded).toBe(true)
    expect(state.messages.map(message => message.content)).toEqual(['Latest page'])
    expect(state.conversationLoading).toBe(false)
    expect(state.connectionError).toBe('Socket unavailable')
  })

  it.each(['older first', 'latest first', 'older failed'])(
    'keeps the reconnect running state when loading older messages (%s)',
    async order => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      const page = {
        taskId: item.address.taskId,
        running: true,
        beforeCursor: 'previous',
        messages: [{ id: 'latest', role: 'user', content: 'latest' }],
      }
      mocks.transcript.mockResolvedValueOnce(page)
      await act(() => state.openConversation(item))
      expect(state.running).toBe(true)

      const latest = deferred<typeof page>()
      const older = deferred<typeof page>()
      mocks.transcript.mockReturnValueOnce(latest.promise).mockReturnValueOnce(older.promise)
      await act(() => mocks.conversationSubscribe.mock.lastCall![2]())
      let loading!: Promise<void>
      await act(() => {
        loading = state.loadMoreMessagesBefore()
      })
      const finishLatest = () => act(async () => latest.resolve({ ...page, running: false }))
      if (order === 'latest first') await finishLatest()
      await act(async () => {
        if (order === 'older failed') older.reject(new Error('offline'))
        else
          older.resolve({
            ...page,
            beforeCursor: 'oldest',
            messages: [{ id: 'older', role: 'user', content: 'older' }],
          })
        await loading
      })
      if (order !== 'latest first') await finishLatest()

      expect(state.running).toBe(false)
      expect(state.conversations[0]!.running).toBe(false)
      expect(state.messages.map(row => row.content)).toEqual(
        order === 'older failed' ? ['latest'] : ['older', 'latest']
      )
      expect(state.connectionError).toBe(order === 'older failed' ? 'offline' : null)
    }
  )

  it('keeps manual refresh retryable until its idle conversation expires', async () => {
    const work = workFor('app-record-11')
    const tasks = work.chats[0]!.tasks
    tasks.push({ ...tasks[0]!, taskId: 'second', title: 'Second' })
    work.totalTasks = 2
    mocks.listWork.mockResolvedValue(work)
    mocks.transcript.mockImplementation(async address => ({
      taskId: address.taskId,
      running: false,
      messages: [{ id: 'saved', role: 'user', content: address.taskId }],
    }))
    await mount()
    const first = state.conversations.find(item => item.address.taskId === 'task')!
    const second = state.conversations.find(item => item.address.taskId === 'second')!
    const now = vi.spyOn(Date, 'now')
    try {
      for (const elapsed of [30_000, 301_000]) {
        await act(() => state.openConversation(first))
        mocks.transcript.mockRejectedValueOnce(new Error('manual offline'))
        await act(() => state.refreshConversation())
        expect(state.failures[0]?.error).toBe('manual offline')
        mocks.transcript.mockRejectedValueOnce(new Error('still offline'))
        await act(() => state.retryFailure(state.failures[0]!))
        expect(mocks.transcript).toHaveBeenLastCalledWith(first.address, { refresh: true })
        const failure = state.failures[0]!
        expect(failure.error).toBe('still offline')
        now.mockReturnValue(Date.now() + elapsed)
        await act(() => state.openConversation(second))
        const reads = mocks.transcript.mock.calls.length
        await act(() => state.retryFailure(failure))
        if (elapsed === 30_000) {
          expect(mocks.transcript).toHaveBeenCalledTimes(reads + 1)
          expect(mocks.transcript).toHaveBeenLastCalledWith(first.address, { refresh: true })
        } else expect(mocks.transcript).toHaveBeenCalledTimes(reads)
        expect(state.failures).toEqual([])
        expect(state.messages[0]?.content).toBe('second')
      }
    } finally {
      now.mockRestore()
    }
  })

  it.each(['idle', 'pending', 'replaced'])(
    'retires only the previous thread manual retry (%s)',
    async mode => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      const { taskId } = item.address
      mocks.transcript.mockResolvedValueOnce({ taskId, threadId: 'first', messages: [] })
      await act(() => state.openConversation(item))
      mocks.transcript.mockRejectedValueOnce(new Error('manual offline'))
      await act(() => state.refreshConversation())
      const failure = state.failures[0]!
      expect(failure.error).toBe('manual offline')
      const pending = mode === 'pending' ? deferred<never>() : undefined
      let retry: Promise<unknown> | undefined
      if (mode === 'replaced') {
        mocks.transcript.mockRejectedValueOnce(new Error('reconnect offline'))
        await act(() => mocks.conversationSubscribe.mock.lastCall![2]())
        expect(state.failures[0]?.error).toBe('reconnect offline')
      } else if (pending) {
        mocks.transcript.mockReturnValueOnce(pending.promise)
        await act(() => {
          retry = state.retryFailure(failure)
        })
      }
      const task = {
        taskId,
        threadId: 'second',
        runtimeHandle: { threadId: 'second', conversationSessions: [{ threadId: 'first' }] },
      }
      try {
        if (pending) expect(state.failures[0]?.retrying).toBe(true)
        await act(() => {
          mocks.conversationSubscribe.mock.lastCall![1]({
            name: 'response.created',
            payload: { taskId, subtaskId: 'next', data: { task } },
          })
        })
      } finally {
        if (pending) {
          await act(async () => {
            pending.reject(new Error('late failure'))
            await retry
          })
        }
      }
      const reads = mocks.transcript.mock.calls.length
      await act(() => state.retryFailure(failure))
      expect(mocks.transcript).toHaveBeenCalledTimes(reads)
      expect(state.failures.map(item => item.error)).toEqual(
        mode === 'replaced' ? ['reconnect offline'] : []
      )
    }
  )

  it.each(['complete', 'rotated'] as const)(
    'retires an older retry when the history is %s',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      const page = {
        taskId: item.address.taskId,
        threadId: 'a',
        beforeCursor: 'previous',
        messages: [{ id: 'current', role: 'user', content: 'current' }],
      }
      mocks.transcript.mockResolvedValueOnce(page)
      await act(() => state.openConversation(item))
      mocks.transcript.mockRejectedValueOnce(new Error('older offline'))
      await act(() => state.loadMoreMessagesBefore())
      const failure = state.failures.find(item => item.id.startsWith('transcript-older:'))!
      expect(failure.error).toBe('older offline')
      mocks.transcript.mockResolvedValueOnce(
        kind === 'complete'
          ? { ...page, hasMoreBefore: false, beforeCursor: null }
          : { ...page, threadId: 'b' }
      )
      await act(() => mocks.conversationSubscribe.mock.lastCall![2]())
      await act(async () => {
        await failure.retry()
      })
      expect(mocks.transcript).toHaveBeenCalledTimes(3)
      expect(state.failures.some(item => item.id === failure.id)).toBe(false)
      if (kind === 'rotated') {
        mocks.transcript.mockResolvedValueOnce({
          ...page,
          threadId: 'b',
          beforeCursor: null,
          messages: [{ id: 'older', role: 'user', content: 'older' }],
        })
        await act(() => state.loadMoreMessagesBefore())
        expect(state.messages.map(m => m.content)).toEqual(['older', 'current'])
      }
    }
  )

  it('retries from the latest page when access is revoked during an older-page retry', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    mocks.transcript.mockResolvedValue({
      taskId: item.address.taskId,
      beforeCursor: 'previous',
      messages: [{ id: 'latest', role: 'user', content: 'latest' }],
    })
    await act(() => state.openConversation(item))
    mocks.transcript.mockRejectedValueOnce(new Error('offline'))
    await act(() => state.loadMoreMessagesBefore())
    const [, oldListener] = mocks.conversationSubscribe.mock.calls.at(-1)!
    const late = () =>
      oldListener({
        name: 'response.output_text.delta',
        payload: {
          taskId: item.address.taskId,
          subtaskId: 'turn',
          data: { delta: 'late', offset: 0 },
        },
      })
    const older = state.failures.find(failure => failure.id.startsWith('transcript-older:'))!
    mocks.transcript.mockRejectedValueOnce(Object.assign(new Error('revoked'), { status: 403 }))
    await act(() => state.retryFailure(older))
    await act(late)
    expect(state.messages).toEqual([])
    expect(state.failures.some(failure => failure.id === older.id)).toBe(false)
    await act(() =>
      state.retryFailure(state.failures.find(failure => failure.id.startsWith('transcript:'))!)
    )
    expect(mocks.transcript).toHaveBeenLastCalledWith(item.address)
    await act(late)
    expect(mocks.conversationSubscribe.mock.calls.at(-1)![1]).not.toBe(oldListener)
    expect(state.messages.map(message => message.content)).toEqual(['latest'])
    expect(state.failures.some(failure => failure.id.startsWith('transcript'))).toBe(false)
  })

  it.each(['failed', 'pending'])('resumes a stream after leaving a %s first page', async phase => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const snapshot = (id: string, content: string) =>
      projectMobileRuntimeTranscript({
        taskId: item.address.taskId,
        workspacePath: '/work',
        runtime: 'codex',
        running: true,
        messages: [],
        runtimeTurns: [],
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [{ id, type: 'assistant_text', content }],
          },
        ],
      })
    const pending = deferred<ReturnType<typeof snapshot>>()
    mocks.transcript
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(snapshot('revision', 'Correct'))
    let initial!: Promise<void>
    await act(() => {
      initial = state.openConversation(item)
    })
    await act(() =>
      mocks.conversationSubscribe.mock.lastCall![1]({
        name: 'response.output_text.delta',
        payload: {
          taskId: item.address.taskId,
          subtaskId: 'turn',
          data: { itemId: 'draft', delta: 'Unfinished' },
        },
      })
    )
    expect(state.messages.at(-1)?.content).toBe('Unfinished')
    if (phase === 'failed')
      await act(async () => {
        pending.reject(new Error('offline'))
        await initial
      })
    await act(() => state.startNewConversation())
    let reopen!: Promise<void>
    const append = (delta: string, offset: number) =>
      mocks.conversationSubscribe.mock.lastCall![1]({
        name: 'response.output_text.delta',
        payload: {
          taskId: item.address.taskId,
          subtaskId: 'turn',
          data: { itemId: 'revision', delta, offset },
        },
      })
    await act(() => {
      reopen = state.openConversation(item)
      if (phase === 'failed') append('!', 7)
    })
    await act(async () => {
      if (phase === 'pending') {
        append('!', 7)
        pending.resolve(snapshot('draft', 'Unfinished'))
      }
      await Promise.all([initial, reopen])
    })
    expect(state.messages.map(row => row.content)).toEqual(['Correct!'])
    await act(() => append('?', 8))
    expect(state.messages.map(row => row.content)).toEqual(['Correct!?'])
  })

  it('replaces interrupted drafts across reconnects and replays only new progress', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const page = (id: string, content: string) =>
      projectMobileRuntimeTranscript({
        taskId: item.address.taskId,
        workspacePath: '/work',
        runtime: 'codex',
        running: true,
        messages: [],
        runtimeTurns: [],
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [
              {
                id: 'plan',
                type: 'block',
                block: {
                  id: 'plan',
                  type: 'plan',
                  content: '🙂新计划',
                  status: 'streaming',
                  ...(id === 'final' && { content_truncated: true, content_original_chars: 24 }),
                },
              },
              { id, type: 'assistant_text', content },
            ],
          },
        ],
      })
    mocks.transcript.mockResolvedValueOnce(page('draft', 'Unfinished'))
    await act(() => state.openConversation(item))
    const [, event, reconnect] = mocks.conversationSubscribe.mock.lastCall!
    const send = (name: string, data: Record<string, unknown>) =>
      event({ name, payload: { taskId: item.address.taskId, subtaskId: 'turn', data } })
    for (const id of ['revision', 'final']) {
      const pending = deferred<ReturnType<typeof page>>()
      mocks.transcript.mockReturnValueOnce(pending.promise)
      await act(() => reconnect())
      const offset = id === 'final' ? 21 : 1
      await act(() => {
        send('response.block.created', {
          block: { id: 'plan', type: 'plan', content: '🙂', status: 'streaming' },
        })
        send('response.block.updated', {
          block_id: 'plan',
          updates: { content_delta: '新计', content_offset: offset, status: 'streaming' },
        })
        send('response.output_text.delta', { itemId: id, delta: '!', offset: 7 })
      })
      await act(async () => pending.resolve(page(id, 'Correct')))
      expect(state.messages).toHaveLength(1)
      const reply = state.messages[0]!
      expect(reply.content).toBe('Correct!')
      expect(reply.blocks?.[0]).toMatchObject({ content: '🙂新计划' })
      expect(projectAssistantTimeline(reply).segments.at(-1)).toMatchObject({
        kind: 'content',
        content: 'Correct!',
      })
      await act(() =>
        send('response.block.updated', {
          block_id: 'plan',
          updates: { content_delta: '计划完成', content_offset: offset + 1, status: 'streaming' },
        })
      )
      expect(state.messages[0]?.blocks?.[0]).toMatchObject({ content: '🙂新计划完成' })
    }

    // The live suffix can be ahead of both the phone and the recovered page.
    const shortPage = deferred<ReturnType<typeof page>>()
    mocks.transcript.mockReturnValueOnce(shortPage.promise)
    await act(() => reconnect())
    const receive = (item_offset_chars: number, delta: string) =>
      act(() => send('response.output_text.delta', { item_id: 'final', delta, item_offset_chars }))
    await receive(10, '!')
    await receive(10, '!')
    expect(state.messages[0]?.content).toBe('Correct!!')
    await receive(13, '结')
    await act(async () => shortPage.resolve(page('final', 'Correct')))
    await receive(10, '!')
    expect(state.messages[0]?.content).toBe('Correct!结')
    const nextPage = deferred<ReturnType<typeof page>>()
    mocks.transcript.mockReturnValueOnce(nextPage.promise)
    await act(() => reconnect())
    await receive(11, '!')
    await act(async () => nextPage.resolve(page('final', 'Correct!🙂')))
    expect(state.messages[0]?.content).toBe('Correct!🙂!!结')
    // The next reconnect may still return an earlier prefix.
    mocks.transcript.mockResolvedValueOnce(page('final', 'Corr'))
    await act(() => reconnect())
    expect(state.messages[0]?.content).toBe('Correct!🙂!!结')
    await receive(9, '!')
    await receive(12, '？结')
    expect(projectAssistantTimeline(state.messages[0]!).segments.at(-1)).toMatchObject({
      kind: 'content',
      content: 'Correct!🙂!!!？结',
    })

    // The same delta can be a repeat of the last character or already in the
    // page. Read it both ways on the original item and on replacement items.
    for (const [id, prefix, offset, included] of [
      ['final', 'Correct!🙂!', 10, false],
      ['final', 'Correct!🙂!!?界!', 14, true],
      [7, '新🙂!', 3, true],
      [8, '新🙂!', 3, false],
    ] as const) {
      const pending = deferred<ReturnType<typeof page>>()
      mocks.transcript.mockReturnValueOnce(pending.promise)
      await act(() => reconnect())
      const delta = { item_id: id, delta: '!', item_offset_chars: offset }
      await act(() => send('response.output_text.delta', delta))
      await act(async () => pending.resolve(page(String(id), included ? prefix + '!' : prefix)))
      expect(state.messages.map(row => row.content)).toEqual([prefix + '!'])
      // The same event can cross the snapshot boundary and arrive again live.
      await act(() => send('response.output_text.delta', delta))
      expect(state.messages[0]?.content).toBe(prefix + '!')
      await act(() => send('response.output_text.delta', { item_id: id, delta: '?' }))
      expect(projectAssistantTimeline(state.messages[0]!).segments.at(-1)).toMatchObject({
        kind: 'content',
        content: prefix + '!?',
      })
    }

    // A legacy event without a position cannot overwrite the recovered prefix.
    const pending = deferred<ReturnType<typeof page>>()
    mocks.transcript.mockReturnValueOnce(pending.promise)
    await act(() => reconnect())
    await act(() => send('response.output_text.delta', { item_id: 8, delta: '!' }))
    await act(async () => pending.resolve(page('8', '新🙂!!?恢复!')))
    expect(state.messages.map(row => row.content)).toEqual(['新🙂!!?恢复!'])

    const unchanged = deferred<ReturnType<typeof page>>()
    mocks.transcript.mockReturnValueOnce(unchanged.promise)
    await act(() => reconnect())
    await act(() => send('response.output_text.delta', { item_id: 8, delta: '🙂' }))
    await act(async () => unchanged.resolve(page('8', '新🙂!!?恢复!')))
    await act(() => send('response.output_text.delta', { item_id: 8, delta: '尾' }))
    expect(state.messages.map(row => row.content)).toEqual(['新🙂!!?恢复!🙂尾'])
    const tail = { item_id: 8, delta: '尾', item_offset_chars: 9 }
    await act(() => send('response.output_text.delta', tail))
    expect(state.messages[0]?.content).toBe('新🙂!!?恢复!🙂尾')
    await act(() => send('response.output_text.delta', { ...tail, item_offset_chars: 10 }))
    expect(state.messages[0]?.content).toBe('新🙂!!?恢复!🙂尾尾')
  })

  it('catches up after an App history request that started before the socket connected', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    const page = (content: string) => ({
      taskId: item.address.taskId,
      messages: [{ id: content, role: 'assistant', content, status: 'completed' }],
    })
    const pending = deferred<ReturnType<typeof page>>()
    mocks.transcript
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page('After reconnect'))
    let opened!: Promise<void>
    await act(() => {
      opened = state.openConversation(item)
    })
    const [, , onReconnect] = mocks.conversationSubscribe.mock.lastCall!
    await act(() => onReconnect())
    expect(mocks.transcript).toHaveBeenCalledOnce()
    await act(async () => {
      pending.resolve(page('Before reconnect'))
      await opened
    })
    expect(mocks.transcript.mock.calls).toEqual([[item.address], [item.address]])
    expect(state.messages.map(message => message.content)).toEqual(['After reconnect'])
  })

  it('waits for the socket before reading a conversation whose history uses socket RPC', async () => {
    mocks.devices.mockResolvedValue({ items: [socketDevice] })
    mocks.listWork.mockResolvedValue(workFor(socketDevice.device_id))
    await act(() => {
      renderer = create(<Harness />)
    })
    mocks.subscribeReady.mockRejectedValueOnce(new Error('Realtime unavailable'))
    await act(() => state.openConversation(state.conversations[0]!))
    expect(state.connectionError).toBe('Realtime unavailable')
    expect(mocks.transcript).not.toHaveBeenCalled()
    await act(() => state.openConversation(state.conversations[0]!))
    expect(state.error).toBeNull()
    expect(state.conversationLoading).toBe(false)
    expect(mocks.transcript).toHaveBeenCalledOnce()
  })

  it.each(['resolves', 'rejects'])(
    'preserves a reopened conversation when its previous subscription %s',
    async outcome => {
      mocks.devices.mockResolvedValue({ items: [socketDevice] })
      mocks.listWork.mockResolvedValue(workFor(socketDevice.device_id))
      await act(() => {
        renderer = create(<Harness />)
      })
      const item = state.conversations[0]!
      const message = (id: string) => [
        { id, role: 'user', content: id, status: 'completed', createdAt: 1000 },
      ]
      const preview = message('cached')
      const latest = message('latest')
      mocks.transcript.mockResolvedValue({ taskId: item.address.taskId, messages: latest })
      const write = vi.fn()
      mocks.preview.mockReturnValue({ address: item.address, read: async () => preview, write })
      const lastToFinish = deferred<void>()
      const old = deferred<void>()
      const current = deferred<void>()
      mocks.subscribeReady
        .mockReturnValueOnce(lastToFinish.promise)
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise)
      let firstOpen!: Promise<void>
      let oldOpen!: Promise<void>
      let currentOpen!: Promise<void>
      await act(async () => {
        firstOpen = state.openConversation(item)
        oldOpen = state.openConversation(item)
        currentOpen = state.openConversation(item)
      })
      try {
        expect(state.messages).toEqual(preview)
        await act(async () => {
          if (outcome === 'resolves') old.resolve()
          else old.reject(new Error('Old subscription unavailable'))
          await oldOpen
        })
        expect(state.messages).toEqual(preview)
        expect(write).not.toHaveBeenCalled()
        expect(state.conversationLoading).toBe(true)
        expect(state.failures).toEqual([])
        expect(mocks.transcript).not.toHaveBeenCalled()
        await act(async () => {
          current.resolve()
          await currentOpen
        })
        expect(state.messages).toEqual(latest)
        await act(async () => {
          if (outcome === 'resolves') lastToFinish.resolve()
          else lastToFinish.reject(new Error('Late subscription failure'))
          await firstOpen
        })
      } finally {
        await act(async () => {
          lastToFinish.resolve()
          old.resolve()
          current.resolve()
          await Promise.all([firstOpen, oldOpen, currentOpen])
        })
      }
      expect(mocks.transcript).toHaveBeenCalledExactlyOnceWith(item.address)
      expect(state.messages).toEqual(latest)
      expect(state.historyLoaded).toBe(true)
      expect(state.conversationLoading).toBe(false)
      expect(state.failures).toEqual([])
    }
  )

  it('does not end another conversation loading when an old subscription fails', async () => {
    mocks.devices.mockResolvedValue({ items: [socketDevice] })
    mocks.listWork.mockResolvedValue(workFor(socketDevice.device_id))
    await act(() => {
      renderer = create(<Harness />)
    })
    const old = deferred<void>()
    const current = deferred<void>()
    mocks.subscribeReady.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
    const first = state.conversations[0]!
    const second = { ...first, address: { ...first.address, taskId: 'second' } }
    let oldOpen!: Promise<void>
    let currentOpen!: Promise<void>
    await act(() => {
      oldOpen = state.openConversation(first)
    })
    await act(() => {
      currentOpen = state.openConversation(second)
    })
    await act(async () => {
      old.reject(new Error('Old subscription unavailable'))
      await oldOpen
    })
    expect(state.conversationLoading).toBe(true)
    expect(state.error).toBeNull()
    await act(async () => {
      current.resolve()
      await currentOpen
    })
    expect(state.currentAddress?.taskId).toBe('second')
    expect(state.conversationLoading).toBe(false)
  })

  it('publishes each available device without waiting for a slow or failing peer', async () => {
    const cloud: DeviceInfo = {
      ...computer,
      device_type: 'cloud',
      device_id: 'cloud',
      execution_target_id: null,
    }
    mocks.devices.mockResolvedValue({ items: [computer, cloud] })
    await act(() => {
      renderer = create(<Harness />)
    })
    const slow = deferred<RuntimeWorkListResponse>()
    mocks.listWork.mockImplementation((id: string) =>
      id === 'cloud' ? slow.promise : Promise.resolve(workFor(id))
    )
    await act(() => state.selectAllDevices())
    expect(state.conversations.map(item => item.address.deviceId)).toEqual(['app-record-11'])
    expect(state.loading).toBe(false)
    await act(async () => {
      slow.reject(new Error('peer offline'))
    })
    expect(state.conversations).toHaveLength(1)
    expect(state.error).toBeNull()
    expect(state.connectionError).toBe('peer offline')
  })

  it('creates on the record-scoped computer using the existing standalone task intent', async () => {
    await mount()
    let sent = false
    await act(async () => {
      sent = await state.send('你好')
    })
    expect(sent).toBe(true)
    expect(mocks.order).toEqual(['subscribe', 'create'])
    const payload = mocks.create.mock.calls[0]![0]
    expect(mocks.homeDirectory).not.toHaveBeenCalled()
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    expect(payload).not.toHaveProperty('workspacePath')
    expect(payload).toMatchObject({
      deviceId: 'app-record-11',
      message: '你好',
      standaloneChatWorkspace: true,
      modelId: 'public-model',
      modelType: 'public',
    })
    expect(state.currentAddress).toMatchObject({
      deviceId: 'app-record-11',
      taskId: payload.taskId,
      workspacePath: '/Users/owner/Documents/Codex/task',
    })
  })

  it('uses the same creatable device as the composer when the selected device is read-only', async () => {
    const readOnly: DeviceInfo = {
      ...computer,
      id: 12,
      device_id: 'read-only-computer',
      execution_target_id: 'app-record-12',
      runtime_features: {
        schemaVersion: 4,
        remoteTaskAccess: { version: 1, enabled: true, taskCreation: false },
      },
    }
    mocks.devices.mockResolvedValue({ items: [computer, readOnly] })
    await mount()
    await act(() => state.selectDevice('app-record-12'))
    await act(async () => {
      expect(await state.send('你好')).toBe(true)
    })
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'app-record-11' })
    )
  })

  it.each([
    ['new', 'live'],
    ['new', 'history'],
    ['new', 'unrelated'],
    ['new', 'rejected'],
    ['existing', 'live'],
    ['existing', 'history'],
  ] as const)(
    'keeps only a confirmed message when the %s conversation receives %s',
    async (mode, source) => {
      if (mode === 'existing') mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (mode === 'existing') {
        mocks.transcript.mockResolvedValueOnce({ taskId: 'task', running: false, messages: [] })
        await act(() => state.openConversation(state.conversations[0]!))
      }
      const receipt = deferred<{ accepted: boolean }>()
      const operation = mode === 'new' ? mocks.create : mocks.sendMessage
      operation.mockReturnValueOnce(receipt.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Question')
      })
      const { deviceId, taskId } = state.currentAddress!
      const clientUserMessageId =
        mode === 'new'
          ? mocks.create.mock.lastCall![0].clientUserMessageId
          : mocks.sendMessage.mock.lastCall![2]
      const [, event, reconnect] = mocks.conversationSubscribe.mock.lastCall!
      const payload = {
        deviceId,
        taskId,
        subtaskId: 'turn',
        clientUserMessageId: source === 'unrelated' ? 'another' : clientUserMessageId,
      }
      const emit = (delta: string, offset: number) =>
        event({
          name: 'response.output_text.delta',
          payload: { ...payload, data: { item_id: 'answer', delta, item_offset_chars: offset } },
        })
      if (source === 'history') {
        mocks.transcript.mockResolvedValueOnce({
          taskId,
          running: mode === 'new',
          messages: [
            { id: clientUserMessageId, role: 'user', content: 'Question', subtaskId: 'turn' },
            {
              id: 'answer',
              role: 'assistant',
              content: 'Yes',
              subtaskId: 'turn',
              status: mode === 'new' ? 'streaming' : 'completed',
            },
          ],
        })
        await act(reconnect)
      } else {
        await act(() => {
          event({ name: 'response.created', payload })
          emit('Yes', 0)
        })
      }
      const accepted = source === 'live' || source === 'history'
      await act(async () => {
        if (source === 'rejected') receipt.resolve({ accepted: false })
        else receipt.reject(new TypeError('Network request failed'))
        expect(await send).toBe(accepted)
      })
      expect(state.sending).toBe(false)
      if (!accepted) {
        expect(state.currentAddress).toBeNull()
        expect(state.messages).toEqual([])
        return
      }
      expect(state.currentAddress).toMatchObject({ deviceId, taskId })
      expect(state.messages.map(row => row.content)).toEqual(['Question', 'Yes'])
      expect(state.messages[0]?.pendingDelivery).toBeFalsy()
      expect(state.error).toBeNull()
      if (source === 'live') {
        await act(() => emit('!', 3))
        expect(state.messages.at(-1)?.content).toBe('Yes!')
      }
      expect(operation).toHaveBeenCalledOnce()
    }
  )

  it('moves the draft to the canonical task ID before its first live event', async () => {
    await mount()
    mocks.create.mockResolvedValue({ accepted: true, taskId: 'canonical', workspacePath: '/work' })
    await act(async () => {
      expect(await state.send('你好')).toBe(true)
    })
    const [scope, listener] = mocks.conversationSubscribe.mock.calls.at(-1)!
    expect(scope.taskId).toBe('canonical')
    await act(() =>
      listener({
        name: 'response.output_text.delta',
        payload: { taskId: 'canonical', subtaskId: 'turn', data: { delta: 'Live', offset: 0 } },
      })
    )
    expect(state.messages.map(message => message.content)).toEqual(['你好', 'Live'])
    expect(state.currentAddress?.taskId).toBe('canonical')
  })

  it('keeps an accepted task when its canonical subscription fails', async () => {
    await mount()
    mocks.create.mockResolvedValue({ accepted: true, taskId: 'canonical', workspacePath: '/work' })
    mocks.subscribeReady
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Realtime unavailable'))
    await act(async () => {
      expect(await state.send('你好')).toBe(true)
    })
    expect(mocks.create).toHaveBeenCalledOnce()
    expect(state.currentAddress?.taskId).toBe('canonical')
    expect(state.error).toBeNull()
    expect(state.connectionError).toBe('Realtime unavailable')
    expect(state.messages[0]?.content).toBe('你好')
    expect(state.messages.every(message => message.status !== 'failed')).toBe(true)
  })

  it('hydrates a canonical task completed before its subscription was installed', async () => {
    await mount()
    mocks.create.mockResolvedValue({ accepted: true, taskId: 'canonical', workspacePath: '/work' })
    mocks.transcript.mockImplementation(async address => {
      expect(mocks.conversationSubscribe.mock.calls.at(-1)?.[0].taskId).toBe('canonical')
      expect(address.taskId).toBe('canonical')
      return {
        taskId: 'canonical',
        running: false,
        messages: [{ id: 'reply', role: 'assistant', content: 'Fast reply', status: 'completed' }],
      }
    })
    await act(async () => {
      expect(await state.send('你好')).toBe(true)
    })
    expect(mocks.transcript).toHaveBeenCalledOnce()
    expect(state.messages.some(message => message.content === 'Fast reply')).toBe(true)
    expect(state.running).toBe(false)
  })

  it.each([true, false])(
    'isolates the active project session from a late personal receipt with the same IDs (accepted=%s)',
    async accepted => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const receipt = deferred<{ accepted: boolean; taskId: string; workspacePath: string }>()
      mocks.create.mockReturnValueOnce(receipt.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Personal draft')
      })
      const { deviceId, taskId } = state.currentAddress!
      const oldHistory = deferred<{ taskId: string; title: string; messages: [] }>()
      mocks.transcript.mockReturnValueOnce(oldHistory.promise)
      const complete = () =>
        mocks.lifecycleSubscribe.mock.lastCall![0](
          { deviceId, taskId },
          { name: 'response.completed', payload: {} }
        )
      await act(complete)
      const project = {
        ...state.conversations[0]!.address,
        deviceId,
        taskId,
        projectSession: { projectId: 'project', issueId: 'issue' },
      }
      mocks.transcript.mockResolvedValue({
        taskId,
        running: false,
        title: 'Project session',
        messages: [{ id: 'project', role: 'user', content: 'Project message' }],
      })
      await act(() => state.openConversation({ ...state.conversations[0]!, address: project }))
      await act(async () => {
        receipt.resolve({ accepted, taskId, workspacePath: '/personal' })
        expect(await send).toBe(accepted)
        oldHistory.resolve({ taskId, title: 'Personal session', messages: [] })
        await oldHistory.promise
      })
      expect(state.currentAddress).toEqual(project)
      expect(state.error).toBeNull()
      expect(state.currentTitle).toBe('Project session')
      expect(state.messages.map(message => message.content)).toEqual(['Project message'])
      await act(complete)
      expect(mocks.transcript).toHaveBeenCalledTimes(3)
      expect(mocks.transcript).toHaveBeenLastCalledWith(project)
    }
  )

  it('keeps a reopened task when a revoked create with the same address is later rejected', async () => {
    await mount()
    const receipt = deferred<{ accepted: boolean; error: string }>()
    mocks.create.mockReturnValueOnce(receipt.promise)
    let send!: Promise<boolean>
    await act(() => {
      send = state.send('Private draft')
    })
    try {
      const { deviceId, taskId } = state.currentAddress!
      const [, receive, reconnect] = mocks.conversationSubscribe.mock.lastCall!
      mocks.transcript.mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 403 }))
      await act(reconnect)
      expect(state.messages).toEqual([])
      const work = workFor(deviceId)
      work.chats[0]!.tasks[0]!.taskId = taskId
      mocks.listWork.mockResolvedValue(work)
      await act(async () => {
        await state.refreshWork(deviceId)
      })
      const item = state.conversations[0]!
      expect(item.address.taskId).toBe(taskId)
      mocks.transcript.mockResolvedValueOnce({
        taskId,
        running: false,
        title: 'Reopened',
        messages: [{ id: 'saved', role: 'user', content: 'Saved' }],
      })
      await act(() => state.openConversation(item))
      await act(() =>
        receive({
          name: 'response.output_text.delta',
          payload: { deviceId, taskId, subtaskId: 'old-turn', data: { delta: 'Stale' } },
        })
      )
    } finally {
      await act(async () => {
        receipt.resolve({ accepted: false, error: 'Old rejection' })
        await send
      })
    }
    expect(await send).toBe(false)
    expect(state.currentAddress).toEqual(state.conversations[0]!.address)
    expect(state.currentTitle).toBe('Reopened')
    expect(state.error).toBeNull()
    expect(state.messages.map(message => message.content)).toEqual(['Saved'])
  })

  it('does not navigate back when task creation finishes after leaving the conversation', async () => {
    await mount()
    const created = deferred<{ accepted: boolean; taskId: string; workspacePath: string }>()
    mocks.create.mockReturnValue(created.promise)
    let send!: Promise<boolean>
    await act(() => {
      send = state.send('你好')
    })
    await act(() => state.startNewConversation())
    await act(async () => {
      created.resolve({ accepted: true, taskId: 'canonical', workspacePath: '/work' })
      expect(await send).toBe(true)
    })
    expect(state.currentAddress).toBeNull()
    expect(state.messages).toEqual([])
  })

  it.each(['homeDirectory', 'createDirectory'] as const)(
    'ignores a retired draft while %s is pending',
    async operation => {
      mocks.devices.mockResolvedValue({ items: [socketDevice] })
      const pending = deferred<string>()
      mocks[operation].mockReturnValueOnce(pending.promise)
      await act(() => {
        renderer = create(<Harness />)
      })
      await act(() => state.startNewConversation())
      let sent!: Promise<boolean>
      await act(async () => {
        sent = state.send('old draft')
      })
      expect(mocks[operation]).toHaveBeenCalledOnce()
      await act(() => state.startNewConversation())
      await act(async () => {
        pending.resolve('/home/example')
        expect(await sent).toBe(false)
      })
      if (operation === 'homeDirectory') expect(mocks.createDirectory).not.toHaveBeenCalled()
      expect(mocks.create).not.toHaveBeenCalled()
      expect(state.currentAddress).toBeNull()
      expect(state.messages).toEqual([])
      expect(state.error).toBeNull()
    }
  )

  it.each(['cloud', 'remote'] as const)(
    'creates on a %s device through the existing PC home_dir and mkdir_p flow',
    async deviceType => {
      mocks.devices.mockResolvedValue({
        items: [{ ...computer, device_type: deviceType, device_id: 'existing-device' }],
      })
      await act(() => {
        renderer = create(<Harness />)
      })
      await act(() => state.startNewConversation())
      let sent = false
      await act(async () => {
        sent = await state.send('你好')
      })
      expect(sent).toBe(true)
      expect(mocks.order).toEqual(['home_dir', 'mkdir_p', 'subscribe', 'create'])
      const payload = mocks.create.mock.calls[0]![0]
      expect(mocks.homeDirectory).toHaveBeenCalledWith('existing-device')
      expect(mocks.createDirectory).toHaveBeenCalledWith('existing-device', payload.workspacePath)
      expect(payload.workspacePath).toMatch(
        /^\/Users\/owner\/Documents\/Codex\/\d{4}-\d{2}-\d{2}\/new-chat-/
      )
      expect(payload).not.toHaveProperty('standaloneChatWorkspace')
    }
  )

  it('does not issue directory commands when using a selected workspace', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.startNewConversation(state.work.chats[0]))
    await act(async () => {
      await state.send('你好')
    })
    expect(mocks.homeDirectory).not.toHaveBeenCalled()
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    expect(mocks.create.mock.calls[0]![0]).toMatchObject({ workspacePath: '/work' })
    expect(mocks.create.mock.calls[0]![0]).not.toHaveProperty('standaloneChatWorkspace')
  })

  it.each(['homeDirectory', 'createDirectory'] as const)(
    'keeps the draft and does not create a task when %s fails',
    async operation => {
      mocks.devices.mockResolvedValue({
        items: [{ ...computer, device_type: 'remote', device_id: 'existing-device' }],
      })
      mocks[operation].mockRejectedValue(new Error('Device directory unavailable'))
      await act(() => {
        renderer = create(<Harness />)
      })
      await act(() => state.startNewConversation())
      await act(async () => {
        expect(await state.send('你好')).toBe(false)
      })
      expect(mocks.create).not.toHaveBeenCalled()
      expect(state.currentAddress).toBeNull()
      expect(state.error).toBe('Device directory unavailable')
      expect(state.messages).toEqual([])
      expect(state.sending).toBe(false)
    }
  )

  it.each(['new', 'existing'] as const)(
    'waits for the realtime subscription before sending a %s conversation',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (kind === 'existing') await act(() => state.openConversation(state.conversations[0]!))
      const ready = deferred<void>()
      mocks.subscribeReady.mockReturnValue(ready.promise)
      const operation = kind === 'new' ? mocks.create : mocks.sendMessage
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('你好')
      })
      expect(state.sending).toBe(true)
      expect(operation).not.toHaveBeenCalled()
      await act(async () => {
        ready.resolve()
        expect(await send).toBe(true)
      })
      expect(operation).toHaveBeenCalledOnce()
    }
  )

  it.each(['new', 'existing'] as const)(
    'does not start a %s conversation without a realtime connection',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (kind === 'existing') await act(() => state.openConversation(state.conversations[0]!))
      mocks.subscribeReady.mockRejectedValue(new Error('Realtime connection unavailable'))
      await act(async () => {
        expect(await state.send('你好')).toBe(false)
      })
      expect(mocks.create).not.toHaveBeenCalled()
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(state.sending).toBe(false)
      expect(state.running).toBe(false)
      expect(state.error).toBe('Realtime connection unavailable')
    }
  )

  it.each(['new', 'existing'] as const)(
    'cancels a pending %s subscription when the conversation changes',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (kind === 'existing') await act(() => state.openConversation(state.conversations[0]!))
      const ready = deferred<void>()
      mocks.subscribeReady.mockReturnValue(ready.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('你好')
      })
      const [scope, listener] = mocks.conversationSubscribe.mock.calls.at(-1)!
      await act(() => state.startNewConversation())
      await act(() =>
        listener({
          name: 'response.output_text.delta',
          payload: {
            deviceId: scope.deviceId,
            taskId: scope.taskId,
            subtaskId: 'old-turn',
            data: { delta: 'old conversation' },
          },
        })
      )
      await act(async () => {
        ready.resolve()
        expect(await send).toBe(false)
      })
      expect(mocks.create).not.toHaveBeenCalled()
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(state.messages).toEqual([])
      expect(state.error).toBeNull()
      expect(state.running).toBe(false)
    }
  )

  it.each(['new', 'existing'] as const)(
    'renders each delta while a %s conversation send is pending',
    async kind => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      if (kind === 'existing') {
        await act(() => state.openConversation(state.conversations[0]!))
      }
      const response = deferred<{ accepted: boolean; taskId: string; workspacePath: string }>()
      const operation = kind === 'new' ? mocks.create : mocks.sendMessage
      operation.mockReturnValue(response.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('你好')
      })
      expect(state.sending).toBe(true)
      expect(state.running).toBe(true)
      expect(state.messages.at(-1)?.content).toBe('你好')
      const [scope, listener] = mocks.conversationSubscribe.mock.calls.at(-1)!
      for (const [event, data, text] of [
        ['response.created', {}, ''],
        ['response.output_text.delta', { itemId: 'text', delta: '你', offset: 0 }, '你'],
        ['response.output_text.delta', { itemId: 'text', delta: '好', offset: 1 }, '你好'],
      ] as const) {
        await act(() =>
          listener({
            name: event,
            payload: {
              deviceId: scope.deviceId,
              taskId: scope.taskId,
              subtaskId: 'turn',
              data,
            },
          })
        )
        expect(state.messages.at(-1)).toMatchObject({
          role: 'assistant',
          status: 'streaming',
          content: text,
        })
      }
      await act(async () => {
        response.resolve({ accepted: true, taskId: scope.taskId, workspacePath: '/work' })
        expect(await send).toBe(true)
      })
      expect(state.messages.map(message => message.content)).toEqual(['你好', '你好'])
    }
  )

  it('removes an unsent row when subscription fails before dispatch, then sends once on retry', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    const item = state.conversations[0]!
    await act(() => state.openConversation(item))
    mocks.subscribeReady.mockRejectedValueOnce(new Error('Offline'))
    mocks.randomUUID.mockReturnValueOnce('unsent').mockReturnValueOnce('retry')
    await act(async () => {
      expect(await state.send('Question')).toBe(false)
    })
    expect(mocks.sendMessage).not.toHaveBeenCalled()
    expect(state.error).toBe('Offline')
    await act(() => state.openConversation(item))
    await act(async () => {
      expect(await state.send('Question')).toBe(true)
    })
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(state.messages.filter(row => row.role === 'user').map(row => row.id)).toEqual(['retry'])
  })

  it('retries a read-only phone message once without keeping an unsent copy', async () => {
    const scope = 'a'.repeat(64)
    const deviceId = `mobile-local:phone:${scope}`
    const requestAsync = vi.fn<NativeLocalRuntime['requestAsync']>().mockResolvedValue({
      type: 'response',
      ok: true,
      result: { accepted: true },
    })
    const runtime = new LocalRuntime(
      {
        getStatusAsync: async () => ({
          supported: true,
          state: 'running',
          accountScope: scope,
          deviceId,
          generation: 1,
          background: 'notRequested',
        }),
        requestAsync,
        addListener: () => ({ remove: vi.fn() }),
        listProfilesAsync: vi.fn(),
        startAsync: vi.fn(),
        stopAsync: vi.fn(),
        importFileAsync: vi.fn(),
        finishImports: vi.fn(),
        getEventsAsync: vi.fn(),
      },
      scope
    )
    const { RuntimeApi } =
      await vi.importActual<typeof import('@/services/runtimeApi')>('@/services/runtimeApi')
    const local = new LocalRuntimeApi(runtime, config, () => config.accessToken, {
      id: 0,
      user_name: 'local',
    })
    const api = new RuntimeApi(config, undefined, undefined, undefined, local)
    mocks.sendMessage.mockImplementation(api.sendMessage.bind(api))
    const work = workFor(deviceId)
    work.chats[0].tasks[0].modelSelection = {
      modelName: 'local-model',
      modelType: 'runtime',
      options: { runnerModelProvider: 'openai' },
    }
    mocks.listWork.mockResolvedValue(work)
    function PhoneHarness() {
      state = useMobileRuntime(config, 7, { runtime })
      return null
    }
    const previous = MobileRuntimeCache.local
    MobileRuntimeCache.local = () => new MobileRuntimeCache(null, 0)
    try {
      await runtime.initialize()
      await act(async () => {
        renderer = create(<PhoneHarness />)
      })
      const item = state.conversations.find(row => row.address.deviceId === deviceId)!
      await act(() => state.openConversation(item))
      for (const [index, id] of ['retry', 'unknown'].entries()) {
        mocks.randomUUID.mockReturnValueOnce(`unsent-${id}`).mockReturnValueOnce(id)
        await act(async () => state.selectPermissionMode('read-only'))
        expect(state.permissionMode).toBe('read-only')
        await act(async () => {
          expect(await state.send('Question')).toBe(false)
        })
        expect(state.error).toContain('完整访问')
        expect(requestAsync).toHaveBeenCalledTimes(index)
        expect(state.running).toBe(false)
        expect(state.messages.filter(row => row.role === 'user')).toHaveLength(index)
        await act(async () => state.selectPermissionMode('full-access'))
        expect(state.permissionMode).toBe('full-access')
        if (id === 'unknown') requestAsync.mockRejectedValueOnce(new Error('Disconnected'))
        await act(async () => {
          expect(await state.send('Question')).toBe(id === 'retry')
        })
        expect(requestAsync).toHaveBeenCalledTimes(index + 1)
        expect(requestAsync).toHaveBeenLastCalledWith(
          expect.objectContaining({
            method: 'runtime.tasks.send',
            params: expect.objectContaining({ clientUserMessageId: id, message: 'Question' }),
          })
        )
        if (id === 'retry')
          await act(() =>
            mocks.lifecycleSubscribe.mock.lastCall![0](item.address, {
              name: 'response.completed',
              payload: {},
            })
          )
      }
      expect(state.messages.filter(row => row.role === 'user')).toEqual([
        expect.objectContaining({ id: 'retry', pendingDelivery: false }),
        expect.objectContaining({ id: 'unknown', pendingDelivery: true }),
      ])
    } finally {
      MobileRuntimeCache.local = previous
      runtime.dispose()
    }
  })

  it('drops only messages rejected before dispatch and keeps confirmed or uncertain rows', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.openConversation(state.conversations[0]!))
    const { RuntimeApi, RuntimeApiError } =
      await vi.importActual<typeof import('@/services/runtimeApi')>('@/services/runtimeApi')
    const api = new RuntimeApi(null)
    mocks.sendMessage.mockImplementation(api.sendMessage.bind(api))
    for (const [attachmentIds, error] of [
      [[-1], '本机附件'],
      [[], '请先登录'],
    ] as const) {
      await act(async () => {
        expect(await state.send('Question', { attachmentIds: [...attachmentIds] })).toBe(false)
      })
      expect(state.error).toContain(error)
      expect(state.messages.some(row => row.role === 'user')).toBe(false)
    }
    api.updateBackend(config, 7)
    const detail = 'Device not found or access denied'
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    try {
      const submit = async (id: string, status: number, body: object, beforeReply?: () => void) => {
        mocks.randomUUID.mockReturnValueOnce(id)
        fetcher.mockImplementationOnce(async () => {
          beforeReply?.()
          return new Response(JSON.stringify(body), { status })
        })
        await act(async () => {
          expect(await state.send('Question')).toBe(status === 200)
        })
        expect(fetcher).toHaveBeenLastCalledWith(
          `${config.apiBaseUrl}/runtime-work/send`,
          expect.objectContaining({ method: 'POST' })
        )
        expect(JSON.parse(String(fetcher.mock.lastCall![1]?.body))).toMatchObject({
          address: { deviceId: 'app-record-11', taskId: 'task' },
          clientUserMessageId: id,
        })
      }
      const expired = 'Could not validate credentials'
      const refusals = [
        ['missing', 404, { detail }],
        ['expired', 401, { detail: expired }],
        ['project', 403, { detail: 'Insufficient permission to execute in this project' }],
        ['model', 400, { detail: 'Invalid model selection' }],
        [
          'credentials',
          503,
          { detail: 'Cloud model credentials are unavailable; check the encryption configuration' },
        ],
        [
          'invalid',
          422,
          {
            error_code: 422,
            detail: 'Request parameter validation failed',
            errors: [{ type: 'value_error', loc: ['body', 'attachmentIds'], msg: 'Invalid field' }],
          },
        ],
      ] as const
      for (const [id, status, body] of refusals) {
        await submit(id, status, body)
        const rejected = mocks.sendMessage.mock.results.at(-1)!.value
        await expect(rejected).rejects.toBeInstanceOf(RuntimeApiError)
        await expect(rejected).rejects.toMatchObject({ status, detail: body })
        expect(state.error).toBe(body.detail)
        expect(state.running).toBe(false)
        expect(
          state.messages.filter(row => row.role === 'user'),
          id
        ).toEqual([])
      }
      await submit('retry', 200, { accepted: true, taskId: 'task' })
      expect(fetcher).toHaveBeenCalledTimes(refusals.length + 1)
      expect(state.messages.filter(row => row.role === 'user')).toEqual([
        expect.objectContaining({ id: 'retry', pendingDelivery: false }),
      ])
      await act(() =>
        mocks.lifecycleSubscribe.mock.lastCall![0](state.currentAddress, {
          name: 'response.completed',
          payload: {},
        })
      )
      await submit('other', 404, { detail: 'Not Found' })
      await submit('different-body', 404, { message: detail })
      await submit('unknown-auth', 401, { detail: 'Unauthorized' })
      await submit('incomplete', 422, { detail: 'Request parameter validation failed' })
      await submit('other-gateway', 502, { detail: expired })
      await submit('gateway', 502, { detail })
      await submit('bound', 404, { detail }, () =>
        mocks.conversationSubscribe.mock.lastCall![1]({
          name: 'response.created',
          payload: {
            ...state.currentAddress,
            clientUserMessageId: 'bound',
            subtaskId: 'turn',
            data: {},
          },
        })
      )
      expect(state.messages.filter(row => row.role === 'user')).toMatchObject([
        { id: 'retry', pendingDelivery: false },
        { id: 'other', pendingDelivery: true },
        { id: 'different-body', pendingDelivery: true },
        { id: 'unknown-auth', pendingDelivery: true },
        { id: 'incomplete', pendingDelivery: true },
        { id: 'other-gateway', pendingDelivery: true },
        { id: 'gateway', pendingDelivery: true },
        { id: 'bound', subtaskId: 'turn' },
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([true, false])(
    'keeps a history-confirmed user when the later receipt accepts = %s',
    async accepted => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      await act(() => state.openConversation(item))
      const clientUserMessageId = 'submitted'
      const history = {
        taskId: item.address.taskId,
        running: false,
        messages: [
          {
            id: 'user',
            role: 'user',
            content: 'Question',
            clientUserMessageId,
            subtaskId: 'first',
            turnId: 'first',
            attachments: [attachment],
          },
          {
            id: 'reply',
            role: 'assistant',
            content: 'Answer',
            subtaskId: 'first',
            status: 'completed',
          },
        ],
      }
      const read = deferred<typeof history>()
      const receipt = deferred<{ accepted: boolean }>()
      mocks.transcript.mockReturnValueOnce(read.promise)
      mocks.randomUUID.mockReturnValueOnce(clientUserMessageId)
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      await act(() => mocks.conversationSubscribe.mock.lastCall![2]())
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Question')
      })
      await act(async () => read.resolve(history))
      const confirmed = state.messages
      await act(async () => {
        receipt.resolve({ accepted })
        expect(await send).toBe(accepted)
      })
      if (accepted) {
        expect(state.messages).toBe(confirmed)
        await act(() =>
          mocks.conversationSubscribe.mock.lastCall![1]({
            name: 'response.output_text.delta',
            payload: {
              subtaskId: 'continuation',
              clientUserMessageId,
              data: { itemId: 'tail', delta: 'More', offset: 0 },
            },
          })
        )
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Answer', 'More'])
      }
      expect(state.messages.filter(row => row.role === 'user')).toEqual([
        expect.objectContaining({
          id: clientUserMessageId,
          turnId: 'first',
          subtaskId: 'first',
          attachments: [attachment],
        }),
      ])
      expect(state.messages[0]?.pendingDelivery).not.toBe(true)
    }
  )

  it.each(['before', 'after'])(
    'drops only a rejected send when history starts %s it and the same text is retried',
    async timing => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      const previous = { id: 'previous', role: 'user', content: 'Earlier' }
      const page = { taskId: item.address.taskId, running: false, messages: [previous] }
      mocks.transcript.mockResolvedValue(page)
      await act(() => state.openConversation(item))
      const read = deferred<typeof page>()
      const receipt = deferred<{ accepted: boolean; error: string }>()
      mocks.transcript.mockReturnValueOnce(read.promise)
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      mocks.randomUUID.mockReturnValueOnce('rejected-id')
      const refresh = () => mocks.conversationSubscribe.mock.lastCall![2]()
      let send!: Promise<boolean>
      try {
        if (timing === 'before') await act(refresh)
        await act(() => {
          send = state.send('Retry')
        })
        if (timing === 'after') await act(refresh)
        expect(mocks.transcript).toHaveBeenCalledTimes(2)
        expect(state.messages.at(-1)).toMatchObject({ id: 'rejected-id', pendingDelivery: true })
        if (timing === 'after') {
          await act(() =>
            mocks.conversationSubscribe.mock.lastCall![1]({
              name: 'response.output_text.delta',
              payload: { subtaskId: 'other-turn', data: { delta: 'Other reply', offset: 0 } },
            })
          )
        }
        await act(async () => {
          receipt.resolve({ accepted: false, error: 'Rejected' })
          expect(await send).toBe(false)
        })
        expect(state.error).toBe('Rejected')
        const rejected = state.messages
        await act(async () => {
          read.resolve(page)
          await read.promise
        })
        const refreshed = state.messages
        mocks.randomUUID.mockReturnValueOnce('accepted-id')
        await act(async () => {
          expect(await state.send('Retry')).toBe(true)
        })
        mocks.transcript.mockResolvedValue({
          ...page,
          messages: [
            previous,
            {
              id: 'native',
              clientUserMessageId: 'accepted-id',
              role: 'user',
              content: 'Retry',
              subtaskId: 'turn',
            },
          ],
        })
        await act(() => state.startNewConversation())
        await act(() => state.openConversation(item))
        expect(state.messages.map(m => m.id)).toEqual(['previous', 'accepted-id'])
        expect(state.messages.some(m => m.pendingDelivery)).toBe(false)
        for (const messages of [rejected, refreshed]) {
          expect(messages.filter(m => m.role === 'user').map(m => m.id)).toEqual(['previous'])
          if (timing === 'after') expect(messages.some(m => m.content === 'Other reply')).toBe(true)
        }
      } finally {
        await act(async () => {
          receipt.resolve({ accepted: false, error: 'Rejected' })
          read.resolve(page)
          await read.promise
        })
      }
    }
  )

  it.each(['project', 'revoked'])(
    'keeps a late send rejection out of a %s view and cleans the original task',
    async destination => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      const item = state.conversations[0]!
      await act(() => state.openConversation(item))
      const receipt = deferred<{ accepted: boolean; error: string }>()
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Private')
      })
      if (destination === 'project') {
        const projectSession = { projectId: 'project', issueId: 'issue' }
        await act(() =>
          state.openConversation({ ...item, address: { ...item.address, projectSession } })
        )
      } else {
        mocks.transcript.mockRejectedValueOnce(Object.assign(new Error('Denied'), { status: 403 }))
        await act(() => mocks.conversationSubscribe.mock.lastCall![2]())
      }
      await act(async () => {
        receipt.resolve({ accepted: false, error: 'Private rejection' })
        expect(await send).toBe(false)
      })
      expect(state.messages).toEqual([])
      expect(state.error).toBeNull()
      await act(() => state.openConversation(item))
      expect(state.messages).toEqual([])
    }
  )

  it.each(['bound', 'unknown'])(
    'preserves the user message when a failed send is %s',
    async outcome => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      await mount()
      await act(() => state.openConversation(state.conversations[0]!))
      const receipt = deferred<{ accepted: boolean; error: string }>()
      mocks.sendMessage.mockReturnValueOnce(receipt.promise)
      let send!: Promise<boolean>
      await act(() => {
        send = state.send('Keep')
      })
      const [address, receive] = mocks.conversationSubscribe.mock.lastCall!
      await act(async () => {
        if (outcome === 'bound') {
          receive({
            name: 'response.created',
            payload: {
              ...address,
              clientUserMessageId: 'user-message-id',
              subtaskId: 'turn',
              data: {},
            },
          })
          receipt.resolve({ accepted: false, error: 'Late rejection' })
        } else receipt.reject(new Error('Disconnected'))
        expect(await send).toBe(false)
      })
      expect(state.messages[0]).toMatchObject({ role: 'user', content: 'Keep' })
      if (outcome === 'bound') expect(state.messages[0]?.subtaskId).toBe('turn')
      else expect(state.messages[0]?.pendingDelivery).toBe(true)
    }
  )

  it('records a failed send against its original task after switching conversations', async () => {
    const listedWork = workFor('app-record-11')
    const workspace = listedWork.chats[0]!
    mocks.listWork.mockResolvedValue({
      ...listedWork,
      totalTasks: 2,
      chats: [
        {
          ...workspace,
          tasks: [
            workspace.tasks[0]!,
            { ...workspace.tasks[0]!, taskId: 'other-task', title: 'Other task' },
          ],
        },
      ],
    })
    await mount()
    const original = state.conversations.find(item => item.address.taskId === 'task')!
    const other = state.conversations.find(item => item.address.taskId === 'other-task')!
    await act(() => state.openConversation(original))
    const response = deferred<{ accepted: boolean }>()
    mocks.sendMessage.mockReturnValue(response.promise)
    let send!: Promise<boolean>
    await act(() => {
      send = state.send('原会话消息')
    })

    await act(() => state.openConversation(other))
    await act(async () => {
      response.reject(new Error('send failed'))
      expect(await send).toBe(false)
    })

    expect(takeMobileTaskOutcome(original.address)).toBe('failure')
    expect(takeMobileTaskOutcome(other.address)).toBeNull()
    expect(state.error).toBeNull()
  })

  it('submits the goal with the existing conversation message once', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.openConversation(state.conversations[0]!))
    await act(async () => {
      expect(await state.send(' 继续 ', { pursueGoal: true, attachmentIds: [42] })).toBe(true)
    })
    expect(mocks.sendMessage).toHaveBeenCalledExactlyOnceWith(
      state.currentAddress,
      '继续',
      'user-message-id',
      expect.anything(),
      {
        attachmentIds: [42],
        initialGoal: { objective: '继续', status: 'active', tokenBudget: null },
      }
    )
    expect(state.error).toBeNull()
    expect(state.messages.at(-1)).toMatchObject({ content: '继续', pendingDelivery: false })
  })

  it('preserves a background execution when a later goal send is rejected', async () => {
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.openConversation(state.conversations[0]!))
    const address = state.currentAddress!
    const key = JSON.stringify([address.deviceId, address.taskId])
    const goal = deferred<{ accepted: boolean; error: string }>()
    mocks.sendMessage.mockReturnValue(goal.promise)
    let send!: Promise<boolean>
    await act(() => {
      send = state.send('继续', { pursueGoal: true })
    })
    const [lifecycleListener] = mocks.lifecycleSubscribe.mock.calls.at(-1)!
    await act(() => lifecycleListener(address, { name: 'runtime.task.status', payload: {} }))
    await act(async () => {
      goal.resolve({ accepted: false, error: 'runtime task is already running' })
      expect(await send).toBe(false)
    })

    expect(state.error).toBe('runtime task is already running')
    expect(mocks.sendMessage).toHaveBeenCalledOnce()
    expect(state.taskRunningByKey.get(key)).toBe(true)
    expect(takeMobileTaskOutcome(address)).toBeNull()
  })

  it('surfaces locally revoked consent from the existing task creation interface', async () => {
    mocks.create.mockRejectedValue(new Error('Local switch is off'))
    await mount()
    let sent = true
    await act(async () => {
      sent = await state.send('你好')
    })
    expect(sent).toBe(false)
    expect(mocks.create).toHaveBeenCalledOnce()
    expect(mocks.homeDirectory).not.toHaveBeenCalled()
    expect(state.currentAddress).toBeNull()
    expect(state.error).toBe('Local switch is off')
  })

  async function remoteConsentFixture() {
    const { RuntimeApi } =
      await vi.importActual<typeof import('@/services/runtimeApi')>('@/services/runtimeApi')
    const { RuntimeStream } = await vi.importActual<typeof import('@/services/runtimeStream')>(
      '@/services/runtimeStream'
    )
    const stream = new RuntimeStream(null)
    const { RuntimeStream: FixtureStream } = await import('@/services/runtimeStream')
    FixtureStream.prototype.subscribeAccessRevoked = stream.subscribeAccessRevoked.bind(stream)
    const api = new RuntimeApi(config, undefined, undefined, stream)
    mocks.create.mockImplementation(api.createConversation.bind(api))
    mocks.sendMessage.mockImplementation(api.sendMessage.bind(api))
    const fetcher = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetcher)
    const dispose = () => {
      Reflect.deleteProperty(FixtureStream.prototype, 'subscribeAccessRevoked')
      stream.dispose()
      vi.unstubAllGlobals()
    }
    return { api, stream, fetcher, dispose }
  }

  it('retries the parent page after the child RPC revokes desktop access', async () => {
    const { api, stream, dispose } = await remoteConsentFixture()
    const events: string[] = []
    let code = 'unknown_thread'
    Object.assign(stream, {
      client: {
        ensureConnected: vi.fn(),
        dispose: vi.fn(),
        socket: {
          connected: true,
          on: vi.fn(),
          off: vi.fn(),
          emit(
            _: string,
            request: { method: string; params: { threadId: string } },
            ack: (reply: unknown) => void
          ) {
            events.push(request.method + ':' + request.params.threadId)
            ack({ ok: false, error: { code, message: 'Private rejection' } })
          },
        },
      },
    })
    try {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.transcript.mockResolvedValue({
        taskId: 'task',
        running: false,
        beforeCursor: 'older',
        messages: [{ id: 'saved', role: 'user', content: 'Private history' }],
      })
      await mount()
      const item = state.conversations[0]!
      await act(() => state.openConversation(item))
      const denied = () =>
        act(async () => {
          await expect(api.getSubagentTranscript(item.address, 'child')).rejects.toMatchObject({
            code,
          })
        })
      await denied()
      expect(state.messages[0]?.content).toBe('Private history')
      expect(state.failures).toHaveLength(0)
      code = 'remote_control_disabled'
      for (let cycle = 0; cycle < 2; cycle++) {
        const [, late] = mocks.conversationSubscribe.mock.lastCall!
        await denied()
        expect(state.currentAddress).toEqual(item.address)
        expect(state.messages).toEqual([])
        expect(state.historyLoaded).toBe(false)
        expect(state.beforeCursor).toBeNull()
        expect(state.failures).toHaveLength(1)
        const retry = state.historyFailure!
        expect(retry.error).toBe('设备已不可用，请刷新设备列表')
        await act(async () => {
          await Promise.all([retry.retry(), retry.retry()])
        })
        expect(mocks.transcript).toHaveBeenCalledTimes(cycle + 2)
        expect(mocks.transcript).toHaveBeenLastCalledWith(item.address)
        expect(state.historyLoaded).toBe(true)
        expect(state.failures).toHaveLength(0)
        expect(state.historyFailure).toBeUndefined()
        const [, current] = mocks.conversationSubscribe.mock.lastCall!
        expect(current).not.toBe(late)
        const delta = (value: string) => ({
          name: 'response.output_text.delta',
          payload: {
            taskId: item.address.taskId,
            subtaskId: 'turn',
            data: { delta: value, offset: 0 },
          },
        })
        await act(() => late(delta('stale')))
        expect(state.messages.map(m => m.content)).toEqual(['Private history'])
        await act(() => current(delta('active')))
        expect(state.messages.at(-1)?.content).toBe('active')
      }
      expect(events).toEqual(Array(3).fill('runtime.tasks.transcript:child'))
    } finally {
      dispose()
    }
  })

  it.each(['latest', 'older'])(
    'keeps the current task retryable after a previous %s page revokes the device',
    async page => {
      const work = workFor('app-record-11')
      const tasks = work.chats[0]!.tasks
      tasks.push({ ...tasks[0]!, taskId: 'second', title: 'Second' })
      work.totalTasks = 2
      mocks.listWork.mockResolvedValue(work)
      const denied = deferred<never>()
      const history = (taskId: string) => ({
        taskId,
        running: false,
        beforeCursor: 'previous',
        messages: [{ id: 'saved', role: 'user', content: taskId }],
      })
      mocks.transcript.mockImplementation(async address => history(address.taskId))
      await mount()
      const first = state.conversations.find(item => item.address.taskId === 'task')!
      const second = state.conversations.find(item => item.address.taskId === 'second')!
      if (page === 'older') await act(() => state.openConversation(first))
      mocks.transcript.mockReturnValueOnce(denied.promise)
      let pending!: Promise<unknown>
      await act(() => {
        pending = page === 'older' ? state.loadMoreMessagesBefore() : state.openConversation(first)
      })
      await act(() => state.openConversation(second))
      expect(state.messages[0]?.content).toBe('second')
      const [, stale] = mocks.conversationSubscribe.mock.lastCall!
      await act(async () => {
        denied.reject(Object.assign(new Error('private reason'), { status: 403 }))
        await pending
      })
      expect(state.messages).toEqual([])
      expect(state.historyFailure?.error).toBe('设备已不可用，请刷新设备列表')
      const background = state.failures.find(item => item.error === 'private reason')!
      await act(() => state.retryFailure(background))
      expect(mocks.transcript).toHaveBeenLastCalledWith(first.address)
      expect(state.messages).toEqual([])
      await act(async () => {
        await state.historyFailure!.retry()
      })
      expect(mocks.transcript).toHaveBeenLastCalledWith(second.address)
      expect(state.messages[0]?.content).toBe('second')
      expect(mocks.conversationSubscribe.mock.lastCall![1]).not.toBe(stale)
      expect(state.failures).toEqual([])
    }
  )

  it.each(['projectSession', 'issueExecution'] as const)(
    'retires a denied %s stream until explicit retry',
    async scope => {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.transcript.mockResolvedValue({
        taskId: 'task',
        running: false,
        beforeCursor: 'previous',
        messages: [{ id: 'fresh', role: 'user', content: 'Granted' }],
      })
      await mount()
      const item = state.conversations[0]!
      const address = { ...item.address, [scope]: { projectId: 'project', issueId: 'issue' } }
      const denied = Object.assign(new Error('Denied'), { status: 403 })
      mocks.transcript.mockRejectedValueOnce(denied)
      await act(() => state.openConversation({ ...item, address }))
      const delta = {
        name: 'response.output_text.delta',
        payload: { taskId: 'task', subtaskId: 'turn', data: { item_id: 'item', delta: 'arrived' } },
      }
      for (let cycle = 0; cycle < 2; cycle++) {
        const [, stale, reconnect] = mocks.conversationSubscribe.mock.lastCall!
        expect(state.historyFailure).toBeDefined()
        expect(state.messages).toEqual([])
        const requests = mocks.transcript.mock.calls.length
        await act(() => stale(delta))
        expect(state.messages).toEqual([])
        await act(async () => {
          reconnect()
        })
        await act(() =>
          mocks.lifecycleSubscribe.mock.lastCall![0](address, {
            name: 'response.completed',
            payload: {},
          })
        )
        expect(mocks.transcript).toHaveBeenCalledTimes(requests)
        expect(state.historyFailure).toBeDefined()
        await act(async () => {
          await state.historyFailure!.retry()
        })
        expect(mocks.transcript).toHaveBeenLastCalledWith(address)
        expect(state.historyFailure).toBeUndefined()
        expect(state.failures).toEqual([])
        const [, live, reconnected] = mocks.conversationSubscribe.mock.lastCall!
        expect(live).not.toBe(stale)
        await act(() => stale(delta))
        expect(state.messages.map(m => m.content)).toEqual(['Granted'])
        await act(() => live(delta))
        expect(state.messages.map(m => m.content)).toEqual(['Granted', 'arrived'])
        if (!cycle) {
          mocks.transcript.mockRejectedValueOnce(new Error('offline'))
          await act(() => state.loadMoreMessagesBefore())
          expect(state.failures.some(f => f.id.startsWith('transcript-older:'))).toBe(true)
          mocks.transcript.mockRejectedValueOnce(denied)
          await act(async () => {
            reconnected()
          })
        }
      }
    }
  )

  it('reports revoked access only for the original open conversation send', async () => {
    const { fetcher, dispose } = await remoteConsentFixture()
    try {
      mocks.listWork.mockResolvedValue(workFor('app-record-11'))
      mocks.transcript.mockResolvedValue({
        taskId: 'task',
        running: false,
        messages: [{ id: 'saved', role: 'user', content: 'Private history' }],
      })
      await mount()
      const item = state.conversations[0]!
      const detail = 'Remote control is disabled for this app device'
      for (const [status, body] of [
        [502, { detail }],
        [200, { accepted: false, code: 'remote_control_disabled', error: 'Private rejection' }],
      ] as const) {
        await act(() => state.openConversation(item))
        expect(state.messages[0]?.content).toBe('Private history')
        fetcher.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
        await act(async () => {
          expect(await state.send('Draft')).toBe(false)
        })
        expect(fetcher.mock.lastCall?.[0]).toBe(`${config.apiBaseUrl}/runtime-work/send`)
        expect(state.currentAddress).toEqual(item.address)
        expect(state.messages).toEqual([])
        expect(state.running).toBe(false)
        expect(state.error).toBe('设备已不可用，请刷新设备列表')

        await act(() => state.openConversation(item))
        const receipt = deferred<Response>()
        fetcher.mockClear().mockReturnValueOnce(receipt.promise)
        let send!: Promise<boolean>
        await act(() => {
          send = state.send('Draft')
        })
        try {
          expect(fetcher).toHaveBeenCalledExactlyOnceWith(
            `${config.apiBaseUrl}/runtime-work/send`,
            expect.objectContaining({ method: 'POST' })
          )
          await act(() => state.startNewConversation())
          expect(state.currentAddress).toBeNull()
          await act(() => state.openConversation(item))
          expect(state.messages[0]?.content).toBe('Private history')
        } finally {
          await act(async () => {
            receipt.resolve(new Response(JSON.stringify(body), { status }))
            await send
          })
        }
        expect(await send).toBe(false)
        expect(state.currentAddress).toEqual(item.address)
        expect(state.messages).toEqual([])
        expect(state.error).toBeNull()
      }
    } finally {
      dispose()
    }
  })

  it('retries a revoked draft as a new task and stops a revoked subscription before dispatch', async () => {
    const { stream, fetcher, dispose } = await remoteConsentFixture()
    const ready = deferred<void>()
    let unsubscribe: (() => void) | undefined
    try {
      await mount()
      const revoked = vi.fn()
      unsubscribe = state.subscribeRevocations(revoked)
      const detail = 'Remote control is disabled for this app device'
      for (const [status, body, error] of [
        [502, { detail }, detail],
        [200, { accepted: false, errorCode: 'remote_control_disabled', error: 'Denied' }, 'Denied'],
      ] as const) {
        mocks.randomUUID
          .mockReturnValueOnce(`message-${status}`)
          .mockReturnValueOnce(`task-${status}`)
        fetcher.mockResolvedValueOnce(new Response(JSON.stringify(body), { status }))
        await act(async () => {
          expect(await state.send('Draft')).toBe(false)
        })
        expect(revoked).toHaveBeenLastCalledWith(new Set(['app-record-11']))
        expect(state.currentAddress).toBeNull()
        expect(state.failures.some(failure => failure.id.startsWith('transcript:'))).toBe(false)
        const task = runtimeTaskKey(mocks.create.mock.lastCall![0])
        expect(state.taskRunningByKey.get(task)).toBe(false)
        expect(state.running).toBe(false)
        expect(state.messages).toEqual([])
        expect(state.error).toBe(error)
      }
      expect(revoked).toHaveBeenCalledTimes(2)

      mocks.subscribeReady.mockReturnValueOnce(ready.promise)
      let pending!: Promise<boolean>
      await act(() => {
        pending = state.send('Draft')
      })
      expect(state.currentAddress?.deviceId).toBe('app-record-11')
      await act(async () => {
        stream.notifyAccessRevoked('app-record-11')
        ready.resolve()
        expect(await pending).toBe(false)
      })
      expect(state.currentAddress).toBeNull()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(state.error).toBe('设备已不可用，请刷新设备列表')

      mocks.randomUUID.mockReturnValueOnce('retry').mockReturnValueOnce('retry-task')
      fetcher.mockImplementationOnce(async (_, init) => {
        const { taskId } = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ accepted: true, taskId, workspacePath: '/work' }))
      })
      await act(async () => {
        expect(await state.send('Draft')).toBe(true)
      })
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual(
        Array(3).fill(`${config.apiBaseUrl}/runtime-work/create`)
      )
      expect(new Set(mocks.create.mock.calls.map(([request]) => request.taskId)).size).toBe(3)
      expect(mocks.sendMessage).not.toHaveBeenCalled()
      expect(state.error).toBeNull()
      expect(state.messages).toMatchObject([{ content: 'Draft', pendingDelivery: false }])
    } finally {
      ready.resolve()
      unsubscribe?.()
      dispose()
    }
  })

  it('clears the provisional conversation when task creation is rejected', async () => {
    mocks.create.mockResolvedValueOnce({ accepted: false, error: 'Access revoked' })
    mocks.listWork.mockResolvedValue(workFor('app-record-11'))
    await mount()
    await act(() => state.startNewConversation(state.work.chats[0]))
    await act(async () => {
      expect(await state.send('你好')).toBe(false)
    })
    expect(state.currentAddress).toBeNull()
    expect(state.error).toBe('Access revoked')
    expect(state.sending).toBe(false)
    expect(state.messages).toEqual([])
    expect(state.selectedWorkspace?.workspacePath).toBe('/work')
    await act(async () => {
      expect(
        await state.send('retry', { executionMode: 'git_worktree', worktreeBranch: 'topic' })
      ).toBe(true)
    })
    expect(mocks.create.mock.calls[1]![0]).toMatchObject({
      workspacePath: '/work',
      execution: { workspace: { source: 'git_worktree', branch: 'topic' } },
    })
    expect(state.messages.map(message => message.content)).toEqual(['retry'])
  })
})
