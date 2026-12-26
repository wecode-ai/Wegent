// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createProjectChatClient,
  type LoopItemChangedEvent,
  type ProjectChatMessage,
} from './project-chat'

const socket = {
  emit: vi.fn(),
  on: vi.fn(),
  off: vi.fn(),
}
const ensureConnected = vi.fn().mockResolvedValue(undefined)
const dispose = vi.fn()
const onReconnect = vi.fn()

vi.mock('./socket', () => ({
  createSocketClient: () => ({ socket, ensureConnected, dispose, onReconnect }),
}))

const message: ProjectChatMessage = {
  sequenceNumber: 7,
  messageId: 'message-7',
  projectId: 'project-1',
  taskId: null,
  sender: { type: 'user', id: '42', name: 'Ada' },
  type: 'text',
  content: 'hello',
  metadata: {},
  status: 'completed',
  createdAt: '2026-08-03T00:00:00Z',
  updatedAt: '2026-08-03T00:00:00Z',
}

describe('createProjectChatClient', () => {
  beforeEach(() => {
    socket.emit.mockReset()
    socket.on.mockReset()
    socket.off.mockReset()
    ensureConnected.mockClear()
    onReconnect.mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('resyncs a workbench on reconnect and retains shared rooms until the last frame closes', async () => {
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    onReconnect.mockReturnValue(vi.fn())
    const channel = 'workbench:data:shared'
    socket.emit.mockImplementation((_event, _payload, ack) => ack?.({ ok: true, result: [channel] }))
    const notify = vi.fn()
    const close = client.watchWorkbench!('session-a', notify)
    const closeOther = client.watchWorkbench!('session-b', vi.fn())
    await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('ready'))
    const receive = socket.on.mock.calls.find(([event]) => event === 'wework:workbench:invalidate')![1]
    receive({ channel: 'workbench:data:other' })
    expect(notify).toHaveBeenCalledTimes(1)
    receive({ channel })
    expect(notify).toHaveBeenLastCalledWith('data')
    onReconnect.mock.calls[0][0]()
    await vi.waitFor(() => expect(notify).toHaveBeenLastCalledWith('resync'))
    close()
    expect(socket.emit).not.toHaveBeenCalledWith('wework:workbench:unwatch', [channel])
    closeOther()
    expect(socket.emit).toHaveBeenCalledWith('wework:workbench:unwatch', [channel])
  })

  it('exposes authenticated reconnect notifications for failed subscriptions', () => {
    const callback = vi.fn()
    const stop = vi.fn()
    onReconnect.mockReturnValue(stop)
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    expect(client.onReconnect!(callback)).toBe(stop)
    expect(onReconnect).toHaveBeenCalledWith(callback)
  })

  it('resolves missing runner choices and replays the saved comment once', async () => {
    const request = {
      runtime: 'codex',
      execution_policy: { mode: 'user_select' },
    }
    const selection = {
      execution_policy: { mode: 'fixed', environment_id: '41' },
    }
    socket.emit
      .mockImplementationOnce((_event, _payload, ack) =>
        ack({
          ok: false,
          error: {
            code: 'RUNNER_SELECTION_REQUIRED',
            message: 'Choose a runner',
            detail: { runner_selection_request: request },
          },
        }),
      )
      .mockImplementationOnce((_event, _payload, ack) =>
        ack({ ok: true, result: [message] }),
      )
    const requestRunnerSelection = vi.fn(async () => selection)
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
      requestRunnerSelection,
    })
    const input = {
      projectId: 'project-1',
      taskId: 'issue-1',
      triggerMessageId: 'saved-comment',
      attachmentIds: [],
    }
    await expect(client.executeTaskComment!(input)).resolves.toEqual([message])
    expect(requestRunnerSelection).toHaveBeenCalledWith(request)
    expect(socket.emit).toHaveBeenCalledTimes(2)
    expect(socket.emit).toHaveBeenLastCalledWith(
      'wework:project_chat:comment:execute',
      { ...input, runnerSelection: selection },
      expect.any(Function),
    )
  })

  it('subscribes through the authenticated runtime socket and returns history', async () => {
    socket.emit.mockImplementationOnce((event, payload, ack) => {
      expect(event).toBe('wework:project_chat:subscribe')
      expect(payload).toEqual({
        projectId: 'project-1',
        taskId: undefined,
        afterSequence: 3,
      })
      ack({
        ok: true,
        result: { messages: [message], latestSequence: 7, currentUserId: '1' },
      })
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    const subscription = await client.subscribe(
      'project-1',
      undefined,
      3,
      vi.fn(),
    )

    expect(subscription.snapshot.messages).toEqual([message])
    expect(socket.on).toHaveBeenCalledWith(
      'wework:project_chat:message:created',
      expect.any(Function),
    )
    subscription.unsubscribe()
    expect(socket.off).toHaveBeenCalledTimes(3)
  })

  it.each(['available', 'restricted'] as const)(
    'resolves a room projection with the current viewer source access %s',
    async (traceState) => {
      const room: ProjectChatMessage = {
        ...message,
        traceRef: 'opaque',
        traceState: 'restricted',
        runtimeAddress: null,
      }
      const resolved: ProjectChatMessage = {
        ...room,
        traceState,
        metadata: { ...room.metadata, public_execution_reply: 'Only returned by the exact read' },
        runtimeAddress:
          traceState === 'available'
            ? { deviceId: 'owned-device', taskId: 'private-task' }
            : null,
      }
      socket.emit.mockImplementation((_event, payload, ack) => {
        ack({
          ok: true,
          result: {
            messages: payload.limit === 1 ? [resolved] : [],
            latestSequence: 7,
            currentUserId: '1',
          },
        })
      })
      const onMessage = vi.fn()
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      await client.subscribe('project-1', undefined, 0, onMessage)
      const receive = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:message:created',
      )![1]
      receive(room)
      await vi.waitFor(() =>
        expect(onMessage).toHaveBeenLastCalledWith(resolved),
      )
      expect(socket.emit).toHaveBeenLastCalledWith(
        'wework:project_chat:subscribe',
        {
          projectId: 'project-1',
          taskId: undefined,
          messageId: 'message-7',
          afterSequence: 6,
          limit: 1,
        },
        expect.any(Function),
      )
      expect(room.runtimeAddress).toBeNull()
    },
  )

  it.each(['created', 'chunk'] as const)(
    'resolves the first persisted source from a %s event with newer history present',
    async (event) => {
      const room: ProjectChatMessage = {
        ...message,
        sequenceNumber: 1,
        messageId: 'first',
        type: 'agent_chunk',
        traceRef: 'first-source',
        traceState: 'restricted',
        runtimeAddress: null,
      }
      const resolved: ProjectChatMessage = {
        ...room,
        metadata: {
          ...room.metadata,
          workflow_task_title: 'Assigned member task',
        },
        traceState: 'available',
        runtimeAddress: { deviceId: 'project-device', taskId: 'project-task' },
      }
      socket.emit.mockImplementation((_event, payload, ack) => {
        ack({
          ok: true,
          result: {
            messages: payload.messageId === 'first' ? [resolved] : [message],
            latestSequence: 7,
            currentUserId: '1',
          },
        })
      })
      const onMessage = vi.fn()
      const onChunk = vi.fn()
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      await client.subscribe('project-1', undefined, 0, onMessage, onChunk)
      const receive = socket.on.mock.calls.find(
        ([name]) =>
          name ===
          (event === 'created'
            ? 'wework:project_chat:message:created'
            : 'wework:project_chat:agent:chunk'),
      )![1]
      receive(room)
      await vi.waitFor(() =>
        expect(onMessage).toHaveBeenLastCalledWith(resolved),
      )
      expect(socket.emit).toHaveBeenLastCalledWith(
        'wework:project_chat:subscribe',
        expect.objectContaining({
          messageId: 'first',
          afterSequence: 0,
          limit: 1,
        }),
        expect.any(Function),
      )
      if (event === 'chunk') {
        const calls = socket.emit.mock.calls.length
        receive({
          ...room,
          content: 'next delta',
          metadata: { ...room.metadata, runtime_event_sequence: '6' },
        })
        expect(onChunk).toHaveBeenLastCalledWith(
          expect.objectContaining({
            content: 'next delta',
            runtimeAddress: resolved.runtimeAddress,
            metadata: expect.objectContaining({
              workflow_task_title: 'Assigned member task',
              runtime_event_sequence: '6',
            }),
          }),
        )
        expect(socket.emit).toHaveBeenCalledTimes(calls)
      }
    },
  )

  it('keeps newer streamed content when the source lookup returns an older row', async () => {
    let resolve: ((ack: unknown) => void) | undefined
    socket.emit.mockImplementation((_event, payload, ack) => {
      if (payload.limit === 1) resolve = ack
      else
        ack({
          ok: true,
          result: { messages: [], latestSequence: 0, currentUserId: '1' },
        })
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const onMessage = vi.fn()
    await client.subscribe('project-1', undefined, 0, onMessage, vi.fn())
    const created = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    const chunk = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:agent:chunk',
    )![1]
    const room = {
      ...message,
      traceRef: 'opaque',
      traceState: 'restricted',
      runtimeAddress: null,
    }
    created(room)
    await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
    chunk({ ...room, content: 'newer ', status: 'streaming' })
    chunk({ ...room, content: 'streamed content', status: 'streaming' })
    resolve!({
      ok: true,
      result: {
        messages: [
          {
            ...room,
            content: 'older persisted content',
            traceState: 'available',
            runtimeAddress: { deviceId: 'device', taskId: 'run' },
          },
        ],
        latestSequence: 7,
        currentUserId: '1',
      },
    })
    await vi.waitFor(() =>
      expect(onMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({
          content: `${room.content}newer streamed content`,
          status: 'streaming',
          traceState: 'available',
          runtimeAddress: { deviceId: 'device', taskId: 'run' },
        }),
      ),
    )
  })

  it.each(['unsubscribe', 'newer-message', 'newer-subscription'])(
    'discards late source reads after %s',
    async (interruption) => {
      let resolve: ((ack: unknown) => void) | undefined
      socket.emit.mockImplementation((_event, payload, ack) => {
        if (payload.limit === 1) resolve = ack
        else
          ack?.({
            ok: true,
            result: {
              messages: [],
              latestSequence: 0,
              currentUserId: '1',
            },
          })
      })
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      const onMessage = vi.fn()
      const subscription = await client.subscribe(
        'project-1',
        undefined,
        0,
        onMessage,
      )
      const receive = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:message:created',
      )![1]
      receive({ ...message, traceRef: 'opaque', traceState: 'restricted' })
      await vi.waitFor(() => expect(resolve).toBeTypeOf('function'))
      if (interruption === 'newer-message')
        receive({ ...message, status: 'failed' })
      else subscription.unsubscribe()
      const replacement =
        interruption === 'newer-subscription'
          ? await client.subscribe('project-1', undefined, 0, vi.fn())
          : undefined
      const calls = onMessage.mock.calls.length
      resolve!({
        ok: true,
        result: {
          messages: [
            { ...message, runtimeAddress: { deviceId: 'old', taskId: 'old' } },
          ],
          latestSequence: 7,
          currentUserId: '1',
        },
      })
      await vi.waitFor(() =>
        expect(
          socket.emit.mock.calls.filter(
            ([event]) => event === 'wework:project_chat:unsubscribe',
          ),
        ).toHaveLength(
          interruption === 'unsubscribe'
            ? 2
            : interruption === 'newer-subscription'
              ? 1
              : 0,
        ),
      )
      expect(onMessage).toHaveBeenCalledTimes(calls)
      replacement?.unsubscribe()
    },
  )

  it('sends text over the socket with an idempotency key', async () => {
    socket.emit.mockImplementation((event, payload, ack) => {
      expect(event).toBe('wework:project_chat:message:send')
      expect(payload).toMatchObject({
        projectId: 'project-1',
        taskId: 'task-1',
        clientMessageId: 'client-1',
        content: 'hello',
      })
      ack({ ok: true, result: message })
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    await expect(
      client.send({
        projectId: 'project-1',
        taskId: 'task-1',
        clientMessageId: 'client-1',
        text: 'hello',
      }),
    ).resolves.toEqual(message)
  })

  it('rejects assistant provenance on the unverified room transport', async () => {
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    await expect(
      client.send({
        projectId: 'project-1',
        taskId: 'task-1',
        clientMessageId: 'client-1',
        text: 'hello',
        assistantSource: { deviceId: 'device', taskId: 'task' },
      }),
    ).rejects.toThrow(
      'Assistant publication provenance requires the activity transport',
    )
    expect(socket.emit).not.toHaveBeenCalled()
  })

  it('routes transcript invalidations only to observers of the same project and issue', async () => {
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const scope = { projectId: 'project-1', itemId: 'issue-1' }
    const onChange = vi.fn()
    const stop = await client.subscribeRuntimeTranscriptChanges!(scope, onChange)
    const handlers = socket.on.mock.calls.filter(
      ([event]) => event === 'wework:project_chat:runtime_transcript_changed',
    )
    expect(handlers).toHaveLength(1)
    const handler = handlers[0]![1]
    handler({ ...scope, projectId: 'other-project' })
    handler({ ...scope, itemId: 'other-issue' })
    handler(scope)
    stop()
    handler(scope)
    expect(onChange).toHaveBeenCalledExactlyOnceWith(scope)
  })

  it('subscribes to loop-item invalidation events on the authenticated user socket', async () => {
    const debug = vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const onChange = vi.fn()
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    const unsubscribe = await client.subscribeLoopItemChanges!(onChange)

    expect(ensureConnected).toHaveBeenCalled()
    const handler = socket.on.mock.calls.find(
      ([event]) => event === 'wework:loop_item:changed',
    )?.[1]
    expect(handler).toBeTypeOf('function')
    const event = {
      projectId: 'project-1',
      itemId: 'issue-1',
      version: 3,
      reason: 'user_update',
      ignoredPayload: 'unrecorded secret',
    }
    handler(event)
    expect(onChange).toHaveBeenCalledWith(event)
    expect(debug).toHaveBeenCalledOnce()
    expect(debug.mock.calls[0]?.[1]).toEqual({
      projectId: event.projectId,
      itemId: event.itemId,
      version: event.version,
      reason: event.reason,
    })
    expect(JSON.stringify(debug.mock.calls)).not.toContain(event.ignoredPayload)
    unsubscribe()
    expect(socket.off).toHaveBeenCalledWith('wework:loop_item:changed', handler)
  })

  it('receives buffered invalidations delivered before connection readiness resolves', async () => {
    vi.spyOn(console, 'debug').mockImplementation(() => undefined)
    const listeners = new Map<string, (event: LoopItemChangedEvent) => void>()
    socket.on.mockImplementation((event, handler) =>
      listeners.set(event, handler),
    )
    let finishConnection!: () => void
    ensureConnected.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finishConnection = resolve
      }),
    )
    const onChange = vi.fn()
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const event: LoopItemChangedEvent = {
      projectId: 'project-1',
      itemId: 'issue-1',
      version: 3,
      reason: 'user_update',
    }

    const pending = client.subscribeLoopItemChanges!(onChange)
    listeners.get('wework:loop_item:changed')?.(event)
    finishConnection()
    const unsubscribe = await pending
    unsubscribe()

    expect(onChange).toHaveBeenCalledExactlyOnceWith(event)
  })

  it('removes the invalidation listener when connection readiness rejects', async () => {
    const listeners = new Map<string, (event: LoopItemChangedEvent) => void>()
    socket.on.mockImplementation((event, handler) =>
      listeners.set(event, handler),
    )
    socket.off.mockImplementation((event, handler) => {
      if (listeners.get(event) === handler) listeners.delete(event)
    })
    const connectionError = new Error('Connection failed')
    ensureConnected.mockRejectedValueOnce(connectionError)
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    await expect(client.subscribeLoopItemChanges!(vi.fn())).rejects.toBe(
      connectionError,
    )

    expect(listeners.has('wework:loop_item:changed')).toBe(false)
    expect(socket.off).toHaveBeenCalledWith(
      'wework:loop_item:changed',
      expect.any(Function),
    )
  })

  it('uses the authorized reconnect page directly and still authorizes live projections', async () => {
    const room = {
      ...message,
      traceRef: 'source',
      traceState: 'restricted' as const,
      runtimeAddress: null,
    }
    const initial = {
      ...room,
      traceState: 'available' as const,
      runtimeAddress: { deviceId: 'owned-device', taskId: 'native-task' },
      content: 'private native content',
      metadata: { runtime_event_sequence: '42' },
      updatedAt: '2026-08-04T00:00:00Z',
    }
    const refreshed = {
      ...room,
      content: '',
      metadata: { public_execution_reply: 'Published progress' },
    }
    const another = {
      ...refreshed,
      messageId: 'message-8',
      sequenceNumber: 8,
      traceRef: 'another-source',
    }
    const newer = {
      ...another,
      content: 'Newer authorized progress',
      metadata: { public_execution_reply: 'Newer published progress' },
      updatedAt: '2026-08-04T00:00:00Z',
    }
    socket.emit
      .mockImplementationOnce((_event, _payload, ack) =>
        ack({
          ok: true,
          result: { messages: [initial, newer], latestSequence: 8, currentUserId: '1' },
        }),
      )
      .mockImplementationOnce((event, payload, ack) => {
        expect(event).toBe('wework:project_chat:subscribe')
        expect(payload.afterSequence).toBe(0)
        expect(payload.messageId).toBeUndefined()
        ack({
          ok: true,
          result: { messages: [refreshed, another], latestSequence: 8, currentUserId: '1' },
        })
      })
    const onMessage = vi.fn()
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    await client.subscribe('project-1', undefined, 0, onMessage)
    const connectHandler = socket.on.mock.calls.find(([event]) => event === 'connect')![1]
    connectHandler()

    await vi.waitFor(() =>
      expect(onMessage.mock.calls).toEqual([
        [{
          ...refreshed,
          updatedAt: initial.updatedAt,
          metadata: { ...refreshed.metadata, runtime_event_sequence: '42' },
        }],
        [newer],
      ]),
    )
    expect(socket.emit).toHaveBeenCalledTimes(2)

    const next = {
      ...room,
      sender: { type: 'agent' as const, id: 'stand-in:1', name: 'AI' },
      actorUserId: '1',
      metadata: { runtime_event_sequence: '43' },
      updatedAt: '2026-08-05T00:00:00Z',
    }
    const verified = {
      ...next,
      actorDisplayName: 'Ada',
      sender: { ...next.sender, name: 'Private reviewer' },
      traceState: 'available' as const,
      metadata: { ...next.metadata, public_execution_reply: 'Verified live reply' },
    }
    socket.emit.mockImplementationOnce((_event, payload, ack) => {
      expect(payload.messageId).toBe(next.messageId)
      expect(payload.limit).toBe(1)
      ack({
        ok: true,
        result: { messages: [verified], latestSequence: 8, currentUserId: '1' },
      })
    })
    const created = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    created(next)
    await vi.waitFor(() => expect(onMessage).toHaveBeenLastCalledWith(verified))
    expect(socket.emit).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['available', false],
    ['restricted', false],
    ['available', true],
  ] as const)(
    'resolves a running room update when its initial page arrives late (%s, one-shot %s)',
    async (traceState, waitForSource) => {
      const live: ProjectChatMessage = {
        ...message,
        taskId: 'issue-1',
        sender: { type: 'agent', id: '12', name: 'Agent' },
        type: 'agent_chunk',
        status: 'streaming',
        traceRef: 'source',
        traceState: 'restricted',
        runtimeAddress: null,
        content: '',
        metadata: { contentMode: 'snapshot' },
        updatedAt: '2026-08-04T00:00:00Z',
      }
      const page: ProjectChatMessage = {
        ...live,
        updatedAt: message.updatedAt,
        traceState: 'available',
        runtimeAddress: { deviceId: 'owned-device', taskId: 'native-task' },
        metadata: { workflow_task_title: 'Old title' },
      }
      const response = (row: ProjectChatMessage) => ({
        ok: true,
        result: { messages: [row], latestSequence: 7, currentUserId: '1' },
      })
      const onMessage = vi.fn()
      const onChunk = vi.fn()
      const onVerifiedMessage = vi.fn()
      let settled = false
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      const subscription = client.subscribe('project-1', 'issue-1', 0, onMessage, onChunk, {
        onVerifiedMessage,
        ...(waitForSource ? { waitForSourceRootId: live.messageId } : {}),
      }).then(result => {
        settled = true
        return result
      })
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
      const chunk = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:agent:chunk'
      )![1]
      chunk(live)
      expect(onChunk).toHaveBeenCalledWith(live)
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
      socket.emit.mock.calls[0][2](response(page))
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(3))
      if (waitForSource) expect(settled).toBe(false)
      else {
        const { snapshot } = await subscription
        expect(snapshot.messages).toEqual([live])
        expect(snapshot.supersededMessageIds).toEqual([live.messageId])
      }
      // The old exact read may arrive after the page, but only the current one
      // may resolve the latest room update.
      socket.emit.mock.calls[1][2](response(page))
      const resolved: ProjectChatMessage = {
        ...live,
        traceState,
        runtimeAddress: traceState === 'available' ? page.runtimeAddress : null,
        metadata: traceState === 'available' ? { workflow_task_title: 'Reviewer task' } : {},
      }
      socket.emit.mock.calls[2][2](response(resolved))
      const verified = { ...resolved, metadata: { ...live.metadata, ...resolved.metadata } }
      await vi.waitFor(() => expect(onVerifiedMessage.mock.calls).toEqual([[verified, 'source']]))
      expect(onMessage).not.toHaveBeenCalled()
      const subscribed = await subscription
      if (waitForSource) expect(subscribed.snapshot.messages).toEqual([verified])
      subscribed.unsubscribe()
    }
  )

  it.each(['obsolete-first', 'current-first'] as const)(
    'one-shot waits for the current thread source when the read is replaced (%s)',
    async order => {
      const live: ProjectChatMessage = {
        ...message,
        taskId: 'issue-1',
        sender: { type: 'agent', id: '12', name: 'Agent' },
        status: 'streaming',
        traceRef: 'source',
        traceState: 'restricted',
        runtimeAddress: null,
        content: '',
        updatedAt: '2026-08-04T00:00:00Z',
      }
      const response = (row: ProjectChatMessage) => ({
        ok: true,
        result: { messages: [row], latestSequence: 7, currentUserId: '1' },
      })
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      let settled = false
      const subscription = client.subscribe('project-1', 'issue-1', 0, vi.fn(), undefined, {
        waitForSourceRootId: live.messageId,
      }).then(result => {
        settled = true
        return result
      })
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
      const receive = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:message:created',
      )![1]
      receive(live)
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
      socket.emit.mock.calls[0][2](response({ ...live, updatedAt: message.updatedAt }))
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(3))
      const newer = { ...live, updatedAt: '2026-08-05T00:00:00Z' }
      receive(newer)
      // A different thread must not extend this action's wait.
      receive({ ...newer, messageId: 'other', rootMessageId: 'other-root' })
      // The action only consumes rows from the returned page.
      receive({ ...newer, messageId: 'new-reply', rootMessageId: live.messageId })
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(6))
      const verified: ProjectChatMessage = {
        ...newer,
        traceState: 'available',
        runtimeAddress: { deviceId: 'owned-device', taskId: 'current-task' },
        metadata: { workflow_task_title: 'Current title' },
      }
      if (order === 'obsolete-first') {
        socket.emit.mock.calls[2][2](response(live))
        await Promise.resolve()
        expect(settled).toBe(false)
      }
      socket.emit.mock.calls[3][2](response(verified))
      const result = await subscription
      expect(result.snapshot.messages).toEqual([verified])
      result.unsubscribe()
      socket.emit.mock.calls[1][2](response(live))
      if (order === 'current-first') socket.emit.mock.calls[2][2](response(live))
      socket.emit.mock.calls[4][2](response({ ...newer, messageId: 'other' }))
      socket.emit.mock.calls[5][2](response({ ...newer, messageId: 'new-reply' }))
    },
  )

  it('returns the authoritative page without waiting for the obsolete exact read', async () => {
    const live: ProjectChatMessage = {
      ...message,
      taskId: 'issue-1',
      sender: { type: 'agent', id: '12', name: 'Agent' },
      status: 'streaming',
      traceRef: 'source',
      traceState: 'restricted',
      runtimeAddress: null,
      updatedAt: '2026-08-04T00:00:00Z',
    }
    const current: ProjectChatMessage = {
      ...live,
      traceState: 'available',
      runtimeAddress: { deviceId: 'owned-device', taskId: 'current-task' },
      updatedAt: '2026-08-05T00:00:00Z',
    }
    const response = (row: ProjectChatMessage) => ({
      ok: true,
      result: { messages: [row], latestSequence: 7, currentUserId: '1' },
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const subscription = client.subscribe('project-1', 'issue-1', 0, vi.fn(), undefined, {
      waitForSourceRootId: live.messageId,
    })
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
    const receive = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    receive(live)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
    socket.emit.mock.calls[0][2](response(current))
    const result = await subscription
    expect(result.snapshot.messages).toEqual([current])
    result.unsubscribe()
    socket.emit.mock.calls[1][2](response(live))
  })

  it('bounds a one-shot wait across replacement reads by the original deadline', async () => {
    vi.useFakeTimers()
    try {
      const live: ProjectChatMessage = {
        ...message,
        taskId: 'issue-1',
        sender: { type: 'agent', id: '12', name: 'Agent' },
        status: 'streaming',
        traceRef: 'source',
        traceState: 'restricted',
        runtimeAddress: null,
        content: '',
        updatedAt: '2026-08-04T00:00:00Z',
      }
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      const result = client
        .subscribe('project-1', 'issue-1', 0, vi.fn(), undefined, {
          waitForSourceRootId: live.messageId,
        })
        .catch(error => error)
      await vi.advanceTimersByTimeAsync(0)
      const receive = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:message:created',
      )![1]
      receive(live)
      await vi.advanceTimersByTimeAsync(0)
      socket.emit.mock.calls[0][2]({
        ok: true,
        result: { messages: [live], latestSequence: 7, currentUserId: '1' },
      })
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(10_000)
      receive({ ...live, updatedAt: '2026-08-05T00:00:00Z' })
      await vi.advanceTimersByTimeAsync(0)
      expect(socket.emit).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await result).toMatchObject({ message: 'Project chat thread source timed out' })
      expect(socket.off).toHaveBeenCalledWith(
        'wework:project_chat:message:created',
        expect.any(Function),
      )
      await vi.advanceTimersByTimeAsync(15_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['available', 'restricted', 'denied', 'failed'] as const)(
    'reauthorizes a live completion after an older page for access %s',
    async (access) => {
      const completed: ProjectChatMessage = {
        ...message,
        taskId: 'issue-1',
        sender: { type: 'agent', id: '12', name: 'Agent' },
        traceRef: 'source',
        traceState: 'restricted',
        runtimeAddress: null,
        content: '',
        metadata: { runtime_event_sequence: '42' },
      }
      const pending: ProjectChatMessage = {
        ...completed,
        status: 'pending',
        traceState: 'available',
        runtimeAddress: { deviceId: 'owned-device', taskId: 'native-task' },
        metadata: { runtime_event_sequence: '41' },
      }
      const verified: ProjectChatMessage = {
        ...completed,
        traceState: access === 'available' ? 'available' : 'restricted',
        runtimeAddress: access === 'available' ? pending.runtimeAddress : null,
        metadata: { ...completed.metadata, public_execution_reply: 'Completed reply' },
      }
      const reply = (row: ProjectChatMessage) => ({
        ok: true,
        result: { messages: [row], latestSequence: 7, currentUserId: '1' },
      })
      const errors = {
        denied: { code: 'FORBIDDEN', message: 'Access revoked' },
        failed: { code: 'DATABASE_ERROR', message: 'Read failed' },
      }
      const error = access === 'denied' || access === 'failed' ? errors[access] : undefined
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      socket.emit
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce((_event, _payload, ack) =>
          ack(error ? { ok: false, error } : reply(verified)),
        )
      const onMessage = vi.fn()
      const client = createProjectChatClient({
        socketBaseUrl: 'https://cloud.example.com',
        socketPath: '/socket.io',
        getToken: () => 'token',
      })
      const subscription = client.subscribe('project-1', 'issue-1', 0, onMessage)
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
      const receive = socket.on.mock.calls.find(
        ([event]) => event === 'wework:project_chat:message:created',
      )![1]
      receive(completed)
      await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
      socket.emit.mock.calls[0][2](reply(pending))
      await subscription
      socket.emit.mock.calls[1][2](reply({
        ...verified,
        metadata: { ...completed.metadata, public_execution_reply: 'Superseded reply' },
      }))
      if (error) {
        await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
        expect(onMessage.mock.calls).toEqual([[completed]])
      } else {
        await vi.waitFor(() => expect(onMessage.mock.calls).toEqual([[completed], [verified]]))
      }
      if (access === 'failed') {
        const another = { ...message, taskId: 'issue-1', messageId: 'message-8' }
        receive(another)
        expect(onMessage).toHaveBeenLastCalledWith(another)
      }
      expect(socket.emit).toHaveBeenCalledTimes(3)
    },
  )

  it('reauthorizes a missing reply when a completed page supersedes its exact source read', async () => {
    const live: ProjectChatMessage = {
      ...message,
      taskId: 'issue-1',
      sender: { type: 'agent', id: '12', name: 'Agent' },
      status: 'completed',
      traceRef: 'source',
      traceState: 'restricted',
      runtimeAddress: null,
      content: '',
      metadata: { runtime_event_sequence: '42' },
    }
    const page: ProjectChatMessage = {
      ...live,
      traceState: 'available',
      runtimeAddress: { deviceId: 'owned-device', taskId: 'native-task' },
    }
    const response = (row: ProjectChatMessage) => ({
      ok: true,
      result: { messages: [row], latestSequence: 7, currentUserId: '1' },
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const onMessage = vi.fn()
    const subscription = client.subscribe('project-1', 'issue-1', 0, onMessage)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
    const receive = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    receive(live)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
    socket.emit.mock.calls[0][2](response(page))
    await subscription
    socket.emit.mock.calls[1][2](response({
      ...page,
      metadata: { ...page.metadata, public_execution_reply: 'Superseded reply' },
    }))

    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(3))
    expect(socket.emit.mock.calls[2][1]).toMatchObject({ messageId: live.messageId, limit: 1 })
    expect(onMessage.mock.calls).toEqual([[live]])
    const authorized = {
      ...page,
      metadata: { ...page.metadata, public_execution_reply: 'Verified reply' },
    }
    socket.emit.mock.calls[2][2](response(authorized))
    await vi.waitFor(() => expect(onMessage.mock.calls).toEqual([[live], [authorized]]))
  })

  it('reauthorizes a completion after successive pages supersede its source reads', async () => {
    const live: ProjectChatMessage = {
      ...message,
      taskId: 'issue-1',
      sender: { type: 'agent', id: '12', name: 'Agent' },
      status: 'completed',
      traceRef: 'source',
      traceState: 'restricted',
      runtimeAddress: null,
      content: '',
      metadata: { runtime_event_sequence: '42' },
    }
    const page: ProjectChatMessage = {
      ...live,
      traceState: 'available',
      runtimeAddress: { deviceId: 'owned-device', taskId: 'native-task' },
    }
    const response = (row: ProjectChatMessage) => ({
      ok: true,
      result: { messages: [row], latestSequence: 7, currentUserId: '1' },
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    const onMessage = vi.fn()
    const subscription = client.subscribe('project-1', 'issue-1', 0, onMessage)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(1))
    const receive = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    receive(live)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
    socket.emit.mock.calls[0][2](response(page))
    await subscription
    socket.emit.mock.calls[1][2](response({
      ...page,
      metadata: { ...page.metadata, public_execution_reply: 'Superseded reply' },
    }))

    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(3))
    socket.on.mock.calls.find(([event]) => event === 'connect')![1]()
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(4))
    socket.emit.mock.calls[3][2](response(page))
    socket.emit.mock.calls[2][2](response({
      ...page,
      metadata: { ...page.metadata, public_execution_reply: 'Superseded again' },
    }))
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(5))
    expect(socket.emit.mock.calls[4][1]).toMatchObject({ messageId: live.messageId, limit: 1 })
    expect(onMessage.mock.calls).toEqual([[live], [page]])
    const authorized = {
      ...page,
      metadata: { ...page.metadata, public_execution_reply: 'Verified reply' },
    }
    socket.emit.mock.calls[4][2](response(authorized))
    await vi.waitFor(() => expect(onMessage.mock.calls).toEqual([[live], [page], [authorized]]))
  })

  it('recovers a completed Issue reply when reconnect supersedes its exact source read', async () => {
    const live: ProjectChatMessage = {
      ...message,
      taskId: 'issue-1',
      sender: { type: 'agent', id: '12', name: 'Agent' },
      traceRef: 'source',
      traceState: 'restricted',
      runtimeAddress: null,
      content: '',
      metadata: { runtime_event_sequence: '42' },
    }
    const page: ProjectChatMessage = { ...live, traceState: 'available' }
    const response = (messages: ProjectChatMessage[]) => ({
      ok: true,
      result: { messages, latestSequence: 7, currentUserId: '1' },
    })
    socket.emit.mockImplementationOnce((_event, _payload, ack) => ack(response([])))
    const onMessage = vi.fn()
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })
    await client.subscribe('project-1', 'issue-1', 0, onMessage)
    const receive = socket.on.mock.calls.find(
      ([event]) => event === 'wework:project_chat:message:created',
    )![1]
    receive(live)
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(2))
    socket.on.mock.calls.find(([event]) => event === 'connect')![1]()
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(3))
    socket.emit.mock.calls[2][2](response([page]))
    await vi.waitFor(() => expect(socket.emit).toHaveBeenCalledTimes(4))
    expect(socket.emit.mock.calls[3][1]).toMatchObject({
      taskId: 'issue-1',
      messageId: live.messageId,
      limit: 1,
    })
    socket.emit.mock.calls[1][2](response([{
      ...page,
      metadata: { ...live.metadata, public_execution_reply: 'Superseded reply' },
    }]))
    const authorized = {
      ...page,
      metadata: { ...live.metadata, public_execution_reply: 'Completed Issue reply' },
    }
    socket.emit.mock.calls[3][2](response([authorized]))
    await vi.waitFor(() => expect(onMessage.mock.calls).toEqual([[live], [page], [authorized]]))
  })

  it('keeps the server room while a newer overlapping subscription is active', async () => {
    socket.emit.mockImplementation((event, _payload, ack) => {
      if (event === 'wework:project_chat:subscribe') {
        ack({
          ok: true,
          result: { messages: [], latestSequence: 0, currentUserId: '1' },
        })
      }
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    const first = await client.subscribe('project-1', 'task-1', 0, vi.fn())
    const second = await client.subscribe('project-1', 'task-1', 0, vi.fn())

    first.unsubscribe()
    expect(socket.emit).not.toHaveBeenCalledWith(
      'wework:project_chat:unsubscribe',
      expect.anything(),
    )

    second.unsubscribe()
    expect(socket.emit).toHaveBeenCalledWith(
      'wework:project_chat:unsubscribe',
      {
        projectId: 'project-1',
        taskId: 'task-1',
      },
    )
  })

  it('starts a server-owned streaming AI response', async () => {
    socket.emit.mockImplementation((event, payload, ack) => {
      expect(event).toBe('wework:project_chat:agent:start')
      expect(payload).toMatchObject({
        projectId: 'project-1',
        triggerMessageId: 'message-7',
        agentId: '12',
        runtimeTaskId: 'runtime-task-1',
      })
      ack({ ok: true, result: message })
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    await expect(
      client.startAgentResponse({
        projectId: 'project-1',
        triggerMessageId: 'message-7',
        agentId: '12',
        runtimeDeviceId: 'device-1',
        runtimeTaskId: 'runtime-task-1',
      }),
    ).resolves.toEqual(message)
  })

  it('continues the native Wegent Task bound to a board reply', async () => {
    socket.emit.mockImplementation((event, payload, ack) => {
      expect(event).toBe('wework:project_chat:comment:execute')
      expect(payload).toEqual({
        projectId: 'project-1',
        taskId: 'task-1',
        triggerMessageId: 'message-7',
        agentId: '12',
        attachmentIds: [9],
      })
      ack({ ok: true, result: [{ ...message, agentId: '12' }] })
    })
    const client = createProjectChatClient({
      socketBaseUrl: 'https://cloud.example.com',
      socketPath: '/socket.io',
      getToken: () => 'token',
    })

    await expect(
      client.continueWegentTask!({
        projectId: 'project-1',
        taskId: 'task-1',
        triggerMessageId: 'message-7',
        agentId: '12',
        attachmentIds: [9],
      }),
    ).resolves.toEqual({ ...message, agentId: '12' })
  })
})

it('requests comment execution using only the saved project comment identity', async () => {
  socket.emit.mockImplementation((event, payload, ack) => {
    expect(event).toBe('wework:project_chat:comment:execute')
    expect(payload).toEqual({
      projectId: 'p',
      taskId: 't',
      triggerMessageId: 'm',
      attachmentIds: [9],
    })
    ack({ ok: true, result: [message] })
  })
  const client = createProjectChatClient({
    socketBaseUrl: 'https://cloud.example.com',
    socketPath: '/socket.io',
    getToken: () => 'token',
  })
  await expect(
    client.executeTaskComment!({
      projectId: 'p',
      taskId: 't',
      triggerMessageId: 'm',
      attachmentIds: [9],
    }),
  ).resolves.toEqual([message])
})
