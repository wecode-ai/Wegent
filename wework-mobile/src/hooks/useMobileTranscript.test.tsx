import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React, { createRef } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MobileTransportError } from '@/services/mobileAbort'
import { liveMessages, messageOrder } from '@/domain/transcriptRows'
import { isRequestUserInputBlock, pendingMobileUserInput } from '@/domain/requestUserInput'
import { requestUserInputResponseKey } from '../../../packages/chat-core/src/runtime-user-input'
import { projectAssistantTimeline } from '@/domain/messagePresentation'
import { projectMobileRuntimeTranscript } from '@/domain/runtimeTranscript'
import { collectMobileSubagents, mobileSubagentActive } from '@/domain/mobileSubagents'
import { MobileRuntimeCache } from '@/services/runtimeCache'
import { RuntimeSessionCache } from '@/services/runtimeSessionCache'
import { RuntimeStream } from '@/services/runtimeStream'
import type { LocalRuntime } from '@/services/localRuntime'
import { RuntimeTaskLifecycleProjection } from '@/domain/runtimeTaskLifecycle'
import { FollowUpQueue, FollowUpRegistry, pendingMessage } from '@/domain/followUpQueue'
import { useRuntimeLifecycleEvents } from './useRuntimeLifecycleEvents'
import type { ChatMessage, RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/runtime'
import { useMobileTranscript } from './useMobileTranscript'
import { setDiagnosticRecording } from '@/services/mobileDiagnostics'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const disk = vi.hoisted(() => ({
  directory: '',
  failCleanup: false,
  failWrite: false,
  keyWrites: 0,
  deletes: 0,
}))
vi.mock('@/services/errorAlerts', () => ({ showErrorAlert: vi.fn() }))
vi.mock('expo-crypto', async () => ({ randomUUID: (await import('node:crypto')).randomUUID }))
vi.mock('expo-secure-store', () => {
  const data = new Map<string, string>()
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 1,
    getItemAsync: async (key: string) => data.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => {
      disk.keyWrites++
      data.set(key, value)
    },
  }
})
vi.mock('expo-file-system/legacy', async () => {
  const fs = await import('node:fs')
  return {
    get cacheDirectory() {
      return disk.directory
    },
    makeDirectoryAsync: (dir: string) => fs.promises.mkdir(dir, { recursive: true }),
    getInfoAsync: async (path: string) => ({ exists: fs.existsSync(path) }),
    readAsStringAsync: (path: string) => fs.promises.readFile(path, 'utf8'),
    writeAsStringAsync: async (path: string, body: string) => {
      if (disk.failWrite) throw new Error('preview write failed')
      await fs.promises.writeFile(path, body)
    },
    deleteAsync: async (path: string) => {
      disk.deletes++
      if (disk.failCleanup && path.endsWith('/')) throw new Error('cleanup unavailable')
      await fs.promises.rm(path, { force: true, recursive: true })
    },
  }
})

const first = { deviceId: 'device-1', taskId: 'task-1' }
const second = { deviceId: 'device-2', taskId: 'task-1' }
const page = (content: string, beforeCursor: string | null = null): RuntimeTranscriptResponse => ({
  taskId: 'task-1',
  workspacePath: '/work',
  runtime: 'codex',
  beforeCursor,
  messages: [{ id: content, role: 'user', content }],
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

describe('mobile conversation snapshots (PC hydration and cache contract)', () => {
  let renderer: ReactTestRenderer
  let state: ReturnType<typeof useMobileTranscript>
  let address = createRef<RuntimeTaskAddress | null>()
  const getTranscript = vi.fn()
  const onError = vi.fn()
  const stream = { getTranscript } as unknown as RuntimeStream

  function Harness({ cache }: { cache?: Pick<RuntimeSessionCache, 'preview' | 'revokeDevices'> }) {
    state = useMobileTranscript(stream, address, onError, undefined, cache)
    return null
  }

  beforeEach(async () => {
    address = createRef<RuntimeTaskAddress | null>()
    getTranscript.mockReset().mockResolvedValue(page('history', 'older'))
    onError.mockClear()
    await act(() => {
      renderer = create(<Harness />)
    })
  })
  afterEach(async () => {
    await act(() => renderer.unmount())
    setDiagnosticRecording(false)
    vi.restoreAllMocks()
  })

  function streamText(delta: string, clientUserMessageId?: string) {
    return act(() =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            subtaskId: 'turn',
            clientUserMessageId,
            data: { itemId: 'text', delta, offset: 0 },
          },
        },
      })
    )
  }
  async function open(next: RuntimeTaskAddress = first) {
    await act(() => {
      address.current = next
      state.activate(next)
    })
  }
  async function load(next = first) {
    await open(next)
    await act(async () => {
      await state.reloadTranscript(next)
    })
  }

  it('discards old-thread events and keeps new-thread events across a history read', async () => {
    getTranscript.mockResolvedValueOnce({ ...page('old'), threadId: 'old-thread' })
    await load()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      for (const threadId of ['old-thread', 'new-thread']) {
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: { threadId, subtaskId: threadId, data: { itemId: 'text', delta: threadId } },
          },
        })
      }
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'unidentified-old-turn', data: { delta: 'Late fragment' } },
        },
      })
    })
    await act(async () => {
      pending.resolve({ ...page('new'), threadId: 'new-thread' })
      await read
    })
    expect(state.messages.map(message => message.content)).toEqual(['new', 'new-thread'])
  })

  it.each([{ threadId: 'A' }, { runtimeHandle: { threadId: 'A' } }, {}])(
    'keeps an admitted successor when the first history page arrives late for %j',
    async source => {
      const folder = await mkdtemp(join(tmpdir(), 'thread-preview-'))
      disk.directory = folder + '/'
      const cache = new RuntimeSessionCache(null, new MobileRuntimeCache('https://example.test', 1))
      const target = { ...first, runtime: 'codex' }
      const selected = { ...target, ...source }
      const unbound = !('threadId' in source || 'runtimeHandle' in source)
      const { runtime, lifecycle, emit, Session } = localSession(cache)
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      try {
        await act(() => renderer.update(<Session />))
        await open(selected)
        await runtime.subscribe(
          selected,
          event => state.dispatchMessages({ type: 'stream', event }),
          vi.fn()
        )
        await act(() =>
          emit({
            event: 'response.created',
            payload: {
              ...first,
              subtaskId: 'foreign',
              threadId: 'C',
              ...(unbound && { data: { task: { taskId: 'other', threadId: 'C' } } }),
            },
          })
        )
        expect(lifecycle.activeSubtaskId(selected)).toBeUndefined()
        const payload = { ...first, subtaskId: 'turn' }
        const append = (threadId: string, delta: string) =>
          emit({
            event: 'response.output_text.delta',
            payload: { ...payload, threadId, data: { itemId: 'text', delta } },
          })
        await act(async () => {
          const read = state.reloadTranscript(selected, 'subscribe')
          if (unbound) {
            emit({
              event: 'response.created',
              payload: {
                ...payload,
                clientUserMessageId: 'prompt-A',
                data: { task: { taskId: first.taskId, threadId: 'A' } },
              },
            })
            append('A', 'Old')
            expect(state.readEventScope(selected)?.threadId).toBe('A')
            expect(state.readMessages(selected).map(row => row.content)).toEqual(['Old'])
            expect(state.reloadTranscript(selected)).toBe(read)
          }
          const task = {
            taskId: first.taskId,
            threadId: 'B',
            runtimeHandle: { threadId: 'B', conversationSessions: [{ threadId: 'A' }] },
          }
          emit({ event: 'response.created', payload: { ...payload, data: { task } } })
          append('B', 'Live')
          expect(state.readMessages(selected).map(row => row.content)).toEqual(['Live'])
          pending.resolve({ ...page('stale', 'older'), threadId: 'A' })
          expect(await read).toBeNull()
        })
        expect(state.readEventScope(selected)?.threadId).toBe('B')
        expect(state.messages.map(message => message.content)).toEqual(['Live'])
        expect(state.beforeCursor).toBeNull()
        expect(lifecycle.activeSubtaskId(selected)).toBe('turn')
        expect(await cache.preview({ ...target, threadId: 'A' })!.read()).toEqual([])
        await open(second)
        await open(selected)
        expect(state.messages.map(message => message.content)).toEqual(['Live'])
        await open({ ...target, runtimeHandle: { thread_id: 'B' } })
        expect(state.messages.map(message => message.content)).toEqual(['Live'])
        await act(() => {
          append('A', 'Late')
          append('B', '!')
        })
        expect(state.messages.map(message => message.content)).toEqual(['Live!'])
      } finally {
        pending.resolve({ ...page(''), messages: [] })
        runtime.dispose()
        disk.directory = ''
        await rm(folder, { recursive: true, force: true })
      }
    }
  )

  it('binds only task-scoped receipts when the new thread reuses a turn ID', async () => {
    const history = (threadId?: string) =>
      projectMobileRuntimeTranscript({
        ...page(''),
        threadId,
        running: true,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [{ id: 'item', type: 'assistant_text', content: 'Live' }],
          },
        ],
      })
    const notify = (threadId: string, user: string, taskId = first.taskId, direct?: string) =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.created',
          payload: {
            taskId: first.taskId,
            subtaskId: 'turn',
            clientUserMessageId: user,
            threadId: direct,
            data: {
              task: { taskId, threadId },
              response: { status: 'in_progress', turnId: 'turn' },
            },
          },
        },
      })
    getTranscript.mockResolvedValueOnce(history('A'))
    await load()
    for (const [previous, next] of [
      ['A', 'B'],
      ['B', 'A'],
      ['A', 'B'],
    ] as const) {
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        notify(previous, 'old-user')
        pending.resolve(history(next))
        await read
      })
      expect(state.messages[0]?.runtimeClientUserMessageId).toBeUndefined()
      await act(() => {
        notify(previous, 'late-user')
        notify(next, 'wrong-task', 'other')
        notify(previous, 'conflict', first.taskId, next)
      })
      expect(state.messages[0]?.runtimeClientUserMessageId).toBeUndefined()
      getTranscript.mockResolvedValueOnce(history())
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        notify(previous, 'late-buffered')
        await read
      })
      expect(state.messages[0]?.runtimeClientUserMessageId).toBeUndefined()
      await act(() => notify(next, 'correct'))
      expect(state.messages[0]?.runtimeClientUserMessageId).toBe('correct')
    }
  })

  it('keeps superseded turns out of late older pages and stream updates', async () => {
    await load()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    let older!: Promise<void>
    await act(() => {
      older = state.loadMoreMessagesBefore()
    })
    getTranscript.mockResolvedValueOnce({
      ...page('history', 'older'),
      supersededTurnIds: ['removed'],
    })
    await act(async () => {
      await state.reloadTranscript(first)
    })
    await act(async () => {
      pending.resolve({
        ...page(''),
        messages: [{ id: 'stale', subtaskId: 'removed', role: 'assistant', content: 'Old turn' }],
      })
      await older
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'removed', data: { itemId: 'text', delta: 'Late' } },
        },
      })
    })
    expect(state.messages.map(message => message.content)).toEqual(['history'])
  })

  it('retries the failed older page by its own address without replacing the latest history', async () => {
    await load(first)
    getTranscript.mockRejectedValueOnce(new Error('older page failed'))
    await act(() => state.loadMoreMessagesBefore())
    expect(onError).toHaveBeenCalledWith('older page failed', first, 'older', expect.any(Function))
    const retry = onError.mock.lastCall![3] as () => Promise<void>
    await open(second)
    getTranscript.mockResolvedValueOnce(page('older first page'))
    await act(() => retry())
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'older' })
    expect(state.messages).toEqual([])
    await open(first)
    expect(state.messages.map(message => message.content)).toEqual(['older first page', 'history'])
  })

  it('diagnoses history boundaries only when enabled, without bodies or addresses', async () => {
    const output = vi.spyOn(console, 'info').mockImplementation(() => {})
    await load()
    expect(output).not.toHaveBeenCalled()
    setDiagnosticRecording(true)
    getTranscript.mockResolvedValueOnce(page('private-message-body'))
    await load()
    expect(output).toHaveBeenCalledWith(
      '[MobileTranscript] Read received',
      expect.objectContaining({
        receivedMessages: 1,
        active: true,
        retained: true,
      })
    )
    expect(output).toHaveBeenCalledWith(
      '[MobileTranscript] Hydrated',
      expect.objectContaining({ messages: 1 })
    )
    getTranscript.mockRejectedValueOnce(new Error('private-failure-token'))
    await act(async () => {
      await expect(state.reloadTranscript(first)).rejects.toThrow('private-failure-token')
    })
    expect(output).toHaveBeenCalledWith(
      '[MobileTranscript] Read failed',
      expect.objectContaining({ errorType: 'Error' })
    )
    expect(JSON.stringify(output.mock.calls)).not.toMatch(/private-|device-1|task-1|\/work/)
  })

  it('binds a new draft before a terminal event starts transcript hydration', async () => {
    await act(() =>
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'user',
        content: 'Hello',
        createdAt: 1,
      })
    )
    await act(() => {
      address.current = first
      state.activate(first, { adoptDraft: true })
    })
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.completed',
          payload: { subtaskId: 'turn', data: { output_text: 'Done' } },
        },
      })
    })
    await act(async () => {
      pending.resolve({ ...page(''), messages: [] })
      await read
    })
    expect(state.messages[0]).toMatchObject({ role: 'user', content: 'Hello' })
    expect(state.messages[1]).toMatchObject({
      role: 'assistant',
      status: 'completed',
      content: 'Done',
    })
  })

  it('does not populate secure storage or delete absent previews on cold revocation', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'unused-previews-'))
    disk.directory = folder + '/'
    try {
      const { revokeTranscriptPreviews } = await import('@/services/transcriptPreview')
      const { keyWrites, deletes } = disk
      await Promise.all(
        Array.from({ length: 32 }, (_, index) =>
          revokeTranscriptPreviews('account', 'unused-' + index)
        )
      )
      expect([disk.keyWrites, disk.deletes]).toEqual([keyWrites, deletes])
    } finally {
      disk.directory = ''
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('restores scoped text on cold open without reviving execution state or hiding live events', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'conversation-cache-'))
    disk.directory = folder + '/'
    const session = (id = 1, url = 'https://example.test/api') =>
      new RuntimeSessionCache(null, new MobileRuntimeCache(url, id))
    const restart = async () => {
      await act(() => renderer.unmount())
      await act(() => {
        renderer = create(<Harness cache={session()} />)
      })
    }
    try {
      await restart()
      getTranscript.mockResolvedValueOnce({
        ...page('question'),
        threadId: 'confirmed',
        messages: [
          ...page('question').messages,
          {
            id: 'reply',
            subtaskId: 'done',
            role: 'assistant',
            content: 'answer',
            status: 'completed',
            blocks: [{ id: 'tool', type: 'tool', tool_name: 'exec_command', status: 'done' }],
          },
          { id: 'active', role: 'assistant', content: 'unfinished', status: 'streaming' },
        ],
      })
      await load()
      const listed = { ...first, threadId: 'confirmed' }
      for (const item of [first, listed]) {
        await open(second)
        await open(item)
        expect(state.messages.at(-1)?.content).toBe('unfinished')
      }
      const saved = await session().preview(listed)!.read()
      expect(saved.map(m => m.content)).toEqual(['question', 'answer'])
      expect(saved[1]).not.toHaveProperty('blocks')
      expect(await session(2).preview(listed)!.read()).toEqual([])
      expect(await session(1, 'https://other.test').preview(listed)!.read()).toEqual([])
      const other = { ...listed, threadId: 'different' }
      const otherDevice = { ...second, threadId: listed.threadId }
      expect(await session().preview(otherDevice)!.read()).toEqual([])
      expect(await session().preview(other)!.read()).toEqual([])
      await open(other)
      expect(state.messages).toEqual([])
      await restart()
      const remote = deferred<RuntimeTranscriptResponse>()
      await open(listed)
      await vi.waitFor(() => expect(state.messages).toEqual(saved))
      getTranscript.mockRejectedValueOnce(new MobileTransportError('timeout'))
      await act(async () => {
        await state.reloadTranscript(listed).catch(error => state.fail(listed, error))
      })
      expect(state.messages).toEqual(saved)
      getTranscript.mockReturnValueOnce(remote.promise)
      let refresh!: Promise<unknown>
      await act(() => {
        refresh = state.reloadTranscript(listed)
      })
      expect(state.historyLoaded).toBe(false)
      expect(state.readMessages(listed)).toEqual([])
      await streamText('Live')
      expect(state.messages.map(m => m.content)).toEqual(['question', 'answer', 'Live'])
      await act(async () => {
        remote.resolve(page('newer'))
        await refresh
      })
      expect(state.messages.map(m => m.content)).toEqual(['newer', 'Live'])
      expect((await session().preview(listed)!.read()).map(m => m.content)).toEqual(['newer'])
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
      expect(await session().preview(listed)!.read()).toEqual([])
      now.mockRestore()
      const sibling = { ...listed, taskId: 'sibling' }
      const diskOnly = { ...first, taskId: 'disk-only' }
      for (const denied of [
        Object.assign(new Error('revoked'), { code: 'remote_control_disabled' }),
        Object.assign(new Error('forbidden'), { status: 403 }),
      ]) {
        const staleStore = session().preview(diskOnly)!
        await staleStore.write(saved)
        await load(otherDevice)
        await load(sibling)
        await open(listed)
        const delayed = deferred<RuntimeTranscriptResponse>()
        getTranscript.mockReturnValueOnce(delayed.promise)
        const late = state.reloadTranscript(sibling)
        getTranscript.mockRejectedValueOnce(denied)
        await act(async () => {
          await expect(state.reloadTranscript(listed)).rejects.toBe(denied)
        })
        expect(state.messages).toEqual([])
        delayed.resolve(page('stale'))
        expect(await late).toBeNull()
        await staleStore.write(saved)
        await open(sibling)
        expect(state.messages).toEqual([])
        expect(await session().preview(sibling)!.read()).toEqual([])
        expect(await session().preview(diskOnly)!.read()).toEqual([])
        expect((await session().preview(otherDevice)!.read()).map(m => m.content)).toEqual([
          'history',
        ])
        await restart()
        await open(listed)
        expect(await session().preview(listed)!.read()).toEqual([])
        getTranscript.mockRejectedValueOnce(new MobileTransportError('timeout'))
        await act(async () => {
          await expect(state.reloadTranscript(listed)).rejects.toThrow('timeout')
        })
        expect(state.messages).toEqual([])
        await load(listed)
        expect((await session().preview(listed)!.read()).map(m => m.content)).toEqual(['history'])
      }
      await restart()
      await act(() => state.retainDevices([first.deviceId, second.deviceId]))
      disk.failCleanup = true
      await act(() => state.retainDevices([second.deviceId]))
      await act(() => state.retainDevices([first.deviceId, second.deviceId]))
      expect(await session().preview(listed)!.read()).toEqual([])
      vi.resetModules()
      const { transcriptPreview } = await import('@/services/transcriptPreview')
      expect(
        await transcriptPreview(
          JSON.stringify(['https://example.test/api', 1, null]),
          listed
        )!.read()
      ).toEqual([])
      disk.failCleanup = false
      await load(listed)
      expect((await session().preview(listed)!.read()).map(m => m.content)).toEqual(['history'])
      expect((await session().preview(otherDevice)!.read()).map(m => m.content)).toEqual([
        'history',
      ])
      await load(listed)
      await open(other)
      expect(state.messages).toEqual([])
      await open(listed)
      await act(() => state.forget(listed))
      expect(await session().preview(listed)!.read()).toEqual([])
    } finally {
      disk.failCleanup = false
      disk.directory = ''
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('ignores a delayed disk preview after a fresh response, a live update or revocation', async () => {
    for (const outcome of ['fresh', 'live', 'revoked']) {
      const read = deferred<ChatMessage[]>()
      const identity = { key: 'preview', taskKey: 'task', address: first }
      const store = {
        ...identity,
        read: () => read.promise,
        write: async () => {},
      }
      const cache = { preview: () => store, revokeDevices: vi.fn() }
      await act(() => renderer.unmount())
      await act(() => void (renderer = create(<Harness cache={cache} />)))
      await open()
      if (outcome === 'fresh') await load()
      if (outcome === 'live') await streamText('Live')
      if (outcome === 'revoked') await act(() => state.retainDevices([]))
      await act(async () => {
        read.resolve([
          { id: 'old', role: 'assistant', content: 'old', status: 'completed', createdAt: 1 },
        ])
        await read.promise
      })
      expect(state.messages.map(m => m.content)).toEqual(
        outcome === 'fresh' ? ['history'] : outcome === 'live' ? ['Live'] : []
      )
    }
  })

  it('shows a cached conversation immediately while a single fresh snapshot loads', async () => {
    await load()
    await open(second)
    expect(state.messages).toEqual([])
    await open()
    expect(state.messages[0]?.content).toBe('history')
    expect(state.loading).toBe(false)
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    let one!: Promise<unknown>
    let two!: Promise<unknown>
    await act(() => {
      one = state.reloadTranscript(first)
      two = state.reloadTranscript(first)
    })
    expect(one).toBe(two)
    expect(getTranscript).toHaveBeenCalledTimes(2)
    expect(state.messages[0]?.content).toBe('history')
    await act(async () => {
      pending.resolve(page('fresh'))
      await one
    })
    expect(state.messages.map(message => message.content)).toEqual(['fresh'])
  })

  it('keeps accepted question answers across omitted and then stale history snapshots', async () => {
    const response = {
      requestId: 0,
      interactionScope: 'turn',
      answers: { choice: { answers: ['One'] } },
    }
    const questionPage: RuntimeTranscriptResponse = {
      ...page(''),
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
              renderPayload: {
                kind: 'request_user_input',
                requestId: 0,
                interactionScope: 'turn',
                questions: [{ id: 'choice', question: 'Choose' }],
              },
            },
          ],
        },
      ],
    }
    getTranscript.mockResolvedValue(questionPage)
    await load()
    await act(() => state.dispatchToAddress(first, { type: 'user-input-response', response }))
    const streamBlock = (name: string, data: Record<string, unknown>) =>
      act(() =>
        state.dispatchMessages({
          type: 'stream',
          event: { name, payload: { subtaskId: 'turn', data } },
        })
      )
    await streamBlock('response.block.created', {
      block: { id: 'job', type: 'tool', toolName: 'shell', status: 'streaming' },
    })
    const order = messageOrder(state.messages)
    const pending = pendingMobileUserInput(state.readMessages(first))
    for (const chunk of ['one', 'two']) {
      await streamBlock('response.block.updated', {
        blockId: 'job',
        updates: { toolOutputDelta: chunk },
      })
      expect(messageOrder(state.messages)).toBe(order)
      expect(pendingMobileUserInput(state.readMessages(first))).toBe(pending)
    }
    expect(state.messages[0]?.blocks?.at(-1)).toHaveProperty('toolOutput', 'onetwo')
    expect(state.messages[0]?.blocks?.[0]).toHaveProperty('renderPayload.response', response)
    getTranscript.mockResolvedValue({
      ...questionPage,
      messages: [{ id: 'assistant', subtaskId: 'turn', role: 'assistant', content: 'Done' }],
    })
    await act(async () => {
      await state.reloadTranscript(first)
    })
    await streamBlock('response.block.updated', { block: questionPage.messages[0]!.blocks![0] })
    expect(state.messages[0]?.blocks?.[0]).toHaveProperty('renderPayload.response', response)
    expect(pendingMobileUserInput(state.readMessages(first)).size).toBe(0)
    getTranscript.mockResolvedValue(questionPage)
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.messages[0]?.blocks?.[0]).toHaveProperty('renderPayload.response', response)
  })

  it('restores scoped answers and cancellations together without replaying every receipt per turn', async () => {
    const questions: RuntimeTranscriptResponse = {
      ...page(''),
      messages: Array.from({ length: 8 }, (_, index) => ({
        id: 'assistant-' + index,
        subtaskId: 'turn-' + index,
        role: 'assistant',
        content: '',
        status: 'completed',
        blocks: [
          {
            type: 'tool',
            id: 'q-' + index,
            toolName: 'request_user_input',
            status: 'pending',
            renderPayload: {
              kind: 'request_user_input',
              requestId: 0,
              interactionScope: 'turn-' + index,
              questions: [{ id: 'choice', question: 'Choose' }],
            },
          },
        ],
      })),
    }
    getTranscript.mockResolvedValueOnce(questions)
    await load()
    await act(() => {
      for (const [i, row] of questions.messages.entries()) {
        const response = {
          requestId: 0,
          interactionScope: String(row.subtaskId),
          answers: { choice: { answers: [String(i)] } },
        }
        state.dispatchToAddress(
          first,
          i % 2
            ? { type: 'user-input-response', response }
            : { type: 'user-input-cancelled', key: requestUserInputResponseKey(response)! }
        )
      }
    })
    getTranscript.mockResolvedValueOnce(page('Other')).mockResolvedValueOnce(questions)
    await load()
    await load()
    const history = state.readMessages(first)
    expect(history).toHaveLength(questions.messages.length)
    let reads = 0
    for (const [i, row] of history.entries()) {
      expect(row.blocks?.[0]).toMatchObject({
        renderPayload:
          i % 2
            ? { response: { answers: { choice: { answers: [String(i)] } } } }
            : { interactionStatus: 'cancelled' },
      })
      const time = row.createdAt
      Object.defineProperty(row, 'createdAt', {
        enumerable: true,
        configurable: true,
        get() {
          reads++
          return time
        },
      })
    }
    for (const name of ['response.created', 'response.completed']) {
      reads = 0
      await act(() =>
        state.dispatchMessages({
          type: 'stream',
          event: { name, payload: { ...first, subtaskId: 'next', data: {} } },
        })
      )
      expect(state.messages.at(-1)?.subtaskId).toBe('next')
      expect(reads).toBeLessThanOrEqual(2 * history.length)
    }
  })

  it('isolates devices with the same task ID and ignores a different page finishing late', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(page('second'))
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    await load(second)
    await act(async () => {
      pending.resolve(page('first'))
      await read
    })
    expect(state.messages[0]?.content).toBe('second')
    await open()
    expect(state.messages[0]?.content).toBe('first')
  })

  it('reuses the original read when navigating A → B → A before it finishes', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    await open(second)
    await open()
    await act(() => {
      expect(state.reloadTranscript(first)).toBe(read)
    })
    expect(getTranscript).toHaveBeenCalledOnce()
    await act(async () => {
      pending.resolve(page('first'))
      await read
    })
    expect(state.messages[0]?.content).toBe('first')
    expect(state.loading).toBe(false)
  })

  it('preserves new live events when an older snapshot finishes', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    await act(() =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            taskId: 'task-1',
            subtaskId: 'turn-new',
            data: { itemId: 'item', delta: 'Live', offset: 0 },
          },
        },
      })
    )
    await act(async () => {
      pending.resolve({
        ...page('old'),
        messages: [
          { id: 'old', role: 'user', content: 'old', subtaskId: 'turn-new', status: 'completed' },
        ],
      })
      await read
    })
    expect(state.messages.map(message => message.content)).toEqual(['old', 'Live'])
    expect(state.messages.find(message => message.role === 'assistant')?.status).toBe('streaming')
  })

  it('keeps a live reply last across overlapping history, incomplete refreshes and completion', async () => {
    const question = { id: 'question', role: 'user', content: 'Question', subtaskId: 'turn' }
    const running = { ...page('', 'older'), running: true, messages: [question] }
    await open()
    await streamText('Live reply')
    getTranscript.mockResolvedValueOnce(running)
    await load()
    expect(state.messages.map(m => m.content)).toEqual(['Question', 'Live reply'])
    const active = state.messages.at(-1)!
    const partial = {
      id: active.id,
      role: 'assistant',
      subtaskId: 'turn',
      status: 'streaming',
      content: 'Live',
    }
    getTranscript.mockResolvedValueOnce({
      ...page('earlier'),
      messages: [...page('earlier').messages, partial],
    })
    await act(() => state.loadMoreMessagesBefore())
    expect(state.messages.map(m => m.content)).toEqual(['earlier', 'Question', 'Live reply'])
    for (const messages of [[question], [question, partial]]) {
      getTranscript.mockResolvedValueOnce({ ...running, messages })
      await load()
      expect(state.messages.at(-1)).toMatchObject({ content: 'Live reply', status: 'streaming' })
    }
    getTranscript.mockResolvedValueOnce({
      ...running,
      running: false,
      messages: [question, { ...partial, status: 'completed', content: 'Final' }],
    })
    await load()
    expect(state.messages.map(m => m.content)).toEqual(['earlier', 'Question', 'Final'])
  })

  it.each(['delta', 'done', 'completed'] as const)(
    'preserves a completed retry when a discarded item ID receives new text via %s',
    async kind => {
      getTranscript.mockResolvedValueOnce(splitPage('replacement', true, 'Old draft'))
      await load()
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let read!: Promise<unknown>
      await act(() => {
        read = state.reloadTranscript(first, 'reconnect')
        dispatchTurnEvent('response.output_text.discarded', { item_ids: ['text'] })
        dispatchTurnEvent('response.output_text.delta', { item_id: 'text', delta: 'Retry' })
        dispatchTurnEvent('response.output_text.discarded', { item_ids: ['text'] })
        if (kind === 'delta')
          dispatchTurnEvent('response.output_text.delta', { item_id: 'text', delta: 'Final' })
        if (kind === 'done')
          dispatchTurnEvent('response.output_text.done', { item_id: 'text', text: 'Final reply' })
        dispatchTurnEvent(
          'response.completed',
          kind === 'completed' ? { itemId: 'text', value: 'Final reply', valueOrigin: 'final' } : {}
        )
      })
      expect(state.messages.at(-1)?.content).toBe(kind === 'delta' ? 'Final' : 'Final reply')
      await act(async () => {
        pending.resolve(splitPage('replacement', false, 'Final reply'))
        await read
      })
      expect(state.messages).toMatchObject([{ content: 'Final reply', status: 'completed' }])
    }
  )

  it('keeps only fenced examples of UI directives when a retry overlaps a completed page', async () => {
    const directive = '::git-stage{cwd="/workspace/project"}'
    const answer = ['Final reply', '', '```text', directive, '```'].join('\n')
    const raw = answer + '\n\n' + directive
    getTranscript.mockResolvedValueOnce(splitPage('replacement', true, 'Old draft'))
    await load()
    getTranscript.mockResolvedValueOnce(splitPage('replacement', false, raw))
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      dispatchTurnEvent('response.output_text.discarded', { item_ids: ['text'] })
      dispatchTurnEvent('response.output_text.done', { item_id: 'text', text: raw })
      dispatchTurnEvent('response.completed', { itemId: 'text', value: raw, valueOrigin: 'final' })
      await read
    })
    expect(state.messages).toMatchObject([{ content: answer, status: 'completed' }])
    expect(projectAssistantTimeline(state.messages[0]!).segments).toMatchObject([
      { kind: 'content', content: answer },
    ])
  })

  describe('process text retries', () => {
    const process = (content: string, status: 'streaming' | 'done') => ({
      id: 'process',
      type: 'text' as const,
      process_kind: 'assistant_message',
      content,
      status,
    })
    const history = (
      running: boolean,
      note = running ? 'Checking old' : 'Checking new',
      type: 'text' | 'plan' = 'text'
    ) =>
      projectMobileRuntimeTranscript({
        ...page(''),
        threadId: 'root',
        running,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: running ? 'inProgress' : 'completed',
            items: [
              {
                id: 'process',
                type: 'block',
                block: { ...process(note, running ? 'streaming' : 'done'), type },
              },
              { id: 'text', type: 'assistant_text', content: 'Hello old' },
              ...(!running
                ? [{ id: 'final', type: 'assistant_text' as const, content: 'Answer' }]
                : []),
            ],
          },
        ],
      })
    it.each(['text', 'plan'] as const)(
      'keeps live %s ahead of an older page until reconnect',
      async type => {
        const append = (content_offset: number, content_delta: string) =>
          dispatchTurnEvent('response.block.updated', {
            block_id: 'process',
            updates: { content_offset, content_delta, status: 'streaming' },
          })
        const visible = () => projectAssistantTimeline(state.messages.at(-1)!).blocks
        getTranscript.mockResolvedValue(history(true, 'Check', type))
        await load()
        for (const duringRead of [true, false]) {
          await act(() => append(5, 'ing🙂'))
          await act(async () => {
            state.activate(first, { resubscribing: false })
            const read = state.reloadTranscript(first, 'subscribe')
            if (duringRead) append(9, ' files')
            await read
          })
          if (!duringRead) await act(() => append(9, ' files'))
          expect(visible()).toMatchObject([{ type, content: 'Checking🙂 files' }])
          await act(async () => {
            await state.reloadTranscript(first, 'reconnect')
          })
          expect(visible()).toMatchObject([{ type, content: 'Check' }])
        }
      }
    )

    it('restores the positioned process suffix once a retry differs from its withdrawn text', async () => {
      getTranscript.mockResolvedValueOnce(history(true))
      await load()
      for (const [opening, extra, note] of [
        ['New', '', 'New answer'],
        ['New', ' final', 'New final 🙂answer'],
      ] as const) {
        getTranscript.mockResolvedValueOnce(history(true, note))
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          dispatchTurnEvent('response.output_text.discarded', { item_ids: ['process'] })
          dispatchTurnEvent('response.block.created', { block: process(opening, 'streaming') })
          if (extra)
            dispatchTurnEvent('response.block.updated', {
              block_id: 'process',
              updates: { content_offset: opening.length, content_delta: extra },
            })
          await read
        })
        expect(projectAssistantTimeline(state.messages.at(-1)!).blocks).toMatchObject([
          { id: 'process', content: note },
        ])
        await act(() =>
          dispatchTurnEvent('response.block.updated', {
            block_id: 'process',
            updates: { content_offset: Array.from(note).length, content_delta: '!' },
          })
        )
        expect(projectAssistantTimeline(state.messages.at(-1)!).blocks).toMatchObject([
          { id: 'process', content: note + '!' },
        ])
      }
    })

    it.each(['stream', 'reconnect'])(
      'fills a process gap via %s without losing its suffix',
      async source => {
        getTranscript.mockResolvedValueOnce(history(true, '检查旧内容'))
        await load()
        const update = (content_offset: number, content_delta: string) =>
          dispatchTurnEvent('response.block.updated', {
            block_id: 'process',
            updates: { content_offset, content_delta },
          })
        getTranscript.mockResolvedValueOnce(history(true, '检查'))
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          dispatchTurnEvent('response.output_text.discarded', { item_ids: ['process'] })
          dispatchTurnEvent('response.block.created', { block: process('检查', 'streaming') })
          update(3, '文件')
          dispatchTurnEvent('response.block.updated', {
            block_id: 'process',
            updates: { status: 'streaming' },
          })
          await read
        })
        const blocks = () => projectAssistantTimeline(state.messages.at(-1)!).blocks
        expect(blocks()).toMatchObject([{ content: '检查文件', status: 'streaming' }])
        if (source === 'reconnect') {
          getTranscript.mockResolvedValueOnce(history(true, '检查🙂'))
          await act(async () => {
            await state.reloadTranscript(first, 'reconnect')
          })
        } else {
          await act(() => update(2, '🙂'))
        }
        expect(blocks()).toMatchObject([{ content: '检查🙂文件' }])
        await act(() => {
          update(3, '文件')
          update(5, '完成')
          dispatchTurnEvent('response.block.updated', {
            block_id: 'process',
            updates: { status: 'done' },
          })
        })
        expect(blocks()).toMatchObject([{ content: '检查🙂文件完成', status: 'done' }])
      }
    )

    it('restores the last retry of process text and prose even when their prefixes repeat', async () => {
      getTranscript.mockResolvedValueOnce(history(true))
      await load()
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let read!: Promise<unknown>
      await act(() => {
        read = state.reloadTranscript(first, 'reconnect')
        dispatchTurnEvent('response.output_text.discarded', { item_ids: ['process', 'text'] })
        dispatchTurnEvent('response.block.created', { block: process('Checking', 'streaming') })
        dispatchTurnEvent('response.block.updated', {
          block_id: 'process',
          updates: { content_delta: ' new', content_offset: 8, status: 'done' },
        })
        dispatchTurnEvent('response.output_text.delta', {
          item_id: 'text',
          delta: 'Hello',
          item_offset_chars: 0,
        })
        dispatchTurnEvent('response.output_text.done', { item_id: 'text', text: 'Hello new' })
        dispatchTurnEvent('response.output_text.done', { item_id: 'final', text: 'Answer' })
        dispatchTurnEvent('response.completed', {
          itemId: 'final',
          value: 'Answer',
          valueOrigin: 'final',
        })
      })
      const check = () => {
        const row = state.messages.at(-1)!
        expect(projectAssistantTimeline(row).blocks).toMatchObject([
          { id: 'process', content: 'Checking new', status: 'done' },
        ])
        expect(row).toMatchObject({ content: 'Hello new\n\nAnswer', status: 'completed' })
      }
      check()
      await act(async () => {
        pending.resolve(history(false))
        await read
      })
      check()
    })
  })

  it('recovers only a running page proven to belong to the latest retry', async () => {
    const readRetry = async (pageText: string, attempts: string[][]) => {
      getTranscript.mockResolvedValueOnce(splitPage('replacement', true, pageText))
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        for (const chunks of attempts) {
          dispatchTurnEvent('response.output_text.discarded', { item_ids: ['text'] })
          let offset = 0
          for (const delta of chunks) {
            dispatchTurnEvent('response.output_text.delta', {
              item_id: 'text',
              item_offset_chars: offset,
              delta,
            })
            offset += Array.from(delta).length
          }
        }
        await read
      })
    }
    const reply = () => projectAssistantTimeline(state.messages.at(-1)!).content
    getTranscript.mockResolvedValueOnce(splitPage('replacement', true, 'Old unfinished'))
    await load()
    await readRetry('New 🙂answer', [['New ']])
    expect(reply()).toBe('New 🙂answer')
    await act(() =>
      dispatchTurnEvent('response.output_text.delta', {
        item_id: 'text',
        item_offset_chars: 11,
        delta: '!',
      })
    )
    expect(reply()).toBe('New 🙂answer!')
    await readRetry('New final answer', [
      ['New ', 'draft'],
      ['New ', 'final'],
    ])
    expect(reply()).toBe('New final answer')
    await readRetry('New final answer extended', [['New final']])
    expect(reply()).toBe('New final')
    await readRetry('Other withdrawn', [['Other'], ['Other']])
    expect(reply()).toBe('Other')
  })

  it('replays unpositioned replacement text after a retry reuses a discarded item ID', async () => {
    const current = (content: string) =>
      projectMobileRuntimeTranscript({
        ...page(''),
        messages: [],
        threadId: 'root',
        running: true,
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [{ id: 'item', type: 'assistant_text', content }],
          },
        ],
      })
    getTranscript.mockResolvedValueOnce(current('old text'))
    await load()
    for (const [pageText, replacement] of [
      ['old', 'New 🙂'],
      ['New', 'Again'],
      ['Next text!', 'Next'],
      ['Last text!', 'Last'],
    ] as const) {
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let reconnect!: Promise<unknown>
      await act(() => {
        reconnect = state.reloadTranscript(first, 'reconnect')
        dispatchTurnEvent('response.output_text.discarded', { item_ids: ['item'] })
        dispatchTurnEvent('response.output_text.delta', { item_id: 'item', delta: replacement })
        dispatchTurnEvent('response.output_text.delta', { item_id: 'item', delta: ' text' })
      })
      const expected = replacement + ' text'
      expect(state.messages.at(-1)?.content).toBe(expected)
      await act(async () => {
        pending.resolve(current(pageText))
        await reconnect
      })
      expect(state.messages.at(-1)?.content).toBe(expected)
      await act(() =>
        dispatchTurnEvent('response.output_text.delta', { item_id: 'item', delta: '!' })
      )
      expect(state.messages.at(-1)?.content).toBe(expected + '!')
    }
  })

  it.each(['before', 'during'] as const)(
    'keeps interrupted output discarded when a retry arrives %s a history read',
    async timing => {
      await open()
      const send = (name: string, data: Record<string, unknown>, threadId = 'thread') =>
        act(() =>
          state.dispatchMessages({
            type: 'stream',
            event: { name, payload: { subtaskId: 'turn', threadId, data } },
          })
        )
      await send('response.output_text.delta', { itemId: 'draft', delta: 'Unfinished' })
      await send('response.block.created', {
        block: { id: 'process', type: 'text', content: 'Provisional', status: 'streaming' },
      })
      const initial = state.messages
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let read!: Promise<unknown>
      const start = () =>
        act(() => {
          read = state.reloadTranscript(first)
        })
      if (timing === 'during') await start()
      await send('response.output_text.discarded', { item_ids: ['draft', 'process'] })
      expect(state.messages[0]?.content).toBe('')
      expect(state.messages[0]?.blocks?.length ?? 0).toBe(0)
      expect(initial[0]?.content).toBe('Unfinished')
      if (timing === 'before') await start()
      await send('response.output_text.discarded', { item_ids: ['revision'] }, 'other-thread')
      await act(async () => {
        pending.resolve({
          ...page(''),
          threadId: 'thread',
          running: timing === 'before',
          messages: [
            {
              id: 'prior',
              role: 'assistant',
              subtaskId: 'previous',
              content: 'Keep',
              runtimeItems: [{ id: 'draft', type: 'assistant_text', content: 'Keep' }],
            },
            {
              id: 'runtime-view:turn:assistant',
              role: 'assistant',
              subtaskId: 'turn',
              status: timing === 'during' ? 'completed' : 'streaming',
              content: timing === 'during' ? 'Unfinished\n\nRevised' : 'Revised',
              runtimeItems: [
                ...(timing === 'during'
                  ? [{ id: 'draft', type: 'assistant_text' as const, content: 'Unfinished' }]
                  : []),
                { id: 'revision', type: 'assistant_text', content: 'Revised' },
              ],
            },
          ],
        })
        await read
      })
      expect(state.messages.map(row => row.content)).toEqual(['Keep', 'Revised'])
      expect(state.messages.at(-1)?.runtimeDisplayItems?.map(item => item.id)).toEqual(['revision'])
      const timeline = projectAssistantTimeline(state.messages.at(-1)!)
      expect(timeline.segments).toMatchObject([{ kind: 'content', content: 'Revised' }])
      expect(JSON.stringify(timeline)).not.toContain('Unfinished')
    }
  )

  function dispatchTurnEvent(name: string, data: Record<string, unknown>, threadId = 'root') {
    state.dispatchMessages({
      type: 'stream',
      event: { name, payload: { subtaskId: 'turn', threadId, data } },
    })
  }

  it.each([true, false])(
    'retains only visible items on a split native range, overlap %s',
    async overlap => {
      const shared = {
        id: 'shared',
        position: 3,
        type: 'assistant_text' as const,
        content: 'current',
      }
      const history = (tail: boolean, fillGap = false) =>
        projectMobileRuntimeTranscript({
          ...page('', tail ? 'middle' : null),
          threadId: 'root',
          running: !tail && !fillGap,
          hasMoreBefore: tail,
          messages: [],
          turns: [
            {
              id: 'turn',
              status: tail || fillGap ? 'completed' : 'inProgress',
              items: tail
                ? [
                    ...(overlap ? [shared] : []),
                    { id: 'item520', position: 520, type: 'assistant_text', content: 'last' },
                  ]
                : [
                    {
                      id: 'ask1',
                      position: 1,
                      type: 'user_message',
                      message: { id: 'ask1', role: 'user', content: 'Q', createdAt: 1 },
                    },
                    ...(fillGap
                      ? [shared]
                      : [
                          {
                            id: 'item2',
                            position: 2,
                            type: 'assistant_text' as const,
                            content: 'first',
                          },
                          ...(overlap ? [shared] : []),
                        ]),
                  ],
            },
          ],
        })

      getTranscript.mockResolvedValueOnce(history(false))
      await load()
      await act(() => {
        dispatchTurnEvent('response.output_text.discarded', { item_ids: ['item2'] })
      })
      expect(state.messages.at(-1)?.content).toBe(overlap ? 'current' : '')

      getTranscript.mockResolvedValueOnce(history(true))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(state.beforeCursor).toBe(overlap ? null : 'middle')
      expect(state.messages.at(-1)?.content).toBe(overlap ? 'current\n\nlast' : 'last')
      if (!overlap) {
        getTranscript.mockResolvedValueOnce(history(false, true))
        await act(() => state.loadMoreMessagesBefore())
        expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'middle' })
        expect(state.messages.map(message => message.content)).toEqual(['Q', 'current\n\nlast'])
        expect(state.beforeCursor).toBeNull()
      }
    }
  )

  it('keeps newer process text when replaying a buffered block creation', async () => {
    const block = { id: 'progress', type: 'text', content: 'Check', status: 'streaming' } as const
    const history = (content: string) =>
      projectMobileRuntimeTranscript({
        ...page(''),
        threadId: 'root',
        running: true,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [{ id: block.id, type: 'block', block: { ...block, content } }],
          },
        ],
      })
    const append = (content_delta: string, content_offset?: number) =>
      dispatchTurnEvent('response.block.updated', {
        block_id: block.id,
        updates: {
          content_delta,
          status: 'streaming',
          ...(content_offset != null && { content_offset }),
        },
      })
    await open()
    for (const [reason, content, offset, delta] of [
      ['subscribe', 'Checking', 8, ' files'],
      ['reconnect', 'Checking files', 14, ' now'],
    ] as const) {
      getTranscript.mockResolvedValueOnce(history(content))
      await act(async () => {
        const read = state.reloadTranscript(first, reason)
        dispatchTurnEvent('response.block.created', { block })
        expect(state.readMessages(first)[0]?.blocks).toMatchObject([
          { ...block, content: reason === 'subscribe' ? block.content : content },
        ])
        await read
      })
      const hydrated = state.messages[0]!
      expect(projectAssistantTimeline(hydrated).blocks).toMatchObject([{ ...block, content }])
      await act(() => {
        append(delta, offset)
        append(delta, offset)
      })
      expect(projectAssistantTimeline(state.messages[0]!).blocks).toMatchObject([
        { content: content + delta },
      ])
      expect(projectAssistantTimeline(hydrated).blocks).toMatchObject([{ content }])
    }
    await act(() => append('!'))
    expect(projectAssistantTimeline(state.messages[0]!).blocks).toMatchObject([
      { content: 'Checking files now!' },
    ])
  })

  function nativeChildStream() {
    const agent = {
      id: 'subagent-worker',
      type: 'subagent',
      agent_thread_id: 'worker',
      agent_status: 'running',
      status: 'streaming',
    } as const
    const child = {
      id: 'subagent-worker:reply',
      type: 'text',
      parent_tool_use_id: agent.id,
      content: 'Read',
      status: 'streaming',
    } as const
    const history = (
      running: boolean,
      { threadId = 'root', turn = 'turn', worker = 'worker', text = '', finished = false } = {}
    ) =>
      projectMobileRuntimeTranscript({
        taskId: first.taskId,
        workspacePath: '/work',
        runtime: 'codex',
        threadId,
        running,
        messages: [],
        turns: [
          {
            id: turn,
            status: running ? 'inProgress' : 'completed',
            items: [
              {
                type: 'block',
                id: agent.id,
                block: {
                  ...agent,
                  agent_thread_id: worker,
                  ...(finished && { status: 'done' as const, agent_status: 'done' as const }),
                  children: text ? [{ ...child, content: text }] : [],
                },
              },
            ],
          },
        ],
      })
    const append = (content_delta: string) =>
      dispatchTurnEvent('response.block.updated', {
        block_id: child.id,
        updates: { content_delta, status: 'streaming' },
      })
    const current = () => collectMobileSubagents(state.messages)[0]!
    return { agent, child, history, dispatch: dispatchTurnEvent, append, current }
  }

  it('keeps native child tool output and completion when a settled parent page arrives', async () => {
    const { agent, history, dispatch, current } = nativeChildStream()
    const command = (id: string) => ({
      id,
      tool_use_id: id,
      type: 'tool',
      tool_name: 'bash',
      parent_tool_use_id: agent.id,
      status: 'pending',
      render_payload: { kind: 'command_execution', status: 'inProgress' },
    })
    const start = (id: string) => dispatch('response.block.created', { block: command(id) })
    const output = (id: string, tool_output_delta: string) =>
      dispatch('response.block.updated', {
        block_id: id,
        updates: { status: 'streaming', tool_output_delta },
      })
    const finish = (id: string, tool_output?: string, block = {}, thread = 'root') =>
      dispatch(
        'response.block.updated',
        {
          block_id: id,
          block: {
            ...command(id),
            status: 'done',
            render_payload: { kind: 'command_execution', status: 'completed', exitCode: 0 },
            ...(tool_output && { tool_output }),
            ...block,
          },
          updates: { status: 'done', ...(tool_output && { tool_output }) },
        },
        thread
      )
    getTranscript.mockResolvedValue(history(false))
    await load()
    await act(() => start('first'))
    expect(current().children).toMatchObject([{ id: 'first', status: 'pending' }])
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      finish('first', 'result')
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children).toMatchObject([
        { id: 'first', status: 'done', toolOutput: 'result' },
      ])
      start('second')
      output('second', 'Read')
      start('second')
      output('second', ' files')
      finish('second', 'wrong', {}, 'other-thread')
      finish('second', 'wrong', { parent_tool_use_id: 'other-parent' })
      finish('second', 'wrong', { tool_name: 'web_search' })
      finish('second', 'wrong', { id: 'different' })
      await read
    })
    expect(current().children).toMatchObject([
      { id: 'first', status: 'done', toolOutput: 'result' },
      { id: 'second', status: 'streaming', toolOutput: 'Read files' },
    ])
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      start('first')
      output('first', ' stale')
      finish('first', 'stale')
      finish('second')
      finish('snapshot', 'snapshot only')
      finish('orphan', 'wrong', { parent_tool_use_id: 'unknown' })
      finish('main', 'wrong', { parent_tool_use_id: undefined })
      dispatch('response.block.updated', {
        block_id: agent.id,
        updates: { status: 'done', agent_status: 'done' },
      })
      start('stale')
      finish('late', 'wrong thread', {}, 'other-thread')
      finish('late', 'wrong call', { tool_use_id: 'other-call' })
      dispatch('response.block.updated', {
        block_id: 'late',
        block: { ...command('late'), status: 'done' },
        updates: { parent_tool_use_id: 'other-parent', status: 'done', tool_output: 'wrong agent' },
      })
      finish('late', 'final output')
      finish('late', 'stale')
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children?.at(-1)).toMatchObject({
        id: 'late',
        status: 'done',
        toolOutput: 'final output',
      })
      await read
    })
    expect(current().children).toMatchObject([
      { id: 'first', status: 'done', toolOutput: 'result' },
      { id: 'second', status: 'done', toolOutput: 'Read files' },
      { id: 'snapshot', status: 'done', toolOutput: 'snapshot only' },
      { id: 'late', status: 'done', toolOutput: 'final output' },
    ])
    expect(state.messages).toMatchObject([{ status: 'completed', content: '' }])
    expect(projectAssistantTimeline(state.messages[0]!).blocks).toEqual([])
  })

  it('accepts only final new child text once the agent has finished', async () => {
    const { agent, child, history, dispatch, append, current } = nativeChildStream()
    getTranscript.mockResolvedValue(history(false))
    await load()
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      dispatch('response.block.created', { block: child })
      append(' files')
      dispatch('response.block.created', { block: child })
      dispatch('response.block.updated', {
        block_id: child.id,
        updates: { parent_tool_use_id: 'other', content: 'wrong', status: 'done' },
      })
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children).toMatchObject([
        { id: child.id, content: 'Read files' },
      ])
      dispatch('response.block.created', {
        block: { ...child, id: 'orphan', parent_tool_use_id: 'unknown' },
      })
      dispatch('response.block.created', {
        block: { ...child, id: 'main', parent_tool_use_id: undefined },
      })
      await read
    })
    expect(current().children).toMatchObject([{ id: child.id, content: 'Read files' }])
    expect(state.messages[0]?.blocks?.map(block => block.id)).toEqual([agent.id, child.id])
    const next = { ...child, id: 'subagent-worker:next', type: 'thinking' }
    const final = { ...child, id: 'subagent-worker:final', status: 'done', content: 'Complete' }
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      dispatch('response.block.created', { block: next })
      dispatch('response.block.updated', {
        block_id: next.id,
        updates: { content_delta: ' more', status: 'streaming' },
      })
      dispatch('response.block.created', { block: next })
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children?.[1]).toMatchObject({
        id: next.id,
        content: 'Read more',
      })
      dispatch('response.block.updated', {
        block_id: next.id,
        updates: { content: 'Read more', status: 'done' },
      })
      dispatch('response.block.created', { block: { ...next, status: 'done', content: 'stale' } })
      dispatch('response.block.updated', {
        block_id: agent.id,
        updates: { status: 'done', agent_status: 'done' },
      })
      append(' stale')
      dispatch('response.block.created', { block: { ...next, id: 'subagent-worker:stale' } })
      dispatch('response.block.created', { block: final })
      dispatch('response.block.created', { block: { ...final, content: 'stale' } })
      dispatch('response.block.updated', {
        block_id: next.id,
        updates: { content: 'stale', status: 'done' },
      })
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children).toMatchObject([
        { id: child.id, content: 'Read files' },
        { id: next.id, content: 'Read more', status: 'done' },
        { id: final.id, content: 'Complete', status: 'done' },
      ])
      await read
    })
    expect(current()).toMatchObject({
      status: 'done',
      children: [
        { id: child.id, content: 'Read files' },
        { id: next.id, content: 'Read more', status: 'done' },
        { id: final.id, content: 'Complete', status: 'done' },
      ],
    })
    expect(state.messages).toMatchObject([{ status: 'completed', content: '' }])
    expect(
      projectAssistantTimeline(state.messages[0]!).blocks.map(block => block.id)
    ).not.toContain(next.id)
  })

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    'keeps children in creation order across reconnect (running=%s, historyFirst=%s)',
    async (running, historyFirst) => {
      const { agent, child, history, dispatch, current } = nativeChildStream()
      getTranscript.mockResolvedValueOnce(history(true))
      await load()
      getTranscript.mockResolvedValue(history(running, { finished: true }))
      const create = (id: string, type = 'text') =>
        dispatch('response.block.created', { block: { ...child, id, type } })
      const finish = (block_id: string, content: string, thread = 'root') =>
        dispatch(
          'response.block.updated',
          { block_id, updates: { content, status: 'done' } },
          thread
        )
      const thought = 'subagent-worker:thought'
      const pending = 'subagent-worker:pending'
      const command = {
        id: 'call',
        tool_use_id: 'call',
        parent_tool_use_id: agent.id,
        type: 'tool',
        tool_name: 'bash',
      }
      const existing = { ...command, id: 'earlier', tool_use_id: 'earlier' }
      const output = (block_id: string, tool_output_delta: string) =>
        dispatch('response.block.updated', {
          block_id,
          updates: { status: 'streaming', tool_output_delta },
        })
      const complete = (block: typeof command) =>
        dispatch('response.block.updated', {
          block_id: block.id,
          block: { ...block, status: 'done' },
          updates: { status: 'done' },
        })
      const progress = [
        { id: existing.id, type: 'tool', status: 'streaming', toolOutput: 'Initial Final' },
        { id: thought, type: 'thinking', status: 'streaming', content: 'Read' },
        { id: command.id, type: 'tool', status: 'streaming', toolOutput: 'Read files' },
        { id: child.id, type: 'text', status: 'streaming', content: 'Read' },
      ]
      const result = [
        { id: existing.id, type: 'tool', status: 'done', toolOutput: 'Initial Final' },
        { id: thought, type: 'thinking', status: 'done', content: 'Plan' },
        { id: command.id, type: 'tool', status: 'done', toolOutput: 'Read files' },
        { id: child.id, type: 'text', status: 'done', content: 'Read files' },
      ]
      const finishChildren = () => {
        finish(child.id, 'Read files')
        finish(child.id, 'Stale')
        complete(command)
        complete(existing)
        finish(thought, 'Plan')
      }
      const beforeCompletion = [
        ...(historyFirst ? progress : result),
        { id: pending, type: 'text', status: 'streaming', content: 'Read' },
      ]
      await act(() => {
        dispatch('response.block.created', { block: { ...existing, status: 'pending' } })
        output(existing.id, 'Initial ')
      })
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        create(thought, 'thinking')
        dispatch('response.block.created', { block: { ...command, status: 'pending' } })
        output(command.id, 'Read')
        output(existing.id, 'Final')
        output(command.id, ' files')
        create(child.id)
        if (!historyFirst) finishChildren()
        create(pending)
        finish(pending, 'Wrong thread', 'other-thread')
        finish('subagent-worker:orphan', 'No creation')
        expect(collectMobileSubagents(state.readMessages(first))[0]?.children).toMatchObject(
          beforeCompletion
        )
        await read
      })
      expect(current()).toMatchObject({ status: 'done', children: beforeCompletion })
      expect(mobileSubagentActive(current())).toBe(false)
      await act(() => {
        if (historyFirst) finishChildren()
        finish(pending, 'Finished')
        finish(pending, 'Duplicate')
        output(existing.id, ' stale')
      })
      const completed = [
        ...result,
        { id: pending, type: 'text', status: 'done', content: 'Finished' },
      ]
      expect(current()).toMatchObject({ status: 'done', children: completed })
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(current().children).toMatchObject(completed)
      expect(projectAssistantTimeline(state.messages[0]!).blocks).toEqual([])
    }
  )

  it('recovers native child progress and accepts its completion after the parent settles', async () => {
    const { agent, child, history, dispatch, append, current } = nativeChildStream()
    getTranscript.mockResolvedValue(history(true))
    await load()
    await act(() => {
      dispatch('response.block.created', { block: child })
      append(' files')
      dispatch('response.output_text.delta', { item_id: 'draft', delta: 'Withdrawn' })
    })
    expect(current().children).toMatchObject([{ content: 'Read files' }])
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      append(' now')
      await read
      append('!')
    })
    const resumed = current()
    expect(state.messages).toMatchObject([{ content: '', status: 'streaming' }])
    expect(
      projectAssistantTimeline(state.messages[0]!).blocks.map(block => block.id)
    ).not.toContain(child.id)
    getTranscript.mockResolvedValue(history(false))
    const replay = () =>
      dispatch('response.block.created', { block: { ...agent, status: 'running', children: [] } })
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      dispatch('response.block.created', { block: child })
      append(' NOW')
      dispatch('response.output_text.delta', { item_id: 'draft', delta: 'Stale' })
      await read
    })
    const afterParent = current()
    await act(() => {
      replay()
      replay()
      append('!')
    })
    expect([afterParent, current()]).toMatchObject([
      { children: [{ content: 'Read files now! NOW' }] },
      { children: [{ content: 'Read files now! NOW!' }] },
    ])
    expect(state.messages).toMatchObject([{ status: 'completed', content: '' }])
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      dispatch('response.block.updated', {
        block_id: agent.id,
        updates: { status: 'done', agent_status: 'done' },
      })
      dispatch('response.block.updated', {
        block_id: child.id,
        updates: { content: 'Finished', status: 'done' },
      })
      dispatch('response.block.updated', {
        block_id: child.id,
        updates: { content: 'stale', status: 'done' },
      })
      expect(collectMobileSubagents(state.readMessages(first))[0]?.children).toMatchObject([
        { content: 'Finished', status: 'done' },
      ])
      await read
    })
    const completed = current()
    await act(async () => {
      const read = state.reloadTranscript(first, 'reconnect')
      replay()
      append(' stale')
      await read
    })
    expect([resumed, completed, current()]).toMatchObject([
      { children: [{ content: 'Read files now!' }] },
      { status: 'done', agentStatus: 'done', children: [{ content: 'Finished', status: 'done' }] },
      { status: 'done', agentStatus: 'done', children: [{ content: 'Finished', status: 'done' }] },
    ])
    expect(mobileSubagentActive(current())).toBe(false)
    expect(state.messages).toMatchObject([{ status: 'completed', content: '' }])
    for (const replacement of [{ worker: 'other' }, { threadId: 'new' }, { turn: 'other-turn' }]) {
      getTranscript.mockResolvedValueOnce(history(false, { text: 'Native' }))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(current().children).toMatchObject([{ content: 'Native' }])
      getTranscript.mockResolvedValueOnce(history(false, replacement))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(current().children ?? []).toEqual([])
      expect(mobileSubagentActive(current())).toBe(true)
    }
  })

  it('keeps a terminal snapshot authoritative over buffered events for that same turn', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn', data: { itemId: 'item', delta: 'Half', offset: 0 } },
        },
      })
    })
    await act(async () => {
      pending.resolve({
        ...page(''),
        messages: [
          {
            id: 'runtime-view:turn:assistant',
            role: 'assistant',
            subtaskId: 'turn',
            content: 'Complete',
            status: 'completed',
          },
        ],
      })
      await read
    })
    expect(state.messages).toMatchObject([{ content: 'Complete', status: 'completed' }])
  })

  it.each([3, undefined])(
    'keeps canonical text when opening a conversation with a buffered delta (offset %s)',
    async offset => {
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValue(pending.promise)
      await open()
      let read!: Promise<unknown>
      await act(() => {
        read = state.reloadTranscript(first)
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: { subtaskId: 'turn', data: { itemId: 'item', delta: 'lo', offset } },
          },
        })
      })
      await act(async () => {
        pending.resolve({
          ...page(''),
          messages: [
            {
              id: 'runtime-view:turn:assistant',
              role: 'assistant',
              subtaskId: 'turn',
              content: 'Hello',
              status: 'streaming',
              runtimeItems: [{ id: 'item', type: 'assistant_text', content: 'Hello' }],
            },
          ],
        })
        await read
      })
      expect(state.messages).toMatchObject([
        { content: 'Hello', runtimeDisplayItems: [{ id: 'item', content: 'Hello' }] },
      ])
    }
  )

  it('reconciles unpositioned deltas against the observed text before refreshing', async () => {
    const latest = (content: string): RuntimeTranscriptResponse => ({
      ...page(''),
      running: true,
      messages: [
        {
          id: 'runtime-view:turn:assistant',
          subtaskId: 'turn',
          role: 'assistant',
          status: 'streaming',
          content,
          runtimeItems: [{ id: 'reply', type: 'assistant_text', content }],
        },
      ],
    })
    getTranscript.mockResolvedValueOnce(latest('Hel'))
    await load()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      for (const delta of ['lo', '!']) {
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: { subtaskId: 'turn', data: { itemId: 'reply', delta } },
          },
        })
      }
    })
    await act(async () => {
      pending.resolve(latest('Hello'))
      await read
    })
    expect(state.messages.map(message => message.content)).toEqual(['Hello!'])
  })

  it('keeps a user before its streamed reply when a history read resolves during sending', async () => {
    await open()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'client-user',
        content: 'Question',
        createdAt: 1,
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            subtaskId: 'turn',
            clientUserMessageId: 'client-user',
            data: { itemId: 'text', delta: 'Reply', offset: 0 },
          },
        },
      })
    })
    await act(async () => {
      pending.resolve({
        ...page(''),
        messages: [
          {
            id: 'runtime-view:turn:assistant',
            role: 'assistant',
            subtaskId: 'turn',
            content: 'Reply',
            status: 'streaming',
            runtimeItems: [{ id: 'text', type: 'assistant_text', content: 'Reply' }],
          },
        ],
      })
      await read
    })
    expect(state.messages.map(message => [message.role, message.content])).toEqual([
      ['user', 'Question'],
      ['assistant', 'Reply'],
    ])
    await act(() => state.dispatchMessages({ type: 'user-delivered', id: 'client-user' }))
    expect(state.messages[0]).toMatchObject({
      id: 'client-user',
      subtaskId: 'turn',
      pendingDelivery: false,
    })
  })

  it('loads older pages only on demand, coalesces scrolling, and retains the cursor on reopen', async () => {
    await load()
    expect(getTranscript).toHaveBeenCalledOnce()
    const older = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(older.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.loadMoreMessagesBefore()
      void state.loadMoreMessagesBefore()
    })
    expect(getTranscript).toHaveBeenCalledTimes(2)
    expect(state.loadingMoreMessagesBefore).toBe(true)
    await act(async () => {
      older.resolve(page('older history', 'oldest'))
      await read
    })
    await open(second)
    await open()
    expect(state.messages.map(message => message.content)).toEqual(['older history', 'history'])
    await act(async () => {
      await state.reloadTranscript(first)
    })
    getTranscript.mockResolvedValueOnce(page('oldest history'))
    await act(async () => {
      await state.loadMoreMessagesBefore()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'oldest' })
    expect(state.beforeCursor).toBeNull()
  })

  it.each(['read', 'reconnect', 'revoked'] as const)(
    'scopes a pull queued behind an outstanding %s to the live conversation',
    async mode => {
      await load()
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript
        .mockClear()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(page('fresh'))
      let prior!: Promise<unknown>
      let reconnect: Promise<unknown> | undefined
      let pull!: Promise<void>
      await act(() => {
        prior = state.reloadTranscript(first)
        if (mode !== 'read') reconnect = state.reloadTranscript(first, 'reconnect')
        pull = state.refreshConversation()
      })
      expect(state.refreshingConversation).toBe(true)
      expect(getTranscript).toHaveBeenCalledTimes(1)
      await act(async () => {
        if (mode === 'revoked') {
          const denied = Object.assign(new Error('revoked'), { status: 403 })
          pending.reject(denied)
          await expect(prior).rejects.toBe(denied)
        } else {
          pending.resolve(page('stale'))
          await prior
        }
        await Promise.all([pull, reconnect])
      })
      expect(state.refreshingConversation).toBe(false)
      if (mode === 'revoked') {
        expect(getTranscript).toHaveBeenCalledTimes(1)
        expect(onError).toHaveBeenCalledWith('revoked', first, 'revoked')
        expect(state.messages).toEqual([])
      } else {
        expect(getTranscript).toHaveBeenCalledTimes(2)
        expect(getTranscript).toHaveBeenLastCalledWith(first, { refresh: true })
        expect(state.messages.map(row => row.content)).toEqual(['fresh'])
      }
    }
  )

  it('reads the final page once behind an older in-flight page', async () => {
    await load()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript
      .mockClear()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(page('final'))
    await act(async () => {
      const initial = state.reloadTranscript(first)
      const one = state.reloadTranscript(first, 'terminal')
      const two = state.reloadTranscript(first, 'terminal')
      pending.resolve(page('partial'))
      await Promise.all([initial, one, two])
    })
    expect(getTranscript).toHaveBeenCalledTimes(2)
    expect(state.messages.at(-1)?.content).toBe('final')
  })

  it('coalesces explicit refreshes per address and keeps history and the cursor on failure', async () => {
    await load()
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockClear().mockReturnValueOnce(pending.promise)
    let read!: Promise<void>
    await act(() => {
      read = state.refreshConversation()
      expect(state.refreshConversation()).toBe(read)
    })
    expect(getTranscript).toHaveBeenCalledExactlyOnceWith(first, { refresh: true })
    expect(state.refreshingConversation).toBe(true)
    expect(state.loading).toBe(false)
    await open(second)
    expect(state.refreshingConversation).toBe(false)
    await open()
    expect(state.refreshingConversation).toBe(true)
    await act(async () => {
      pending.reject(new Error('offline'))
      await read
    })
    expect(state.refreshingConversation).toBe(false)
    expect(state.messages[0]?.content).toBe('history')
    expect(state.beforeCursor).toBe('older')
    expect(onError).toHaveBeenCalledWith('offline', first, undefined, expect.any(Function))
    getTranscript.mockResolvedValueOnce(page('updated'))
    await act(async () => {
      await onError.mock.lastCall![3]()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(first, { refresh: true })
    expect(state.messages[0]?.content).toBe('updated')
  })

  it('keeps cached messages through a failed refresh and allows recovery', async () => {
    await load()
    getTranscript.mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      await expect(state.reloadTranscript(first)).rejects.toThrow('offline')
    })
    expect(state.messages[0]?.content).toBe('history')
    expect(state.loading).toBe(false)
    expect(state.historyLoaded).toBe(true)
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(getTranscript).toHaveBeenCalledTimes(3)
  })

  it('distinguishes an initial failed read from successful empty history and retries the same task', async () => {
    await open()
    expect(state.loading).toBe(true)
    expect(state.historyLoaded).toBe(false)
    getTranscript.mockRejectedValueOnce(new Error('timeout'))
    await act(async () => {
      const read = state.reloadTranscript(first)
      const update = (status: string, threadId: string) =>
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'runtime.turn.updated',
            payload: { ...first, subtaskId: 'turn', data: { status, threadId } },
          },
        })
      update('settled', 'old')
      expect(state.readEventScope(first)?.threadId).toBeUndefined()
      update('started', 'current')
      expect(state.readEventScope(first)?.threadId).toBe('current')
      await read.catch(error => state.fail(first, error.message))
    })
    expect(state.loading).toBe(false)
    expect(state.historyLoaded).toBe(false)
    expect(onError).toHaveBeenCalledWith(
      'timeout',
      expect.objectContaining({ taskId: expect.any(String) })
    )
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    expect(state.loading).toBe(true)
    await act(async () => {
      pending.resolve({ ...page(''), messages: [] })
      await read
    })
    expect(state.historyLoaded).toBe(true)
    expect(state.messages).toEqual([])
    expect(state.loading).toBe(false)
    await open(second)
    expect(state.historyLoaded).toBe(false)
    await open(first)
    expect(state.historyLoaded).toBe(true)
    await act(() => state.reset())
    expect(state.historyLoaded).toBe(false)
  })

  it('places retried first-page history before a send acknowledged before its reply', async () => {
    await open()
    getTranscript.mockRejectedValueOnce(new Error('offline'))
    await act(async () => {
      await expect(state.reloadTranscript(first)).rejects.toThrow('offline')
    })
    expect(state.historyLoaded).toBe(false)
    await act(() => {
      state.stageUserMessage({
        type: 'optimistic-user',
        id: 'client',
        content: 'New',
        createdAt: 1,
      })
      state.dispatchMessages({ type: 'user-delivered', id: 'client' })
    })
    expect(state.messages[0]).toMatchObject({ id: 'client', pendingDelivery: false })
    getTranscript.mockResolvedValueOnce({
      ...page('Old'),
      running: false,
      messages: [
        ...page('Old').messages,
        { id: 'old-reply', role: 'assistant', content: 'Earlier' },
      ],
    })
    await act(async () => {
      await state.reloadTranscript(first)
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            subtaskId: 'new-turn',
            clientUserMessageId: 'client',
            data: { delta: 'Answer' },
          },
        },
      })
    })
    expect(state.messages.map(row => row.content)).toEqual(['Old', 'Earlier', 'New', 'Answer'])
    expect(state.messages[2]).toMatchObject({ subtaskId: 'new-turn', pendingDelivery: false })
  })

  it('adopts a disjoint latest page and its cursor so cached history cannot hide a gap', async () => {
    await load()
    getTranscript.mockResolvedValueOnce(page('newest page', 'new-gap'))
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.messages.map(message => message.content)).toEqual(['newest page'])
    getTranscript.mockResolvedValueOnce(page('middle page', 'middle-cursor'))
    await act(async () => {
      await state.loadMoreMessagesBefore()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'new-gap' })
    expect(state.messages.map(message => message.content)).toEqual(['middle page', 'newest page'])
  })

  const splitPage = (
    part: 'older' | 'tail' | 'oldest' | 'suppressed' | 'replacement',
    running = false,
    answer = 'Done',
    threadId = 'root'
  ) => {
    const query = {
      type: 'user_message',
      position: 1,
      id: 'q',
      message: { id: 'q', role: 'user', content: 'Question', createdAt: 1 },
    } as const
    const child = {
      type: 'block',
      position: 2,
      id: 'agent',
      block: {
        id: 'agent',
        type: 'subagent',
        agent_thread_id: 'worker',
        status: 'done',
        createdAt: 2,
      },
    } as const
    const result = { id: 'text', type: 'assistant_text', position: 3, content: answer } as const
    const items = {
      oldest: [query],
      older: [child],
      tail: [result],
      suppressed: [
        { ...query, message: { ...query.message, suppressedUserMessage: true } },
        result,
      ],
      replacement: [result],
    }[part]
    const beforeCursor =
      part === 'tail' || part === 'suppressed' ? 'older' : part === 'older' ? 'oldest' : null
    return projectMobileRuntimeTranscript({
      ...page('', beforeCursor),
      hasMoreBefore: !!beforeCursor,
      threadId,
      messages: [],
      running,
      turns: [{ id: 'turn', status: running ? 'inProgress' : 'completed', items }],
    })
  }

  it('keeps text and tool deltas after prepending an older block page', async () => {
    const history = (tail: boolean) => {
      const id = tail ? 'command' : 'earlier'
      const block = {
        id,
        type: 'tool',
        tool_name: 'bash',
        status: tail ? 'streaming' : 'done',
        tool_output: tail ? 'xyz' : 'old',
      } as const
      const item = { type: 'block', id, position: tail ? 2 : 1, block } as const
      const text = { type: 'assistant_text', id: 'text', position: 3, content: 'hello' } as const
      return projectMobileRuntimeTranscript({
        ...page('', tail ? 'older' : null),
        threadId: 'root',
        running: true,
        hasMoreBefore: tail,
        messages: [],
        turns: [{ id: 'turn', status: 'inProgress', items: tail ? [item, text] : [item] }],
      })
    }
    getTranscript.mockResolvedValueOnce(history(true)).mockResolvedValueOnce(history(false))
    await load()
    await act(() => state.loadMoreMessagesBefore())
    const before = state.messages[0]!
    await act(() => {
      dispatchTurnEvent('response.output_text.delta', {
        item_id: 'text',
        item_offset_chars: 5,
        delta: '!',
      })
      dispatchTurnEvent('response.block.updated', {
        block_id: 'command',
        updates: { status: 'streaming', tool_output_delta: '!' },
      })
    })
    const edited = state.messages[0]!
    expect(edited.runtimeDisplayItems?.at(-1)).toMatchObject({ content: 'hello!' })
    expect(edited.blocks?.[1]).toMatchObject({ toolOutput: 'xyz!' })
    expect(edited.blocks?.map(block => block.type === 'tool' && block.toolOutput)).toEqual([
      'old',
      'xyz!',
    ])
    await act(() => {
      dispatchTurnEvent('response.block.created', {
        block: { id: 'next', type: 'tool', tool_name: 'bash', status: 'pending' },
      })
      dispatchTurnEvent('response.completed', { response: { status: 'completed' } })
    })
    const completed = state.messages[0]!
    expect(completed).toMatchObject({ content: 'hello!', status: 'completed' })
    expect(projectAssistantTimeline(completed).blocks).toMatchObject([
      { id: 'earlier', toolOutput: 'old' },
      { id: 'command', toolOutput: 'xyz!' },
      { id: 'next' },
    ])
    expect(before.runtimeDisplayItems?.at(-1)).toMatchObject({ content: 'hello' })
    expect(before.blocks?.[1]).toMatchObject({ toolOutput: 'xyz' })
  })

  it('prepends independent tool pages without rereading the growing reply', async () => {
    getTranscript.mockResolvedValueOnce(splitPage('tail'))
    await load()
    const prepend = async (position: number, id: string) => {
      const block = { id, type: 'tool', tool_name: 'bash', status: 'done', createdAt: 1 } as const
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...page('', position ? String(position) : null),
          threadId: 'root',
          messages: [],
          hasMoreBefore: !!position,
          turns: [
            { id: 'turn', status: 'inProgress', items: [{ id, position, type: 'block', block }] },
          ],
        })
      )
      await act(() => state.loadMoreMessagesBefore())
    }
    await prepend(2, 'second')
    expect(collectMobileSubagents(state.messages)).toEqual([])
    const before = state.messages[0]!
    const read = vi.fn(() => 'second')
    Object.defineProperty(before.runtimeDisplayItems![0]!, 'id', { configurable: true, get: read })
    Object.defineProperty(before.blocks![0]!, 'id', { configurable: true, get: read })
    await prepend(1, 'first')
    expect(collectMobileSubagents(state.messages)).toEqual([])
    expect(read).not.toHaveBeenCalled()
    expect(state.messages[0]?.runtimeDisplayItems?.map(item => item.id)).toEqual([
      'first',
      'second',
      'text',
    ])
    expect(before.blocks).toHaveLength(1)
    // A duplicate identity at a different position is not an independent page.
    await prepend(0, 'first')
    expect(state.messages).toMatchObject([
      { content: 'Done', status: 'completed', blocks: [{ id: 'first' }, { id: 'second' }] },
    ])
    expect(state.beforeCursor).toBeNull()
  })

  it.each(['same', 'between', 'superseded', 'session'] as const)(
    'attaches only children from the same native history across %s pages',
    async kind => {
      const owner = {
        id: 'transcript-owner',
        position: 1,
        type: 'block' as const,
        block: {
          id: 'worker',
          type: 'subagent' as const,
          agent_thread_id: 'worker-thread',
          createdAt: 1,
          status: 'done' as const,
        },
      }
      const child = {
        id: 'child',
        position: 3,
        type: 'block' as const,
        block: {
          id: 'child',
          type: 'text' as const,
          parent_tool_use_id: 'worker',
          content: 'child record',
          createdAt: 3,
          status: 'done' as const,
        },
      }
      const tail = { id: 'last', position: 4, type: 'assistant_text' as const, content: 'Done' }
      const history = (
        id: string,
        items: (typeof owner | typeof tail | typeof child)[],
        beforeCursor: string | null
      ) =>
        projectMobileRuntimeTranscript({
          ...page('', beforeCursor),
          threadId: 'root',
          hasMoreBefore: !!beforeCursor,
          running: false,
          messages: [],
          supersededTurnIds: kind === 'superseded' && !beforeCursor ? ['next'] : [],
          turns: [
            {
              id,
              status: 'completed',
              sessionOffset: kind === 'session' && id === 'original' ? -1 : 0,
              items,
            },
          ],
        })
      getTranscript.mockResolvedValueOnce(
        history(kind === 'same' ? 'original' : 'next', [child, tail], 'before')
      )
      await load()
      expect(collectMobileSubagents(state.messages)).toEqual([])
      const prior = state.messages
      if (kind === 'between') {
        getTranscript.mockResolvedValueOnce(
          history(
            'middle',
            [{ ...tail, id: 'gap', position: 2, content: 'Other message' }],
            'before-owner'
          )
        )
        await act(() => state.loadMoreMessagesBefore())
      }
      getTranscript.mockResolvedValueOnce(history('original', [owner], null))
      await act(() => state.loadMoreMessagesBefore())
      expect(collectMobileSubagents(state.messages)).toMatchObject([
        { id: 'worker', agentThreadId: 'worker-thread' },
      ])
      expect(collectMobileSubagents(state.messages)[0]?.children ?? []).toMatchObject(
        kind === 'session' || kind === 'superseded'
          ? []
          : [{ id: 'child', content: 'child record' }]
      )
      if (kind === 'between') {
        const snapshot = state.messages
        const changed = { ...child, block: { ...child.block, content: 'updated' } }
        getTranscript.mockResolvedValueOnce(history('next', [changed, tail], 'before'))
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(collectMobileSubagents(state.messages)[0]?.children).toMatchObject([
          { id: 'child', content: 'updated' },
        ])
        expect(collectMobileSubagents(snapshot)[0]?.children).toMatchObject([
          { id: 'child', content: 'child record' },
        ])
      }
      expect(collectMobileSubagents(prior)).toEqual([])
      expect(
        state.messages.flatMap(row => row.blocks ?? []).some(block => block.id === 'child')
      ).toBe(false)
    }
  )

  describe('paged subagent output', () => {
    const output = (id: string, position: number, content = id) => ({
      id,
      position,
      type: 'block' as const,
      block: {
        id,
        type: 'text' as const,
        parent_tool_use_id: 'worker',
        content,
        createdAt: position,
        status: 'done' as const,
      },
    })
    const owner = {
      id: 'worker',
      position: 1,
      type: 'block' as const,
      block: {
        id: 'worker',
        type: 'subagent' as const,
        agent_thread_id: 'worker-thread',
        createdAt: 1,
        status: 'done' as const,
      },
    }
    const turn = (
      id: string,
      position: number,
      item?: typeof owner | ReturnType<typeof output>
    ) => ({
      id,
      status: 'completed',
      items: [
        ...(item ? [item] : []),
        { id: 'reply-' + id, position, type: 'assistant_text' as const, content: id },
      ],
    })
    const read = (
      turns: Parameters<typeof projectMobileRuntimeTranscript>[0]['turns'],
      cursor: string | null,
      supersededTurnIds: string[] = [],
      running = false
    ) =>
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...page('', cursor),
          threadId: 'root',
          hasMoreBefore: !!cursor,
          running,
          messages: [],
          turns,
          supersededTurnIds,
        })
      )
    const children = () =>
      collectMobileSubagents(state.messages)[0]?.children?.map(
        child => child.type === 'text' && child.content
      )

    it('does not restore a withdrawn link when the same read replaces its owner', async () => {
      const parent = turn('A', 2, owner)
      read([parent, turn('B', 4, output('draft', 3))], null)
      await load()
      expect(children()).toEqual(['draft'])
      for (const child of [undefined, output('draft', 3, 'final'), undefined]) {
        read([parent, turn('B', 4, child)], null)
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(children()).toEqual(child ? ['final'] : [])
      }
    })

    it('follows nested ownership across pages and refreshes the inner output alone', async () => {
      const inner = {
        ...owner,
        id: 'inner',
        position: 3,
        block: {
          ...owner.block,
          id: 'inner',
          agent_thread_id: 'inner-thread',
          parent_tool_use_id: 'worker',
        },
      }
      const latest = (value?: string) => {
        const page = turn('C', 5)
        if (value) {
          const item = output('nested', 6, value)
          item.block.parent_tool_use_id = 'inner'
          page.items.push(item)
        }
        read([page], 'before-C')
      }
      latest('initial')
      await load()
      read([turn('B', 4, inner)], 'before-B')
      await act(() => state.loadMoreMessagesBefore())
      read([turn('A', 2, owner)], null)
      await act(() => state.loadMoreMessagesBefore())
      const agents = () => collectMobileSubagents(state.messages)
      expect(agents()).toMatchObject([
        { id: 'worker', children: [{ id: 'inner' }] },
        { id: 'inner', children: [{ content: 'initial' }] },
      ])
      for (const value of ['updated', undefined, 'restored']) {
        latest(value)
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(agents()[1]?.children).toMatchObject(value ? [{ id: 'nested', content: value }] : [])
      }
    })

    it('refreshes mixed embedded and flat children without losing the new output', async () => {
      const inner = {
        ...owner.block,
        id: 'inner',
        agent_thread_id: 'inner-thread',
      }
      const middle = {
        ...owner,
        id: 'middle',
        position: 3,
        block: {
          ...owner.block,
          id: 'middle',
          agent_thread_id: 'middle-thread',
          parent_tool_use_id: 'worker',
          children: [inner],
        },
      }
      const start = turn('A', 2, owner)
      const tail = (value?: string) => {
        const page = turn('C', 5)
        page.items.push(output('direct', 6, value ?? 'unchanged'))
        if (value) {
          const item = output('nested', 7, value)
          item.block.parent_tool_use_id = 'inner'
          page.items.push(item)
        }
        return page
      }
      const current = () =>
        collectMobileSubagents(state.messages).find(agent => agent.id === 'inner')?.children
      read([{ ...start, items: [...start.items, middle] }, tail('initial')], 'before-A')
      await load()
      expect(current()).toMatchObject([{ id: 'nested', content: 'initial' }])
      for (const value of ['changed', undefined, 'restored', undefined]) {
        read([tail(value)], 'before-C')
        await act(async () => {
          await state.reloadTranscript(first, value ? 'refresh' : 'reconnect')
        })
        expect(current()).toMatchObject(value ? [{ id: 'nested', content: value }] : [])
      }
    })

    it.each([false, true])(
      'drops a rolled-back child turn without a supersession marker (paged=%s)',
      async paged => {
        const a = turn('A', 2, owner)
        const m = turn('M', 3)
        const b = turn('B', 5, output('draft', 4))
        const d = turn('D', 6)
        const latest = (end: typeof b, running = false) =>
          read(paged ? [m, end] : [a, m, end], paged ? 'before-M' : null, [], running)
        latest(b)
        await load()
        if (paged) {
          read([a], null)
          await act(() => state.loadMoreMessagesBefore())
        }
        expect(children()).toEqual(['draft'])
        for (const reason of ['reconnect', 'refresh'] as const) {
          latest({ ...d, status: 'inProgress' }, true)
          await act(async () => {
            await state.reloadTranscript(first, reason)
          })
          expect(state.messages.some(row => row.content === 'B')).toBe(true)
          expect(children()).toEqual(['draft'])
        }
        for (let i = 0; i < 2; i++) {
          latest(d)
          await act(async () => {
            await state.reloadTranscript(first, 'reconnect')
          })
          expect(state.messages.map(row => row.content)).toEqual(['A', 'M', 'D'])
          expect(children()).toEqual([])
        }
      }
    )

    it.each(['same page', 'before', 'after'])(
      'orders omitted output with its native siblings when the owner loads %s',
      async timing => {
        const a = turn('A', 2, owner)
        const m = turn('M', 4, output('m', 3))
        const b = turn('B', 6, output('b', 5))
        const cursor = timing === 'same page' ? null : 'before-M'
        const loadOwner = async () => {
          read([a], null)
          await act(() => state.loadMoreMessagesBefore())
        }
        read(cursor ? [m, b] : [a, m, b], cursor)
        await load()
        if (timing === 'before') await loadOwner()
        for (const reason of ['reconnect', 'refresh'] as const) {
          const d = { ...turn('D', 7), status: 'inProgress' }
          const updated = turn('M', 4, output('m', 3, reason))
          read(cursor ? [updated, d] : [a, updated, d], cursor, [], true)
          await act(async () => {
            await state.reloadTranscript(first, reason)
          })
          if (timing === 'after' && reason === 'reconnect') await loadOwner()
          expect(children()).toEqual([reason, 'b'])
        }
      }
    )

    it.each(['complete', 'before', 'after'])(
      'keeps the replacement question actionable (history=%s)',
      async history => {
        const paged = history !== 'complete'
        const prompt = (id: string, position: number) => ({
          id: 'u-' + id,
          type: 'user_message' as const,
          position,
          message: {
            id: 'wire-' + id,
            role: 'user' as const,
            clientUserMessageId: 'client-' + id,
            content: 'question-' + id,
          },
        })
        const a = turn('A', 3)
        const b = turn('B', 6, { ...owner, position: 5 })
        const start = { ...a, items: [prompt('A', 1), ...a.items] }
        const cursor = paged ? 'prior' : null
        const send = (name: string, data: Record<string, unknown>, threadId = 'root') =>
          state.dispatchMessages({
            type: 'stream',
            event: { name, payload: { ...first, threadId, subtaskId: 'B', data } },
          })
        read(
          [
            start,
            {
              ...b,
              status: paged ? 'completed' : 'inProgress',
              items: [prompt('B', 4), ...b.items],
            },
          ],
          cursor,
          [],
          !paged
        )
        await load()
        if (!paged) {
          expect(state.messages.at(-1)?.status).toBe('streaming')
          await act(() => send('response.completed', {}))
          expect(state.messages.at(-1)?.status).toBe('completed')
        }
        const readPreviousSegment = async () => {
          read(
            [
              {
                id: 'B',
                status: 'completed',
                sessionOffset: -1,
                items: [{ id: 'old-b', type: 'assistant_text', content: 'previous', position: 0 }],
              },
            ],
            null
          )
          await act(() => state.loadMoreMessagesBefore())
        }
        if (history === 'before') await readPreviousSegment()
        expect(collectMobileSubagents(state.messages)).toHaveLength(1)
        if (paged) {
          read([start], cursor, [], true)
          await act(async () => {
            await state.reloadTranscript(first, 'refresh')
          })
          expect(collectMobileSubagents(state.messages)).toHaveLength(1)
        }
        for (let i = 0; i < 2; i++) {
          read(
            [
              start,
              ...(i === 1 ? [b] : []),
              {
                id: 'D',
                status: 'inProgress',
                items: [
                  prompt('D', 4),
                  {
                    id: 'question',
                    type: 'block',
                    position: 5,
                    block: {
                      id: 'question',
                      type: 'tool',
                      tool_name: 'request_user_input',
                      status: 'pending',
                      render_payload: {
                        kind: 'request_user_input',
                        requestId: 0,
                        interactionScope: 'turn',
                        questions: [{ id: 'choice', question: 'Choose' }],
                      },
                    },
                  },
                ],
              },
            ],
            cursor,
            [],
            true
          )
          await act(async () => {
            await state.reloadTranscript(first, 'reconnect')
          })
          await act(() => {
            send('response.output_text.delta', { item_id: 'reply-B', delta: 'Stale' })
            send('response.completed', {})
          })
          if (history === 'after' && i === 0) await readPreviousSegment()
          expect(pendingMobileUserInput(state.readMessages(first)).size).toBe(1)
          expect(state.messages.map(row => row.content)).toEqual([
            ...(paged ? ['previous'] : []),
            'question-A',
            'A',
            'question-D',
            '',
          ])
          expect(collectMobileSubagents(state.messages)).toEqual([])
        }
        const task = {
          taskId: first.taskId,
          threadId: 'next',
          runtimeHandle: { threadId: 'next', conversationSessions: [{ threadId: 'root' }] },
        }
        await act(() => {
          send('response.created', { task }, 'next')
          send('response.output_text.delta', { item_id: 'reply-B', delta: 'New segment' }, 'next')
        })
        expect(liveMessages(state.messages).map(row => row.content)).toEqual(['New segment'])
      }
    )

    it.each(['absent', 'earlier', 'delivered'])(
      'separates matching question IDs across native segments (archived answer=%s)',
      async archived => {
        const question = (sessionOffset: number) => {
          const time = 1_700_000_000_000 + sessionOffset * 500000
          const old = !!sessionOffset
          const item = {
            id: 'item',
            type: 'block' as const,
            block: {
              id: 'item',
              type: 'tool' as const,
              tool_name: 'request_user_input',
              status: 'done' as const,
              timestamp: time,
              render_payload: {
                kind: 'request_user_input',
                itemId: 'item',
                interactionScope: 'turn',
                delivery: 'async',
                questions: [
                  { id: 'question', question: old ? 'Previous question' : 'Current question' },
                ],
              },
            },
          }
          const reply = {
            id: 'reply',
            type: 'user_message' as const,
            message: {
              id: 'reply',
              content: 'old answer',
              createdAt: time + (archived === 'earlier' ? -5000 : 500),
              role: 'user' as const,
              questionReplies: [
                {
                  questionItemId: 'item',
                  interactionScope: 'turn',
                  questionId: 'question',
                  answer: 'old answer',
                },
              ],
            },
          }
          read(
            [
              { id: 'turn', sessionOffset, status: 'done', items: [item] },
              ...(old && archived !== 'absent'
                ? [{ id: 'reply', sessionOffset, status: 'done', items: [reply] }]
                : []),
            ],
            old ? null : 'older'
          )
        }
        const pending = () =>
          Array.from(pendingMobileUserInput(state.readMessages(first)).values()).map(
            input => input.questions?.[0]?.question
          )
        const answers = () =>
          state.messages.flatMap(row =>
            (row.blocks ?? []).flatMap(block =>
              block.type === 'tool' && isRequestUserInputBlock(block)
                ? [block.renderPayload.response?.answers.question?.answers[0]]
                : []
            )
          )
        question(0)
        await load()
        expect(pending()).toEqual(['Current question'])
        question(-1)
        await act(() => state.loadMoreMessagesBefore())
        expect(pending()).toEqual(['Current question'])
        const prior = archived === 'delivered' ? 'old answer' : undefined
        expect(answers()).toEqual([prior, undefined])
        await act(() =>
          state.dispatchMessages({
            type: 'user-input-response',
            response: {
              itemId: 'item',
              interactionScope: 'turn',
              answers: { question: { answers: ['new answer'] } },
            },
          })
        )
        expect(answers()).toEqual([prior, 'new answer'])
        question(0)
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(answers()).toEqual([prior, 'new answer'])
        expect(pending()).toEqual([])
      }
    )

    it('keeps local output before a later child-only page through reconnects', async () => {
      const childOnly = (value: string) => ({
        ...turn('C', 6),
        items: [output('second', 5, value)],
      })
      read([childOnly('two')], 'before-C')
      await load()
      expect(state.messages).toHaveLength(0)
      read([turn('A', 2, owner), turn('B', 4, output('first', 3))], null)
      await act(() => state.loadMoreMessagesBefore())
      expect(children()).toEqual(['first', 'two'])
      for (const value of ['two', 'revised']) {
        read([childOnly(value)], 'before-C')
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(state.beforeCursor).toBeNull()
        expect(children()).toEqual(['first', value])
      }
    })

    it.each(['before', 'after'])(
      'replaces a split child turn with the owner loaded %s refresh',
      async when => {
        const readOwner = async () => {
          read([turn('A', 2, owner)], null)
          await act(() => state.loadMoreMessagesBefore())
        }
        const b = turn('B', 5)
        read([b], 'before-reply')
        await load()
        read([{ ...b, items: [output('first', 3), output('second', 4)] }], 'before-B')
        await act(() => state.loadMoreMessagesBefore())
        if (when === 'before') {
          await readOwner()
          expect(children()).toEqual(['first', 'second'])
        }
        for (let i = 0; i < 2; i++) {
          read([turn('B', 5, output('first', 3, 'revised'))], 'before-B')
          await act(async () => {
            await state.reloadTranscript(first, 'reconnect')
          })
          if (i === 0 && when === 'after') await readOwner()
          expect(children()).toEqual(['revised'])
        }
      }
    )

    it.each(['refresh', 'reconnect'] as const)(
      'retains child order when the latest page advances before loading the owner on %s',
      async reason => {
        const c = turn('C', 6, output('third', 5))
        const d = turn('D', 8, output('fourth', 7))
        const e = turn('E', 10, output('fifth', 9))
        read([c, d, e], 'before-C')
        await load()
        read([turn('B', 4, output('second', 3))], 'before-B')
        await act(() => state.loadMoreMessagesBefore())
        const f = turn('F', 11)
        const changed = turn('D', 8, output('fourth', 7, 'updated'))
        for (const turns of [
          [changed, e, f],
          [changed, e, f],
          [e, f, turn('G', 12)],
        ]) {
          read(turns, 'before-' + turns[0]!.id)
          await act(async () => {
            await state.reloadTranscript(first, reason)
          })
          expect(state.beforeCursor).toBe('before-B')
        }
        read([turn('A', 2, owner)], null, reason === 'reconnect' ? ['C'] : [])
        await act(() => state.loadMoreMessagesBefore())
        expect(children()).toEqual(
          reason === 'reconnect'
            ? ['second', 'updated', 'fifth']
            : ['second', 'third', 'updated', 'fifth']
        )
      }
    )
  })

  it('combines file edits from older pages with the final answer', async () => {
    getTranscript.mockResolvedValueOnce(splitPage('tail'))
    await load()
    for (const position of [2, 1]) {
      const id = 'edit' + position
      const edit = {
        version: 1 as const,
        status: 'active' as const,
        artifact_id: id,
        device_id: first.deviceId,
        workspace_path: '/work',
        file_count: 1,
        additions: 1,
        deletions: 0,
        files: [
          {
            path: id + '.txt',
            change_type: 'created' as const,
            additions: 1,
            deletions: 0,
            binary: false,
          },
        ],
      }
      const block = {
        id,
        type: 'file_changes' as const,
        file_changes: edit,
        status: 'done' as const,
      }
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...page('', position === 2 ? 'last-changes' : null),
          threadId: 'root',
          messages: [],
          running: false,
          hasMoreBefore: position === 2,
          turns: [
            {
              id: 'turn',
              status: 'completed',
              items: [{ id, position, type: 'block', block }],
            },
          ],
        })
      )
      await act(() => state.loadMoreMessagesBefore())
      if (position === 2)
        expect(state.messages[0]?.fileChanges?.source).toMatchObject({ artifact_id: id })
    }
    expect(state.messages).toMatchObject([
      {
        content: 'Done',
        status: 'completed',
        fileChanges: {
          fileCount: 2,
          additions: 2,
          files: [{ path: 'edit1.txt' }, { path: 'edit2.txt' }],
        },
      },
    ])
  })

  it('joins split native turns across two older pages and overlapping refreshes', async () => {
    const tail = splitPage('tail')
    getTranscript.mockResolvedValueOnce(tail)
    await load()
    const firstView = state.messages
    const children = () => collectMobileSubagents(state.messages).map(agent => agent.agentThreadId)
    for (const part of ['older', 'oldest'] as const) {
      expect(state.beforeCursor).toBe(part)
      getTranscript.mockResolvedValueOnce(splitPage(part))
      await act(() => state.loadMoreMessagesBefore())
      expect(children()).toEqual(['worker'])
      const expected = part === 'older' ? ['Done'] : ['Question', 'Done']
      expect(state.messages.map(row => row.content)).toEqual(expected)
      getTranscript.mockResolvedValueOnce(tail)
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(state.messages.map(row => row.content)).toEqual(expected)
      expect(children()).toEqual(['worker'])
    }
    expect(state.beforeCursor).toBeNull()
    expect(collectMobileSubagents(firstView)).toEqual([])
    getTranscript.mockResolvedValueOnce(splitPage('suppressed', false, 'Corrected'))
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.messages.map(row => row.content)).toEqual(['Corrected'])
    expect(children()).toEqual([])
  })

  it.each(['live', 'finish', 'discard', 'withdraw'])(
    'preserves %s changes while a split turn loads',
    async mode => {
      getTranscript.mockResolvedValueOnce(splitPage('tail', true))
      await load()
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let read!: Promise<void>
      await act(() => {
        read = state.loadMoreMessagesBefore()
      })
      if (mode === 'withdraw') {
        getTranscript.mockResolvedValueOnce(splitPage('replacement', false, 'Corrected'))
        await act(async () => {
          await state.reloadTranscript(first)
        })
      } else {
        await act(() => {
          dispatchTurnEvent('response.output_text.delta', {
            item_id: 'text',
            delta: '!',
            item_offset_chars: 4,
          })
          if (mode === 'finish')
            dispatchTurnEvent('response.completed', {
              response: { status: 'completed', output_text: 'Done!' },
            })
          if (mode === 'discard')
            dispatchTurnEvent('response.output_text.discarded', { item_ids: ['text'] })
        })
      }
      const before = state.messages.at(-1)!
      expect(before.content).toBe(
        mode === 'withdraw' ? 'Corrected' : mode === 'discard' ? '' : 'Done!'
      )
      await act(async () => {
        pending.resolve(splitPage('older', true))
        await read
      })
      expect(state.messages).toMatchObject([{ content: before.content, status: before.status }])
      expect(collectMobileSubagents(state.messages)).toHaveLength(mode === 'withdraw' ? 0 : 1)
      expect(state.beforeCursor).toBe(mode === 'withdraw' ? null : 'oldest')
      getTranscript.mockResolvedValueOnce(splitPage('tail', true, 'Fresh', 'next'))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(collectMobileSubagents(state.messages)).toEqual([])
      expect(state.messages.map(row => row.content)).toEqual(['Fresh'])
    }
  )

  async function sendBeforeReconnect(delivery: 'queued' | 'direct' | 'late') {
    getTranscript.mockResolvedValueOnce({ ...page('Earlier'), threadId: 'root', running: false })
    await load()
    if (delivery === 'direct') {
      await act(() => {
        state.stageUserMessage({
          type: 'optimistic-user',
          id: 'ask',
          content: 'Question',
          createdAt: 1,
        })
        state.dispatchMessages({ type: 'user-delivered', id: 'ask' })
      })
      return
    }
    const acknowledgement = deferred<{ accepted: boolean; taskId: string }>()
    const queue = new FollowUpQueue(
      {
        api: { sendMessage: vi.fn().mockReturnValue(acknowledgement.promise), guideTask: vi.fn() },
        lifecycle: new RuntimeTaskLifecycleProjection(),
        publish: vi.fn(),
        captureReceipt: state.captureReceipt,
      },
      new FollowUpRegistry(),
      first
    )
    queue.observe(false, undefined, true)
    await act(async () => {
      await queue.submit(
        'queue',
        pendingMessage('ask', 'Question', [], { modelName: 'model', options: {} })
      )
    })
    const accept = async () => {
      await act(async () => {
        acknowledgement.resolve({ accepted: true, taskId: first.taskId })
        await acknowledgement.promise
      })
      expect(queue.getSnapshot()).toEqual([])
    }
    if (delivery === 'late') return accept
    await accept()
  }

  it.each([
    ['queued', 'inProgress'],
    ['queued', 'completed'],
    ['queued', 'failed'],
    ['direct', 'completed'],
    ['late', 'completed'],
  ] as const)('retains an accepted %s prompt across a split %s reply', async (delivery, status) => {
    const accept = await sendBeforeReconnect(delivery)
    const delayed = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(delayed.promise)
    let request!: Promise<unknown>
    await act(() => {
      request = state.reloadTranscript(first, 'reconnect')
    })
    const emit = (name: string, data: Record<string, unknown>) =>
      act(() =>
        state.dispatchMessages({
          type: 'stream',
          event: {
            name,
            payload: {
              ...first,
              threadId: 'root',
              subtaskId: 'turn',
              clientUserMessageId: 'ask',
              data,
            },
          },
        })
      )
    const append = (delta: string, offset: number) =>
      emit('response.output_text.delta', { item_id: 'text', delta, item_offset_chars: offset })
    const running = status === 'inProgress'
    await append('!', 4)
    if (delivery !== 'late') expect(state.messages.at(-2)?.content).toBe('Question')
    if (!running)
      await emit('response.' + status, { response: { status, output_text: 'Earlier output' } })
    const tail = projectMobileRuntimeTranscript({
      ...page('', 'older'),
      threadId: 'root',
      running,
      hasMoreBefore: true,
      messages: [],
      turns: [
        {
          id: 'turn',
          status,
          items: [
            {
              id: 'text',
              type: 'assistant_text',
              position: 3,
              content: running ? 'Done' : 'Done!',
            },
          ],
        },
      ],
    })
    await act(async () => {
      delayed.resolve(tail)
      await request
    })
    await accept?.()
    expect(state.messages).toMatchObject([
      { role: 'user', content: 'Question', subtaskId: 'turn' },
      {
        role: 'assistant',
        content: 'Done!',
        runtimeClientUserMessageId: 'ask',
        status: running ? 'streaming' : status,
      },
    ])
    if (running) {
      await append('?', 5)
      expect(state.messages.map(row => row.content)).toEqual(['Question', 'Done!?'])
    } else {
      getTranscript.mockResolvedValueOnce(tail)
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
      })
      expect(state.messages.map(row => row.content)).toEqual(['Question', 'Done!'])
    }
  })

  it.each([
    'after refresh',
    'before receipt',
    'older page',
    'before guidance',
    'late receipt after guidance',
  ] as const)(
    'keeps a blocking question actionable when the opening prompt is identified by %s',
    async timing => {
      const accept = await sendBeforeReconnect(timing === 'after refresh' ? 'queued' : 'late')
      const guidance = {
        id: 'guide',
        type: 'user_message',
        position: 2,
        message: { id: 'guide', role: 'user', content: 'Continue', runtimeGuidance: true },
      } as const
      const guided = timing !== 'after refresh'
      const identify = () =>
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.created',
            payload: {
              ...first,
              threadId: 'root',
              subtaskId: 'turn',
              clientUserMessageId: 'ask',
              data: {},
            },
          },
        })
      const beforeGuide = timing === 'before guidance' || timing === 'late receipt after guidance'
      if (beforeGuide) {
        await act(identify)
        await streamText('Before')
        await act(() =>
          state.dispatchMessages({
            type: 'stream',
            event: {
              name: 'response.guidance.applied',
              payload: {
                ...first,
                subtaskId: 'turn',
                clientUserMessageId: 'ask',
                data: {
                  clientGuidanceId: 'guide',
                  guidanceId: 'g',
                  message: 'Continue',
                  appliedAtMs: 1,
                },
              },
            },
          })
        )
        if (timing === 'before guidance') await accept?.()
      }
      const tail = projectMobileRuntimeTranscript({
        ...page('', 'older'),
        threadId: 'root',
        running: true,
        hasMoreBefore: true,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [
              ...(guided ? [guidance] : []),
              {
                id: 'question',
                type: 'block',
                position: 3,
                block: {
                  id: 'question',
                  type: 'tool',
                  tool_name: 'request_user_input',
                  status: 'pending',
                  render_payload: {
                    kind: 'request_user_input',
                    requestId: 0,
                    interactionScope: 'turn',
                    questions: [{ id: 'choice', question: 'Choose' }],
                  },
                },
              },
            ],
          },
        ],
      })
      for (let i = 0; i < 2; i++) {
        getTranscript.mockResolvedValueOnce(tail)
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          if (i === 0 && timing === 'before receipt') identify()
          await read
        })
        if (i === 0 && timing !== 'before guidance') await accept?.()
        if (beforeGuide) {
          expect(state.messages.map(row => row.content)).toEqual(['Question', 'Continue', ''])
          expect(state.messages.at(-1)?.runtimeClientUserMessageId).toBe('ask')
        }
        expect(pendingMobileUserInput(state.readMessages(first)).size).toBe(1)
      }
      if (!guided) await act(identify)
      if (timing !== 'older page')
        expect(state.messages[0]).toMatchObject({ id: 'ask', subtaskId: 'turn' })
      else expect(state.messages.find(row => row.id === 'ask')?.subtaskId).toBeUndefined()
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...page(''),
          threadId: 'root',
          running: true,
          hasMoreBefore: false,
          messages: [],
          turns: [
            {
              id: 'turn',
              status: 'inProgress',
              items: [
                {
                  type: 'user_message',
                  id: 'opening',
                  position: 0,
                  message: {
                    id: 'wire',
                    role: 'user',
                    clientUserMessageId: 'ask',
                    content: 'Question',
                  },
                },
                ...(guided
                  ? [
                      {
                        id: 'earlier',
                        type: 'assistant_text' as const,
                        position: 1,
                        content: 'Before',
                      },
                    ]
                  : []),
              ],
            },
          ],
        })
      )
      await act(() => state.loadMoreMessagesBefore())
      expect(state.messages.map(row => row.content)).toEqual(
        guided ? ['Question', 'Before', 'Continue', ''] : ['Question', '']
      )
      expect(pendingMobileUserInput(state.readMessages(first)).size).toBe(1)
    }
  )

  it('keeps an accepted opening question before guidance from an older page', async () => {
    getTranscript.mockResolvedValueOnce(splitPage('tail', true))
    await load()
    const receive = state.captureReceipt(first)
    const payload = { threadId: 'root', subtaskId: 'turn', clientUserMessageId: 'ask' }
    await act(() => {
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { ...payload, data: { item_id: 'text', item_offset_chars: 4, delta: '!' } },
        },
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.completed',
          payload: {
            ...payload,
            data: { response: { status: 'completed', output_text: 'Done!' } },
          },
        },
      })
    })
    getTranscript.mockResolvedValueOnce(splitPage('tail', false, 'Done!'))
    await act(async () => {
      await state.reloadTranscript(first)
    })
    const question: ChatMessage = {
      id: 'ask',
      role: 'user',
      content: 'Question',
      status: 'completed',
      createdAt: 1,
      attachments: [
        {
          id: 1,
          filename: 'spec.png',
          mime_type: 'image/png',
          file_size: 12,
          status: 'ready',
          file_extension: '.png',
          created_at: '2026-01-01T00:00:00Z',
        },
      ],
    }
    await act(() => {
      expect(receive({ type: 'follow-up', message: question })).toBe(true)
    })
    const before = state.messages
    expect(before.map(row => row.content)).toEqual(['Question', 'Done!'])
    getTranscript.mockResolvedValueOnce(
      projectMobileRuntimeTranscript({
        ...page(''),
        threadId: 'root',
        running: false,
        hasMoreBefore: false,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'completed',
            items: [
              {
                id: 'opening',
                position: 0,
                type: 'user_message',
                message: {
                  id: 'provider',
                  clientUserMessageId: 'ask',
                  role: 'user',
                  content: 'Old',
                },
              },
              { id: 'draft', position: 1, type: 'assistant_text', content: 'Before' },
              {
                id: 'steer',
                position: 2,
                type: 'user_message',
                message: { id: 'guide', role: 'user', content: 'Steer', runtimeGuidance: true },
              },
            ],
          },
        ],
      })
    )
    await act(() => state.loadMoreMessagesBefore())
    expect(state.messages).toMatchObject([
      { ...question, runtimeItemId: 'opening', subtaskId: 'turn', turnId: 'turn' },
      { role: 'assistant', content: 'Before', runtimeGuidanceSplitBefore: true },
      { id: 'guide', role: 'user', content: 'Steer', runtimeGuidance: true },
      { role: 'assistant', content: 'Done!', runtimeGuidanceContinuation: true },
    ])
    const joined = state.messages
    await act(() => {
      expect(receive({ type: 'follow-up', message: question })).toBe(true)
    })
    expect(state.messages).toBe(joined)
    expect(before.map(row => row.content)).toEqual(['Question', 'Done!'])
  })

  it.each(['latest', 'older'])('drops a superseded child on a partial %s page', async source => {
    const { agent, child, current } = nativeChildStream()
    const tail = {
      id: 'tail',
      status: 'completed',
      items: [{ id: 'last', type: 'assistant_text' as const, content: 'Last' }],
    }
    const history = (partial: boolean, supersededTurnIds: string[] = []) =>
      projectMobileRuntimeTranscript({
        ...page('', partial ? 'before' : null),
        threadId: 'root',
        running: false,
        hasMoreBefore: partial,
        messages: [],
        supersededTurnIds,
        turns: partial
          ? [tail]
          : [
              {
                id: 'spawn',
                status: 'completed',
                items: [
                  { id: agent.id, type: 'block', block: agent },
                  { id: 'local', type: 'block', block: { ...child, id: 'local', content: 'Keep' } },
                ],
              },
              {
                id: 'follow-up',
                status: 'completed',
                items: [
                  { id: child.id, type: 'block', block: child },
                  { id: 'reply', type: 'assistant_text', content: 'Follow-up' },
                ],
              },
              tail,
            ],
      })
    getTranscript.mockResolvedValueOnce({
      ...history(false),
      hasMoreBefore: true,
      beforeCursor: 'older',
    })
    await load()
    const snapshot = state.messages
    const before = [{ content: 'Keep' }, { content: 'Read' }]
    expect(current().children).toMatchObject(before)
    if (source === 'older') {
      getTranscript.mockResolvedValueOnce({
        ...page(''),
        messages: [],
        threadId: 'root',
        supersededTurnIds: ['follow-up'],
      })
      await act(() => state.loadMoreMessagesBefore())
      expect(state.beforeCursor).toBeNull()
    } else {
      for (const [step, removed] of [[], ['follow-up'], []].entries()) {
        getTranscript.mockResolvedValueOnce(history(true, removed))
        await act(async () => {
          await state.reloadTranscript(first, 'reconnect')
        })
        expect(current().children).toMatchObject(step ? [{ content: 'Keep' }] : before)
      }
    }
    expect(current().children).toMatchObject([{ content: 'Keep' }])
    expect(state.messages.map(row => row.subtaskId)).toEqual(['spawn', 'tail'])
    expect(collectMobileSubagents(snapshot)[0]?.children).toMatchObject(before)
  })

  it('ignores an unscoped wait receipt during a thread switch with identical turn IDs', async () => {
    const { agent, current } = nativeChildStream()
    const history = (threadId: string) =>
      projectMobileRuntimeTranscript({
        ...page(''),
        threadId,
        running: true,
        messages: [],
        turns: [
          {
            id: 'spawn',
            status: 'completed',
            items: [{ id: agent.id, type: 'block', block: agent }],
          },
          {
            id: 'wait',
            status: 'inProgress',
            items: [{ id: 'reply', type: 'assistant_text', content: 'Waiting' }],
          },
        ],
      })
    getTranscript.mockResolvedValueOnce(history('original'))
    await load()
    for (const switched of [true, false]) {
      getTranscript.mockResolvedValueOnce(history('replacement'))
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.block.updated',
            payload: {
              taskId: first.taskId,
              subtaskId: 'wait',
              data: { block_id: agent.id, updates: { status: 'done', agent_status: 'done' } },
            },
          },
        })
        await read
      })
      expect(mobileSubagentActive(current())).toBe(switched)
    }
  })

  it('uses the native cursor when only a live reply overlaps a split latest page', async () => {
    const prior = projectMobileRuntimeTranscript({
      ...page(''),
      messages: [],
      threadId: 'root',
      hasMoreBefore: false,
      running: false,
      turns: [
        {
          id: 'prior',
          status: 'completed',
          items: [{ id: 'previous', type: 'assistant_text', content: 'Previous' }],
        },
      ],
    })
    getTranscript.mockResolvedValueOnce(prior)
    await load()
    expect(state.beforeCursor).toBeNull()
    await streamText('Done')
    const append = (delta: string, offset: number) =>
      act(() =>
        dispatchTurnEvent('response.output_text.delta', {
          item_id: 'text',
          delta,
          item_offset_chars: offset,
        })
      )
    await append('!', 4)
    expect(state.messages.map(row => row.content)).toEqual(['Previous', 'Done!'])
    getTranscript.mockResolvedValueOnce(splitPage('tail', true))
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.beforeCursor).toBe('older')
    expect(state.messages.at(-1)?.content).toBe('Done!')
    await append('?', 5)
    for (const part of ['older', 'oldest'] as const) {
      const older = splitPage(part, true)
      getTranscript.mockResolvedValueOnce(
        part === 'oldest' ? { ...older, hasMoreBefore: true, beforeCursor: 'prior' } : older
      )
      await act(() => state.loadMoreMessagesBefore())
      expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: part })
    }
    getTranscript.mockResolvedValueOnce(prior)
    await act(() => state.loadMoreMessagesBefore())
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'prior' })
    expect(state.beforeCursor).toBeNull()
    expect(state.messages.map(row => row.content)).toEqual(['Previous', 'Question', 'Done!?'])
    expect(collectMobileSubagents(state.messages).map(agent => agent.agentThreadId)).toEqual([
      'worker',
    ])
  })

  it('retires stale pages and disk previews when assistant history expires behind the same cursor', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'assistant-preview-'))
    disk.directory = folder + '/'
    const cache = new RuntimeSessionCache(null, new MobileRuntimeCache('https://example.test', 1))
    const target = { ...first, threadId: 'current', runtime: 'codex' }
    const history = (
      content: string,
      sessionOffset: number,
      beforeCursor: string | null,
      historyPrunedThrough: number | null
    ) =>
      projectMobileRuntimeTranscript({
        ...page('', beforeCursor),
        threadId: target.threadId,
        hasMoreBefore: !!beforeCursor,
        historyPrunedThrough,
        running: false,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'completed',
            sessionOffset,
            items: [{ id: 'text', type: 'assistant_text', content }],
          },
        ],
      })
    const saved = async () => (await cache.preview(target)!.read()).map(row => row.content)
    const refresh = (through: number | null) =>
      act(async () => {
        getTranscript.mockResolvedValueOnce(history('current', 0, 'middle', through))
        await state.reloadTranscript(target, 'reconnect')
      })
    try {
      await act(() => renderer.update(<Harness cache={cache} />))
      await open(target)
      await refresh(null)
      getTranscript.mockResolvedValueOnce(history('middle', -1, 'first', null))
      await act(() => state.loadMoreMessagesBefore())
      getTranscript.mockResolvedValueOnce(history('first', -2, 'more', null))
      await act(() => state.loadMoreMessagesBefore())
      await refresh(null)
      expect(await saved()).toEqual(['first', 'middle', 'current'])

      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      let older!: Promise<void>
      await act(() => {
        older = state.loadMoreMessagesBefore()
      })
      await refresh(10)
      await act(async () => {
        pending.resolve(history('late', -3, null, null))
        await older
      })
      expect(state.messages.map(row => row.content)).toEqual(['current'])
      expect(await saved()).toEqual(['current'])
      expect(state.beforeCursor).toBe('middle')

      getTranscript.mockResolvedValueOnce(history('middle', -1, 'next', 10))
      await act(() => state.loadMoreMessagesBefore())
      await refresh(10)
      expect(await saved()).toEqual(['middle', 'current'])

      disk.failWrite = true
      await refresh(15)
      expect(await saved()).toEqual([])
      disk.failWrite = false
      await refresh(15)
      expect(await saved()).toEqual(['current'])

      getTranscript.mockResolvedValueOnce(history('middle', -1, 'next', 15))
      await act(() => state.loadMoreMessagesBefore())
      await refresh(15)
      expect(await saved()).toEqual(['middle', 'current'])
      const latest = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(latest.promise)
      let read!: Promise<unknown>
      await act(() => {
        read = state.reloadTranscript(target, 'reconnect')
      })
      getTranscript.mockRejectedValueOnce(
        Object.assign(new Error('expired'), { code: 'history_cursor_invalid' })
      )
      await act(() => state.loadMoreMessagesBefore())
      expect(state.beforeCursor).toBeNull()
      await act(() =>
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: { subtaskId: 'live', data: { itemId: 'answer', delta: 'writing' } },
          },
        })
      )
      await act(async () => {
        latest.resolve({ ...history('current', 0, null, 20), running: true })
        await read
      })
      expect(state.messages.map(row => row.content)).toEqual(['current', 'writing'])
      expect(await saved()).toEqual(['current'])
      expect(state.beforeCursor).toBeNull()
    } finally {
      disk.failWrite = false
      disk.directory = ''
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('keeps active pages across pruning and recovers an expired cursor by scoped task', async () => {
    const team = { id: 11 }
    const scope = {
      ...first,
      runtime: 'codex',
      projectSession: { projectId: 'project', issueId: 'issue' },
    }
    const target = {
      ...scope,
      threadId: 'expired',
      runtimeHandle: {
        origin: { type: 'stand_in_identity' },
        sessionId: 'expired',
        wegentTeam: team,
      },
    }
    const scopedRead = { ...scope, runtimeHandle: { wegentTeam: team } }
    const session = {
      threadId: 'current',
      sessionThreadId: 'current',
      running: false,
      hasMoreBefore: true,
    }
    const cursor = (native: string | null, thread = 'current') =>
      'wework-session:v1:' +
      Buffer.from(
        JSON.stringify({ task: first.taskId, thread, native, ascending: false })
      ).toString('base64url')
    const history = (id: string, through: number | null, before = cursor(id), closed = false) =>
      projectMobileRuntimeTranscript({
        ...page('', before),
        ...(closed ? { ...session, sessionThreadId: 'closed' } : session),
        historyPrunedThrough: through,
        messages: [],
        turns: [
          {
            id,
            status: 'completed',
            sessionOffset: closed ? -1 : 0,
            items: [{ id, type: 'assistant_text', content: id }],
          },
        ],
      })
    getTranscript.mockResolvedValueOnce(history('latest', null))
    await load(target)
    expect(getTranscript).toHaveBeenLastCalledWith(scopedRead)
    getTranscript.mockResolvedValueOnce(history('previous', null))
    await act(() => state.loadMoreMessagesBefore())
    expect(getTranscript).toHaveBeenLastCalledWith(scopedRead, { beforeCursor: cursor('latest') })
    for (const through of [10, 20]) {
      getTranscript.mockResolvedValueOnce(history('latest', through))
      await act(async () => {
        await state.reloadTranscript(target, 'reconnect')
      })
      expect(state.messages.map(row => row.content)).toEqual(['previous', 'latest'])
      expect(state.beforeCursor).toBe(cursor('previous'))
    }

    const pending = deferred<RuntimeTranscriptResponse>()
    let read!: Promise<unknown>
    getTranscript.mockReturnValueOnce(pending.promise)
    await act(() => {
      read = state.reloadTranscript(target)
    })
    getTranscript.mockRejectedValueOnce(
      Object.assign(new Error('expired'), { code: 'history_cursor_invalid' })
    )
    await act(() => state.loadMoreMessagesBefore())
    const retry = onError.mock.lastCall![3]
    await act(async () => {
      pending.resolve(history('stale', 20))
      await read
    })
    expect(state.beforeCursor).toBeNull()
    expect(state.messages.map(row => row.content)).toEqual(['previous', 'latest'])
    getTranscript.mockResolvedValueOnce(history('latest', 20))
    await act(async () => {
      await retry()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(scopedRead, { refresh: true })
    expect(state.beforeCursor).toBe(cursor('latest'))
    expect(state.messages.map(row => row.content)).toEqual(['latest'])
    const reads = getTranscript.mock.calls.length
    await act(async () => {
      await retry()
    })
    expect(getTranscript.mock.calls).toHaveLength(reads)

    // A concurrent older read from the same retention generation remains valid.
    const adjacent = cursor(null, 'closed')
    const opening = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(opening.promise)
    await act(() => {
      read = state.loadMoreMessagesBefore()
    })
    getTranscript.mockResolvedValueOnce(history('latest', 30))
    await act(async () => {
      await state.reloadTranscript(target, 'reconnect')
    })
    await act(async () => {
      opening.resolve(history('opening', 30, adjacent))
      await read
    })
    for (const through of [40, 50, 60]) {
      expect(state.messages.map(row => row.content)).toEqual(['opening', 'latest'])
      expect(state.beforeCursor).toBe(adjacent)
      if (through > 40) {
        getTranscript.mockResolvedValueOnce(
          history('old', through - 10, cursor(null, 'earlier'), true)
        )
        await act(() => state.loadMoreMessagesBefore())
        expect(state.messages.map(row => row.content)).toEqual(['old', 'opening', 'latest'])
      }
      getTranscript.mockResolvedValueOnce(history('latest', through))
      await act(async () => {
        await state.reloadTranscript(target, 'reconnect')
      })
    }
    expect(state.messages.map(row => row.content)).toEqual(['opening', 'latest'])
    expect(state.beforeCursor).toBe(adjacent)
    // A surviving closed session can have several pages of its own. The
    // outstanding page proves its prefix is still valid after a newer refresh.
    getTranscript.mockResolvedValueOnce(history('old', 60, cursor('more', 'closed'), true))
    await act(() => state.loadMoreMessagesBefore())
    const prior = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(prior.promise)
    await act(() => {
      read = state.loadMoreMessagesBefore()
    })
    getTranscript.mockResolvedValueOnce(history('latest', 70))
    await act(async () => {
      await state.reloadTranscript(target, 'reconnect')
    })
    expect(state.messages.map(row => row.content)).toEqual(['opening', 'latest'])
    await act(async () => {
      prior.resolve(history('oldest', 70, cursor('start', 'closed'), true))
      await read
    })
    expect(state.messages.map(row => row.content)).toEqual(['oldest', 'old', 'opening', 'latest'])
    expect(state.beforeCursor).toBe(cursor('start', 'closed'))
    getTranscript.mockRejectedValueOnce(
      new Error('Session cursor does not belong to this conversation')
    )
    await act(() => state.loadMoreMessagesBefore())
    getTranscript.mockResolvedValueOnce(history('latest', 80))
    await act(async () => {
      await onError.mock.lastCall![3]()
    })
    expect(state.messages.map(row => row.content)).toEqual(['opening', 'latest'])
    expect(state.beforeCursor).toBeNull()
  })

  it('keeps a reused turn separate through native rotation, refresh and older pages', async () => {
    const history = (content: string, threadId: string, sessionOffset = 0) => {
      const active = threadId === 'b' && sessionOffset === 0
      return projectMobileRuntimeTranscript({
        ...page('', active ? 'older' : null),
        threadId,
        running: active,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: active ? 'inProgress' : 'completed',
            sessionOffset,
            items: [{ id: 'text', type: 'assistant_text', content }],
          },
        ],
      })
    }
    getTranscript.mockResolvedValueOnce(history('old', 'a'))
    await load()
    const task = {
      taskId: first.taskId,
      threadId: 'b',
      runtimeHandle: { threadId: 'b', conversationSessions: [{ threadId: 'a' }] },
    }
    await act(() =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.created',
          payload: { ...first, subtaskId: 'turn', data: { task } },
        },
      })
    )
    await streamText('new')
    expect(state.messages.map(row => row.content)).toEqual(['old', 'new'])
    expect(liveMessages(state.messages).map(row => row.content)).toEqual(['new'])
    const next = history('new', 'b')
    getTranscript.mockResolvedValueOnce(next)
    await act(async () => {
      await state.reloadTranscript(first)
    })
    getTranscript.mockResolvedValueOnce(history('old', 'b', -1))
    await act(() => state.loadMoreMessagesBefore())
    expect(getTranscript.mock.lastCall?.[1]).toEqual({ beforeCursor: 'older' })
    expect(state.messages.map(row => row.content)).toEqual(['old', 'new'])
    await act(() =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            ...first,
            subtaskId: 'turn',
            data: { item_id: 'text', item_offset_chars: 3, delta: '!' },
          },
        },
      })
    )
    expect(state.messages.map(row => row.content)).toEqual(['old', 'new!'])
    getTranscript.mockResolvedValueOnce(history('new!', 'b'))
    await act(async () => {
      await state.reloadTranscript(first, 'reconnect')
    })
    expect(state.beforeCursor).toBeNull()
    expect(state.messages.map(row => row.content)).toEqual(['old', 'new!'])
  })

  it('recovers a disjoint running page without carrying the interrupted reply into its tail', async () => {
    const history = (ids: string, active?: string, beforeCursor?: string) =>
      projectMobileRuntimeTranscript({
        taskId: first.taskId,
        workspacePath: '/work',
        runtime: 'codex',
        running: true,
        beforeCursor,
        hasMoreBefore: Boolean(beforeCursor),
        messages: [],
        turns: Array.from(ids, id => ({
          id,
          status: id === active ? 'inProgress' : 'completed',
          items: [
            {
              id: `text-${id}`,
              type: 'assistant_text',
              content: id === active ? id : `${id}.`,
            },
          ],
        })),
      })
    getTranscript.mockResolvedValueOnce(history('A', 'A'))
    await load()
    expect(state.messages[0]).toMatchObject({ content: 'A', status: 'streaming' })
    await act(() => {
      state.stageUserMessage({
        type: 'optimistic-user',
        id: 'draft',
        content: 'Next',
        createdAt: 1,
      })
    })
    for (const [older, latest, active, previousCursor] of [
      ['A', 'BCDEF', 'F', undefined],
      ['BCDEF', 'GHIJK', 'K', 'before-BCDEF'],
    ] as const) {
      const cursor = `before-${latest}`
      getTranscript
        .mockResolvedValueOnce(history(older, older.at(-1), previousCursor))
        .mockResolvedValueOnce(history(latest, active, cursor))
      await act(async () => {
        const interrupted = state.reloadTranscript(first)
        const read = state.reloadTranscript(first, 'reconnect')
        state.dispatchMessages({
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: {
              subtaskId: active,
              data: { itemId: `text-${active}`, delta: '!', offset: 1 },
            },
          },
        })
        expect(await interrupted).toBeNull()
        await read
      })
      const recovered = state.messages
      expect(state.beforeCursor).toBe(cursor)
      getTranscript.mockResolvedValueOnce(history(older, undefined, previousCursor))
      await act(() => state.loadMoreMessagesBefore())
      expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: cursor })
      expect(state.beforeCursor).toBe(previousCursor ?? null)
      const tail = [...Array.from(latest.slice(0, -1), id => `${id}.`), `${active}!`, 'Next']
      expect(recovered.map(row => row.content)).toEqual(tail)
      expect(state.messages.map(row => row.content)).toEqual([
        ...Array.from(older, id => `${id}.`),
        ...tail,
      ])
      expect(state.messages[older.length - 1]?.status).toBe('completed')
      expect(state.messages.at(-2)?.status).toBe('streaming')
      expect(state.messages.at(-1)).toMatchObject({ id: 'draft', pendingDelivery: true })
    }
  })

  it('refreshes only the latest page on reopen and repairs stale assistant views', async () => {
    const canonical = {
      id: 'runtime-view:turn:assistant',
      role: 'assistant',
      subtaskId: 'turn',
      content: '完成。',
      status: 'completed',
      blocks: [{ id: 'command', type: 'tool', tool_name: 'bash', status: 'done' }],
    }
    const initial = {
      ...page('question', 'older'),
      threadId: 'thread',
      running: false,
      messages: [
        ...page('question').messages,
        { ...canonical, content: '正在处理。', status: 'streaming' },
        { ...canonical, id: 'runtime-view:turn:after:old-anchor' },
      ],
    }
    getTranscript.mockResolvedValueOnce(initial)
    await load()
    getTranscript.mockResolvedValueOnce(page('earlier'))
    await act(async () => {
      await state.loadMoreMessagesBefore()
    })
    const earlier = state.messages[0]
    await open(second)
    getTranscript.mockClear()
    getTranscript.mockResolvedValueOnce({
      ...initial,
      messages: [...page('question').messages, canonical],
    })
    await load()
    expect(getTranscript.mock.calls).toEqual([[first]])
    expect(state.messages[0]).toBe(earlier)
    expect(state.messages.map(message => message.content)).toEqual([
      'earlier',
      'question',
      '完成。',
    ])
    expect(state.messages.at(-1)).toMatchObject({
      status: 'completed',
      blocks: [{ id: 'command', status: 'done' }],
    })
  })

  it('clears cached server history when the authoritative transcript becomes empty', async () => {
    await load()
    getTranscript.mockResolvedValueOnce({ ...page(''), messages: [], beforeCursor: null })
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.messages).toEqual([])
    expect(state.beforeCursor).toBeNull()
  })

  it('invalidates older pages after a disjoint refresh without clearing a newer request', async () => {
    await load()
    const stale = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(stale.promise)
    let staleRead!: Promise<void>
    await act(() => {
      staleRead = state.loadMoreMessagesBefore()
    })
    getTranscript.mockResolvedValueOnce(page('latest', 'new-gap'))
    await act(async () => {
      await state.reloadTranscript(first)
    })
    expect(state.loadingMoreMessagesBefore).toBe(false)
    const current = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(current.promise)
    let currentRead!: Promise<void>
    await act(() => {
      currentRead = state.loadMoreMessagesBefore()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'new-gap' })
    await act(async () => {
      stale.resolve(page('stale history', 'wrong-cursor'))
      await staleRead
    })
    expect(state.messages.map(message => message.content)).toEqual(['latest'])
    expect(state.loadingMoreMessagesBefore).toBe(true)
    await act(async () => {
      current.resolve(page('middle', 'new-middle'))
      await currentRead
    })
    expect(state.messages.map(message => message.content)).toEqual(['middle', 'latest'])
    expect(state.loadingMoreMessagesBefore).toBe(false)
    await act(async () => {
      await state.loadMoreMessagesBefore()
    })
    expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'new-middle' })
  })

  it('discards revoked-device snapshots and prevents a late read from restoring them', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      state.retainDevices(['device-2'])
    })
    await act(async () => {
      pending.resolve(page('private'))
      expect(await read).toBeNull()
    })
    await open()
    expect(state.messages).toEqual([])
    expect(state.loading).toBe(true)
  })

  it('expires idle terminal conversations after the PC five-minute window', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
    await load()
    await open(second)
    now.mockReturnValue(1000 + 5 * 60 * 1000 + 1)
    await open()
    expect(state.messages).toEqual([])
    expect(state.loading).toBe(true)
  })

  it('discards a failed old read without clearing the loading state of a newer cache entry', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValue(pending.promise)
    await open()
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
      state.retainDevices([])
    })
    await open()
    await act(async () => {
      pending.reject(new Error('revoked'))
      expect(await read).toBeNull()
    })
    expect(state.messages).toEqual([])
    expect(state.loading).toBe(true)
  })

  it('bounds retained snapshots to the same 50 conversations as PC', async () => {
    for (let index = 0; index <= 50; index += 1)
      await load({ deviceId: 'device-1', taskId: String(index) })
    await open({ deviceId: 'device-1', taskId: '0' })
    expect(state.messages).toEqual([])
    expect(state.loading).toBe(true)
    await open({ deviceId: 'device-1', taskId: '50' })
    expect(state.messages[0]?.content).toBe('history')
    expect(state.loading).toBe(false)
  })

  it('also enforces the snapshot bound when tasks are created directly from drafts', async () => {
    for (let index = 0; index <= 50; index += 1) {
      await act(() => {
        address.current = null
        state.reset()
        state.dispatchMessages({
          type: 'optimistic-user',
          id: 'user',
          content: 'Draft',
          createdAt: 1,
        })
        address.current = { deviceId: 'device-1', taskId: String(index) }
        state.activate(address.current, { adoptDraft: true })
        state.dispatchMessages({
          type: 'stream',
          event: { name: 'response.created', payload: { subtaskId: 'turn', data: {} } },
        })
      })
    }
    await open({ deviceId: 'device-1', taskId: '0' })
    expect(state.messages).toEqual([])
    await open({ deviceId: 'device-1', taskId: '50' })
    expect(state.messages[0]?.content).toBe('Draft')
  })

  it('adopts an optimistic draft into a newly created task before its first event', async () => {
    await act(() =>
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'user',
        content: 'Draft',
        createdAt: 1,
      })
    )
    await act(() => {
      address.current = first
      state.activate(first, { adoptDraft: true })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.created',
          payload: { subtaskId: 'turn', data: {} },
        },
      })
    })
    await open(second)
    await open()
    expect(state.messages[0]?.content).toBe('Draft')
  })

  it('merges streaming deltas over a disk preview incrementally without re-scanning live messages', async () => {
    const ordering = await import('@/domain/mobileMessageOrdering')
    const uniqueSpy = vi.spyOn(ordering, 'uniqueMessages')
    const preview: ChatMessage[] = [
      { id: 'earlier', role: 'user', content: 'Earlier', status: 'completed', createdAt: 1 },
      {
        id: 'runtime-view:turn:assistant',
        role: 'assistant',
        content: 'Cached reply',
        status: 'completed',
        createdAt: 2,
      },
    ]
    const store = {
      key: 'preview-stream',
      taskKey: 'task-1',
      address: first,
      read: async () => preview,
      write: async () => {},
    }
    const cache = { preview: () => store, revokeDevices: vi.fn() }
    await act(() => renderer.unmount())
    await act(() => void (renderer = create(<Harness cache={cache} />)))

    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    await open(first)
    await vi.waitFor(() => expect(state.messages).toEqual(preview))
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    uniqueSpy.mockClear()

    await act(() => {
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'live-user',
        content: 'Question',
        createdAt: 3,
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn', data: { itemId: 'text', delta: 'Hello', offset: 0 } },
        },
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn', data: { itemId: 'text', delta: ' world', offset: 5 } },
        },
      })
    })

    expect(uniqueSpy).not.toHaveBeenCalled()
    expect(state.messages.map(message => [message.id, message.content])).toEqual([
      ['earlier', 'Earlier'],
      ['live-user', 'Question'],
      ['runtime-view:turn:assistant', 'Hello world'],
    ])

    await act(async () => {
      pending.resolve(page('Canonical'))
      await read
    })
    expect(state.messages.map(message => message.content)).toEqual([
      'Canonical',
      'Question',
      'Hello world',
    ])
  })

  it('deduplicates synthesized guidance continuation IDs and avoids rescanning attachment-bearing previews on unrelated deltas', async () => {
    const ordering = await import('@/domain/mobileMessageOrdering')
    const uniqueSpy = vi.spyOn(ordering, 'uniqueMessages')
    const preview: ChatMessage[] = [
      {
        id: 'earlier',
        role: 'user',
        content: 'Earlier',
        status: 'completed',
        createdAt: 1,
        attachments: [
          {
            id: 1,
            filename: 'spec.png',
            mime_type: 'image/png',
            file_size: 12,
            status: 'ready',
            file_extension: '.png',
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
      },
      {
        id: 'runtime-view:turn-1:assistant',
        role: 'assistant',
        content: 'Cached draft',
        status: 'completed',
        createdAt: 2,
      },
      {
        id: 'runtime-view:turn-1:after:g1',
        role: 'assistant',
        content: 'Cached continuation',
        status: 'completed',
        createdAt: 2,
      },
      {
        id: 'assistant-task-1',
        role: 'assistant',
        content: '',
        status: 'failed',
        error: 'Previous error',
        createdAt: 2,
      },
    ]
    const store = {
      key: 'preview-guidance',
      taskKey: 'task-1',
      address: first,
      read: async () => preview,
      write: async () => {},
    }
    const cache = { preview: () => store, revokeDevices: vi.fn() }
    await act(() => renderer.unmount())
    await act(() => void (renderer = create(<Harness cache={cache} />)))

    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    await open(first)
    await vi.waitFor(() => expect(state.messages).toEqual(preview))
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })
    uniqueSpy.mockClear()

    await act(() =>
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn-1', data: { itemId: 'old', delta: 'Unfinished' } },
        },
      })
    )
    const draftFrame = state.messages
    expect(draftFrame.at(-1)?.content).toBe('Unfinished')
    await act(() => {
      state.dispatchMessages({
        type: 'follow-up',
        correction: false,
        message: {
          id: 'g1',
          role: 'user',
          content: 'Steer now',
          status: 'pending',
          createdAt: 3,
          subtaskId: 'turn-1',
          runtimeGuidance: true,
        },
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn-1', data: { itemId: 'text', delta: 'Continued', offset: 0 } },
        },
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.discarded',
          payload: { subtaskId: 'turn-1', data: { item_ids: ['old'] } },
        },
      })
    })

    expect(draftFrame.at(-1)?.content).toBe('Unfinished')
    expect(state.messages.map(row => row.content)).not.toContain('Cached draft')
    expect(uniqueSpy).not.toHaveBeenCalled()
    const ids = state.messages.map(message => message.id)
    expect(ids).toEqual(['earlier', 'assistant-task-1', 'g1', 'runtime-view:turn-1:after:g1'])
    expect(new Set(ids).size).toBe(ids.length)
    expect(state.messages[3]?.content).toBe('Continued')

    // Overlapping attachment-bearing preview IDs preserve preview attachments without falling back to uniqueMessages.
    await act(() => {
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'earlier',
        content: 'Earlier live',
        createdAt: 4,
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn-1', data: { itemId: 'text', delta: ' more', offset: 9 } },
        },
      })
    })
    expect(uniqueSpy).not.toHaveBeenCalled()
    const overlapped = state.messages.find(message => message.id === 'earlier')
    expect(overlapped?.content).toBe('Earlier live')
    expect(overlapped?.attachments?.[0]?.filename).toBe('spec.png')
    expect(
      state.messages.find(message => message.id === 'runtime-view:turn-1:after:g1')?.content
    ).toBe('Continued more')

    // A fail action that appends an assistant ID already present in disk preview must deduplicate it.
    await act(() => {
      state.dispatchMessages({
        type: 'fail',
        id: 'assistant-task-1',
        error: 'Send failed',
      })
    })
    expect(uniqueSpy).not.toHaveBeenCalled()
    expect(state.messages.filter(message => message.id === 'assistant-task-1')).toHaveLength(1)
    expect(state.messages.find(message => message.id === 'assistant-task-1')?.error).toBe(
      'Send failed'
    )
    const previous = state.messages
    const row = previous.find(message => message.id === 'earlier')
    await streamText('Next turn')
    const order = messageOrder(state.messages)
    await streamText('Updated')
    expect(messageOrder(state.messages)).toBe(order)
    expect(state.messages.find(message => message.id === 'earlier')).toBe(row)
    expect(previous.at(-1)?.id).toBe('assistant-task-1')
    expect(state.messages.at(-1)?.content).toBe('Updated')

    await act(async () => {
      pending.resolve(page('Canonical'))
      await read
    })
  })

  it('retains the live input cache and stable order across a long stream after a preview timeout', async () => {
    const preview = Array.from({ length: 48 }, (_, i): ChatMessage => ({
      id: 'preview-' + i,
      role: 'user',
      content: 'Cached ' + i,
      status: 'completed',
      createdAt: i,
    }))
    const store = {
      key: 'long-preview',
      taskKey: 'task-1',
      address: first,
      read: async () => preview,
      write: async () => {},
    }
    await act(() => renderer.unmount())
    await act(
      () =>
        void (renderer = create(
          <Harness cache={{ preview: () => store, revokeDevices: vi.fn() }} />
        ))
    )
    await open()
    await vi.waitFor(() => expect(state.messages).toEqual(preview))
    const timeout = new MobileTransportError('timeout')
    getTranscript.mockRejectedValueOnce(timeout)
    await act(async () => {
      await expect(state.reloadTranscript(first)).rejects.toBe(timeout)
    })
    await act(() => {
      state.dispatchMessages({
        type: 'replace',
        messages: Array.from({ length: 511 }, (_, i) => ({
          id: 'live-' + i,
          role: 'user',
          content: 'Live ' + i,
        })),
      })
    })
    await streamText('First')
    const firstFrame = state.messages
    const order = messageOrder(firstFrame)
    const inputs = pendingMobileUserInput(state.readMessages(first))
    expect(firstFrame).toHaveLength(560)
    // The first update builds the turn index. A delayed client ID must not invalidate it.
    const historical = liveMessages(firstFrame)[0]!
    const id = historical.id
    let reads = 0
    Object.defineProperty(historical, 'id', {
      get() {
        reads++
        return id
      },
    })
    for (let i = 0; i < 16; i++) {
      reads = 0
      await streamText('Update ' + i, i < 3 ? undefined : 'delayed-client')
      if (i > 0) expect(reads).toBe(0)
      expect(messageOrder(state.messages)).toBe(order)
      expect(liveMessages(state.messages)).toBe(state.readMessages(first))
      expect(pendingMobileUserInput(liveMessages(state.messages))).toBe(inputs)
      expect(state.messages.at(-1)?.content).toBe('Update ' + i)
    }
    expect(firstFrame.at(-1)?.content).toBe('First')
    expect(state.messages[47]?.content).toBe('Cached 47')
    expect(state.messages[48]?.content).toBe('Live 0')
    getTranscript.mockResolvedValueOnce({ ...page('Complete'), running: false })
    await load()
    expect(state.messages.map(message => message.content)).toEqual(['Complete'])
  })

  it('keeps cached after:<id> continuation visible when an in-place follow-up does not insert it', async () => {
    const preview: ChatMessage[] = [
      {
        id: 'g1',
        role: 'user',
        content: 'Steer now',
        status: 'completed',
        createdAt: 1,
        subtaskId: 'turn-1',
        runtimeGuidance: true,
      },
      {
        id: 'runtime-view:turn-1:after:g1',
        role: 'assistant',
        content: 'Cached continuation',
        status: 'completed',
        createdAt: 2,
      },
    ]
    const store = {
      key: 'preview-guidance-inplace',
      taskKey: 'task-1',
      address: first,
      read: async () => preview,
      write: async () => {},
    }
    const cache = { preview: () => store, revokeDevices: vi.fn() }
    await act(() => renderer.unmount())
    await act(() => void (renderer = create(<Harness cache={cache} />)))

    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    await open(first)
    await vi.waitFor(() => expect(state.messages).toEqual(preview))
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })

    // Live messages have g1 followed by an existing assistant message, so projectMobileGuidance updates in-place without inserting after:g1.
    await act(() => {
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'g1',
        content: 'Steer now',
        createdAt: 1,
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 'turn-1', data: { itemId: 'text', delta: 'Live', offset: 0 } },
        },
      })
      state.dispatchMessages({
        type: 'follow-up',
        correction: false,
        message: {
          id: 'g1',
          role: 'user',
          content: 'Steer now',
          status: 'completed',
          createdAt: 1,
          subtaskId: 'turn-1',
          runtimeGuidance: true,
        },
      })
    })

    expect(state.messages.map(message => message.id)).toEqual([
      'runtime-view:turn-1:after:g1',
      'g1',
      'runtime-view:turn-1:assistant',
    ])

    await act(async () => {
      pending.resolve(page('Canonical'))
      await read
    })
  })

  it('rebuilds the preview overlay when a stream event reorders a bound user message and inserts an assistant entry', async () => {
    const preview: ChatMessage[] = [
      {
        id: 'runtime-view:t1:after:u-other',
        role: 'assistant',
        content: 'Cached after',
        status: 'completed',
        createdAt: 1,
      },
    ]
    const store = {
      key: 'preview-bind-reorder',
      taskKey: 'task-1',
      address: first,
      read: async () => preview,
      write: async () => {},
    }
    const cache = { preview: () => store, revokeDevices: vi.fn() }
    await act(() => renderer.unmount())
    await act(() => void (renderer = create(<Harness cache={cache} />)))

    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    await open(first)
    await vi.waitFor(() => expect(state.messages).toEqual(preview))
    let read!: Promise<unknown>
    await act(() => {
      read = state.reloadTranscript(first)
    })

    await act(() => {
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: { subtaskId: 't1', data: { itemId: 'text-1', delta: 'First', offset: 0 } },
        },
      })
      state.dispatchMessages({
        type: 'follow-up',
        correction: false,
        message: {
          id: 'u-other',
          role: 'user',
          content: 'Other user',
          status: 'completed',
          createdAt: 2,
          subtaskId: 't1',
        },
      })
      state.dispatchMessages({
        type: 'optimistic-user',
        id: 'u1',
        content: 'Unbound user',
        createdAt: 3,
      })
      state.dispatchMessages({
        type: 'stream',
        event: {
          name: 'response.output_text.delta',
          payload: {
            subtaskId: 't1',
            clientUserMessageId: 'u1',
            data: { itemId: 'text-2', delta: 'After', offset: 0 },
          },
        },
      })
    })

    const ids = state.messages.map(message => message.id)
    expect(ids.filter(id => id === 'runtime-view:t1:after:u-other')).toHaveLength(1)
    expect(new Set(ids).size).toBe(ids.length)
    expect(
      state.messages.find(message => message.id === 'runtime-view:t1:after:u-other')?.content
    ).toBe('After')

    await act(async () => {
      pending.resolve(page('Canonical'))
      await read
    })
  })

  it('does not adopt the pending read of an older session that reused the draft ID', async () => {
    const pending = deferred<RuntimeTranscriptResponse>()
    getTranscript.mockReturnValueOnce(pending.promise)
    await open()
    let old!: Promise<RuntimeTranscriptResponse | null>
    await act(() => {
      old = state.reloadTranscript(first)
      address.current = null
      state.reset()
      state.dispatchMessages({ type: 'optimistic-user', id: 'user', content: 'New', createdAt: 1 })
      address.current = first
      state.activate(first, { adoptDraft: true })
    })
    await act(async () => {
      pending.resolve(page('Old', 'stale'))
      expect(await old).toBeNull()
    })
    expect(state.messages.map(message => message.content)).toEqual(['New'])
    expect(state.beforeCursor).toBeNull()
    expect(state.historyLoaded).toBe(false)
  })

  function localSession(cache?: RuntimeSessionCache) {
    const lifecycle = new RuntimeTaskLifecycleProjection()
    const registry = new FollowUpRegistry()
    let emit!: (event: Record<string, unknown>) => void
    const runtime = new RuntimeStream(null, () => [], {
      onEvent: (listener: typeof emit) => {
        emit = listener
        return vi.fn()
      },
      onRecovery: () => vi.fn(),
      ownsDevice: (id: string) => id === first.deviceId,
    } as unknown as LocalRuntime)
    function Session() {
      state = useMobileTranscript(stream, address, onError, undefined, cache)
      useRuntimeLifecycleEvents({
        stream: runtime,
        lifecycle,
        currentAddressRef: address,
        workByDeviceRef: { current: {} },
        setCurrentAddress: vi.fn(),
        commitDeviceWork: vi.fn(),
        publishTaskLifecycle: vi.fn(),
        reloadTranscript: state.reloadTranscript,
        readEventScope: state.readEventScope,
        onIdle: target => registry.onIdle(target, lifecycle),
      })
      return null
    }
    return { runtime, lifecycle, emit, Session, registry }
  }

  it.each(['same', 'rotated', 'old read before completion', 'old read after completion'] as const)(
    'drains a queued follow-up only for the active segment (%s)',
    async mode => {
      const { runtime, lifecycle, emit, Session, registry } = localSession()
      const selected = { ...first, threadId: 'previous' }
      const sendMessage = vi.fn().mockResolvedValue({ accepted: true })
      const rotating = mode !== 'same'
      const current = rotating ? 'next' : 'active'
      const reading = mode.startsWith('old read')
      const delayed = deferred<RuntimeTranscriptResponse>()
      const finishOldRead = () =>
        act(async () => {
          delayed.resolve({ ...page('stale'), threadId: 'active', running: true })
        })
      const publish = (event: string, threadId: string, subtaskId = 'shared') => {
        const conversationSessions =
          threadId === 'next' ? [{ threadId: 'previous' }, { threadId: 'active' }] : []
        const task = {
          taskId: first.taskId,
          threadId,
          runtimeHandle: { threadId, conversationSessions },
        }
        return act(() => emit({ event, payload: { ...first, subtaskId, data: { task } } }))
      }
      try {
        await act(() => renderer.update(<Session />))
        const history = {
          ...page(''),
          messages: [],
          threadId: 'active',
          supersededTurnIds: ['removed'],
        }
        getTranscript.mockResolvedValueOnce({ ...history, running: true })
        await open(selected)
        await act(async () => {
          await state.reloadTranscript(selected)
        })
        await runtime.subscribe(
          selected,
          event => state.dispatchMessages({ type: 'stream', event }),
          vi.fn()
        )
        if (reading) {
          getTranscript.mockReturnValueOnce(delayed.promise)
          await act(() => {
            void state.reloadTranscript(selected)
          })
        }
        await publish('response.created', current)
        await act(() =>
          emit({
            event: 'response.output_text.delta',
            payload: {
              ...first,
              subtaskId: 'shared',
              data: { item_id: 'answer', delta: 'visible', item_offset_chars: 0 },
            },
          })
        )
        if (mode === 'old read before completion') await finishOldRead()
        const queue = new FollowUpQueue(
          {
            api: { sendMessage, guideTask: vi.fn() },
            lifecycle,
            publish: vi.fn(),
            captureReceipt: state.captureReceipt,
          },
          registry,
          selected
        )
        queue.observe(true, undefined, true)
        await queue.submit(
          'queue',
          pendingMessage('follow', 'Follow up', [], { modelName: 'model', options: {} })
        )
        if (rotating) await publish('response.completed', 'active')
        await publish('response.completed', 'previous')
        await publish('response.created', 'previous', 'stale')
        await publish('response.created', current, 'removed')
        expect(state.messages).toMatchObject([
          { status: 'streaming', subtaskId: 'shared', content: 'visible' },
        ])
        expect(lifecycle.activeSubtaskId(selected)).toBe('shared')
        expect(getTranscript).toHaveBeenCalledTimes(reading ? 2 : 1)
        expect(queue.getSnapshot()).toHaveLength(1)
        expect(sendMessage).not.toHaveBeenCalled()
        getTranscript.mockResolvedValueOnce({
          ...history,
          threadId: current,
          running: false,
          messages: [
            {
              id: 'final',
              role: 'assistant',
              status: 'completed',
              content: 'settled',
              subtaskId: 'shared',
            },
          ],
        })
        await publish('response.completed', current)
        if (mode === 'old read after completion') await finishOldRead()
        expect(state.readEventScope(selected)?.threadId).toBe(current)
        expect(state.messages.some(m => m.content === 'settled' && m.status === 'completed')).toBe(
          true
        )
        expect(state.messages.some(m => m.content === 'stale')).toBe(false)
        expect(sendMessage).toHaveBeenCalledOnce()
        expect(queue.getSnapshot()).toEqual([])
        expect(getTranscript).toHaveBeenCalledTimes(reading ? 3 : 2)
      } finally {
        if (reading) await finishOldRead()
        runtime.dispose()
      }
    }
  )

  it('keeps threadless output with its opening client when native turns and items repeat', async () => {
    const { runtime, emit, Session } = localSession()
    const history = (
      threadId: string,
      {
        explicit = true,
        ids = ['turn'],
        beforeCursor,
        fragment,
        active = ids.at(-1),
      }: {
        explicit?: boolean
        ids?: string[]
        beforeCursor?: string
        fragment?: 'prompt' | 'reply'
        active?: string | null
      } = {}
    ) =>
      projectMobileRuntimeTranscript({
        ...page('', beforeCursor),
        threadId,
        hasMoreBefore: Boolean(beforeCursor),
        running: true,
        messages: [],
        turns: ids.map(id => {
          const suffix = id === 'turn' ? '' : '-' + id
          return {
            id,
            status: id === active ? 'inProgress' : 'completed',
            items: [
              {
                type: 'user_message' as const,
                id: 'native-user' + suffix,
                message: {
                  role: 'user' as const,
                  id: 'native-user' + suffix,
                  clientUserMessageId: explicit ? 'prompt-' + threadId + suffix : undefined,
                  content: 'Question' + suffix,
                },
              },
              { type: 'assistant_text' as const, id: 'text', content: 'Live' + suffix },
            ].slice(fragment === 'reply' ? 1 : 0, fragment === 'prompt' ? 1 : 2),
          }
        }),
      })
    const send = (
      client: string,
      event: string,
      data: Record<string, unknown>,
      subtaskId = 'turn'
    ) =>
      emit({
        event,
        payload: {
          ...first,
          runtime: 'codex',
          subtaskId,
          clientUserMessageId: 'prompt-' + client,
          data,
        },
      })
    const createProcess = (client: string, id: string) =>
      send(client, 'response.block.created', {
        block: {
          id,
          type: 'text',
          process_kind: 'assistant_message',
          content: client + ' live',
          status: 'streaming',
        },
      })
    const appendProcess = (client: string) =>
      send(client, 'response.block.updated', {
        block_id: 'process',
        updates: { content_delta: ' from ' + client, content_offset: 6, status: 'streaming' },
      })
    try {
      await act(() => renderer.update(<Session />))
      getTranscript.mockResolvedValueOnce(history('A'))
      await load()
      await runtime.subscribe(
        first,
        event => state.dispatchMessages({ type: 'stream', event }),
        vi.fn()
      )
      for (const [previous, current] of [
        ['A', 'B'],
        ['B', 'C'],
      ] as const) {
        const pending = deferred<RuntimeTranscriptResponse>()
        getTranscript.mockReturnValueOnce(pending.promise)
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          send(previous, 'response.output_text.discarded', { item_ids: ['text'] })
          send(previous, 'response.guidance.applied', {
            clientGuidanceId: 'buffered-' + previous,
            message: 'Earlier session',
          })
          createProcess(current, 'process')
          createProcess(previous, 'obsolete')
          appendProcess(previous)
          send(current, 'response.output_text.delta', {
            item_id: 'text',
            item_offset_chars: 4,
            delta: '!',
          })
          pending.resolve(history(current))
          await read
        })
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live!'])
        expect(state.messages.at(-1)?.blocks).toMatchObject([
          { id: 'process', content: current + ' live', status: 'streaming' },
        ])
        await act(() => {
          appendProcess(current)
          send(previous, 'response.guidance.applied', {
            clientGuidanceId: 'late-' + previous,
            message: 'Earlier session',
          })
          createProcess(previous, 'obsolete')
          send(previous, 'response.block.updated', {
            block_id: 'process',
            updates: { content: 'Stale', status: 'done' },
          })
          send(previous, 'response.output_text.done', { item_id: 'text', text: 'Old' })
          send(previous, 'response.output_text.delta', { item_id: 'text', delta: 'Stale' })
          send(previous, 'response.block.created', {
            replacesItemId: 'text',
            block: { id: 'text', type: 'text', content: 'Process', status: 'done' },
          })
        })
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live!'])
        expect(state.messages.at(-1)?.status).toBe('streaming')
        expect(state.messages.at(-1)?.blocks).toMatchObject([
          { id: 'process', content: current + ' live from ' + current, status: 'streaming' },
        ])
        await act(() => send(previous, 'response.output_text.discarded', { item_ids: ['text'] }))
        expect(state.messages.at(-1)?.content).toBe('Live!')
        await act(() => send(current, 'response.output_text.discarded', { item_ids: ['text'] }))
        expect(state.messages.at(-1)?.content).toBe('')
      }
      getTranscript.mockResolvedValueOnce(
        projectMobileRuntimeTranscript({
          ...page('', 'older'),
          threadId: 'C',
          running: true,
          messages: [],
          turns: [
            {
              id: 'turn',
              status: 'inProgress',
              items: [{ id: 'tail', type: 'assistant_text', content: 'Tail' }],
            },
          ],
        })
      )
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        send('B', 'response.output_text.discarded', { item_ids: ['tail'] })
        await read
      })
      expect(state.messages.at(-1)?.content).toBe('Tail')
      await act(() => send('B', 'response.output_text.discarded', { item_ids: ['tail'] }))
      expect(state.messages.at(-1)?.content).toBe('Tail')
      await act(() => {
        send('D', 'response.created', {
          task: {
            taskId: first.taskId,
            threadId: 'D',
            runtimeHandle: { threadId: 'D', conversationSessions: [{ threadId: 'C' }] },
          },
        })
        send('D', 'response.output_text.delta', { item_id: 'text', delta: 'New' })
        send('D', 'response.guidance.applied', { clientGuidanceId: 'guide', message: 'Steer' })
        send('D', 'response.output_text.delta', { item_id: 'after', delta: 'Continued' })
        send('C', 'response.output_text.discarded', { item_ids: ['text', 'after'] })
      })
      expect(liveMessages(state.messages).map(row => row.content)).toEqual([
        'New',
        'Steer',
        'Continued',
      ])
      getTranscript.mockResolvedValueOnce(history('E', { explicit: false }))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
        send('E', 'response.output_text.delta', { item_id: 'text', delta: '?' })
      })
      expect(state.messages.at(-1)?.content).toBe('Live?')
      // The next reply is already streaming but the read still ends on the first turn.
      for (const [previous, current, buffered, start] of [
        ['E', 'native-1', false, 'runtime.turn.updated'],
        ['native-1', 'native-2', true, 'runtime.turn.updated'],
        ['native-2', 'F', false, 'response.created'],
        ['F', 'G', true, 'response.created'],
      ] as const) {
        const next = (client: string, event: string, data: Record<string, unknown>) =>
          send('next-' + client, event, data, 'next')
        getTranscript.mockResolvedValueOnce(history(current))
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          if (!buffered) await read
          const task = { taskId: first.taskId, threadId: current }
          if (start === 'runtime.turn.updated') {
            next(previous, start, { status: 'settled', threadId: current, turnId: 'next', task })
            next(current, start, { status: 'started', threadId: current, turnId: 'next', task })
          } else next(current, start, { task })
          next(current, 'response.output_text.delta', {
            item_id: 'answer',
            delta: 'New',
            item_offset_chars: 0,
          })
          if (buffered) await read
        })
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live', 'New'])
        const pending = deferred<RuntimeTranscriptResponse>()
        getTranscript.mockReturnValueOnce(pending.promise)
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          next(previous, 'response.output_text.done', { item_id: 'answer', text: 'Old' })
          next(previous, 'response.guidance.applied', {
            clientGuidanceId: 'stale-' + previous,
            message: 'Old guidance',
          })
          pending.resolve(history(current))
          await read
        })
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live', 'New'])
        await act(() => {
          next(previous, 'response.output_text.discarded', { item_ids: ['answer'] })
          next(current, 'response.output_text.delta', {
            item_id: 'answer',
            delta: '!',
            item_offset_chars: 3,
          })
        })
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live', 'New!'])
      }
      // No start was observed for these turns. A rolling page moves the first
      // answer out of the latest window without removing it from the screen.
      const discard = () => send('G', 'response.output_text.discarded', { item_ids: ['text'] })
      getTranscript.mockResolvedValueOnce(history('H', { ids: ['turn', 'two'], beforeCursor: 'a' }))
      await act(async () => {
        await state.reloadTranscript(first, 'reconnect')
        discard()
      })
      expect(state.messages[1]).toMatchObject({ content: 'Live', status: 'completed' })
      getTranscript.mockResolvedValueOnce(
        history('H', { ids: ['two', 'three'], beforeCursor: 'b' })
      )
      await act(async () => {
        const read = state.reloadTranscript(first, 'reconnect')
        discard()
        await read
      })
      expect(state.messages[1]).toMatchObject({ content: 'Live', status: 'completed' })
      await act(discard)
      expect(state.messages[1]).toMatchObject({ content: 'Live', status: 'completed' })
      getTranscript.mockResolvedValueOnce(history('H', { ids: ['zero'], active: null }))
      await act(() => state.loadMoreMessagesBefore())
      expect(getTranscript).toHaveBeenLastCalledWith(first, { beforeCursor: 'a' })
      expect(state.messages[1]).toMatchObject({ content: 'Live-zero', status: 'completed' })
      const before = state.messages.map(row => row.content)
      await act(() => {
        send(
          'G-zero',
          'response.guidance.applied',
          { clientGuidanceId: 'late-zero', message: 'Earlier session' },
          'zero'
        )
        send('G-zero', 'response.output_text.discarded', { item_ids: ['text'] }, 'zero')
      })
      expect(state.messages.map(row => row.content)).toEqual(before)
      await act(() =>
        send('H-zero', 'response.output_text.discarded', { item_ids: ['text'] }, 'zero')
      )
      expect(state.messages.some(row => row.content === 'Live-zero')).toBe(false)
      // A new thread's first page can start in the middle of its first reply.
      for (const [previous, current] of [
        ['H', 'I'],
        ['I', 'J'],
      ] as const) {
        getTranscript.mockResolvedValueOnce(
          history(current, { fragment: 'reply', beforeCursor: 'prompt' })
        )
        await act(async () => {
          const read = state.reloadTranscript(first, 'reconnect')
          send(previous, 'response.output_text.discarded', { item_ids: ['text'] })
          await read
        })
        expect(state.messages.map(row => row.content)).toEqual(['Live'])
        await act(() => {
          send('H', 'response.output_text.done', { item_id: 'text', text: 'Earlier' })
          send(previous, 'response.guidance.applied', {
            clientGuidanceId: 'closed-' + previous,
            message: 'Earlier session',
          })
          send(current, 'response.output_text.delta', {
            item_id: 'text',
            item_offset_chars: 4,
            delta: '!',
          })
        })
        expect(state.messages.map(row => row.content)).toEqual(['Live!'])
        getTranscript.mockResolvedValueOnce(history(current, { fragment: 'prompt' }))
        await act(() => state.loadMoreMessagesBefore())
        expect(state.messages.map(row => row.content)).toEqual(['Question', 'Live!'])
      }
    } finally {
      runtime.dispose()
    }
  })

  it.each(['receipt', 'history'] as const)(
    'keeps a completion before creation acknowledgement when %s arrives first',
    async firstResult => {
      const folder = await mkdtemp(join(tmpdir(), 'draft-preview-'))
      disk.directory = folder + '/'
      const cache = new RuntimeSessionCache(null, new MobileRuntimeCache('https://example.test', 1))
      const draft = { ...first, runtime: 'codex' }
      const accepted = { ...draft, workspacePath: '/work' }
      const confirmed = { ...accepted, threadId: 'confirmed' }
      const { runtime, emit, Session } = localSession(cache)
      const pending = deferred<RuntimeTranscriptResponse>()
      getTranscript.mockReturnValueOnce(pending.promise)
      try {
        await act(() => renderer.update(<Session />))
        await act(() => {
          state.dispatchMessages({
            type: 'optimistic-user',
            id: 'user',
            content: 'Hi',
            createdAt: 1,
          })
          address.current = draft
          state.activate(draft, { adoptDraft: true })
        })
        await runtime.subscribe(
          draft,
          event => state.dispatchMessages({ type: 'stream', event }),
          vi.fn()
        )
        await act(() =>
          emit({
            event: 'response.completed',
            payload: { ...first, subtaskId: 'turn', data: { output_text: 'Done' } },
          })
        )
        expect(state.messages.map(m => m.content)).toEqual(['Hi', 'Done'])
        const finishRead = () =>
          act(async () => {
            pending.resolve({ ...page(''), threadId: confirmed.threadId, messages: [] })
            await pending.promise
          })
        if (firstResult === 'history') await finishRead()
        await act(() => {
          state.dispatchToAddress(accepted, { type: 'user-delivered', id: 'user' })
          address.current = accepted
          state.activate(accepted, { createdFrom: draft })
        })
        expect(state.messages.map(m => m.content)).toEqual(['Hi', 'Done'])
        if (firstResult === 'receipt') await finishRead()
        expect(getTranscript).toHaveBeenCalledExactlyOnceWith(draft)
        expect(state.historyLoaded).toBe(true)
        expect(state.loading).toBe(false)
        expect(state.messages.map(m => m.content)).toEqual(['Hi', 'Done'])
        expect((await cache.preview(confirmed)!.read()).map(m => m.content)).toEqual(['Hi', 'Done'])
        expect(await cache.preview({ ...draft, threadId: confirmed.threadId })!.read()).toEqual([])
        await open({ ...confirmed, workspacePath: '/other' })
        expect(state.messages).toEqual([])
      } finally {
        pending.resolve({ ...page(''), messages: [] })
        runtime.dispose()
        disk.directory = ''
        await rm(folder, { recursive: true, force: true })
      }
    }
  )
})
