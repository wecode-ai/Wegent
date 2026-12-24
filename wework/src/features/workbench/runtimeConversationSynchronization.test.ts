// @vitest-environment node

import { afterEach, expect, test, vi } from 'vitest'
import type { RuntimeTaskAddress, RuntimeTranscriptResponse } from '@/types/api'
import {
  applyRuntimeConversationAction,
  cacheRuntimeConversationQueuedMessages,
  clearRuntimeConversationCacheForTests,
  evictRuntimeConversation,
  getRuntimeConversationLoadedRanges,
  getRuntimeConversationHandoffSegments,
  setRuntimeConversationHandoffSegments,
  getRuntimeConversationTurns,
  subscribeRuntimeConversation,
  syncRuntimeConversationDeviceAliases,
} from './runtimeConversationCache'
import {
  readRuntimeThreadConversation,
  synchronizeRuntimeConversation,
} from './runtimeConversationSynchronization'

const address = { deviceId: 'device', taskId: 'sync-task' }
const response = (content: string): RuntimeTranscriptResponse => ({
  runtime: 'codex',
  workspacePath: '/workspace',
  messages: [],
  running: true,
  turns: [
    {
      id: 'turn',
      status: 'streaming',
      position: 10,
      items: [
        {
          id: 'text',
          type: 'assistant_text',
          position: 10,
          content,
        },
      ],
    },
  ],
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(clearRuntimeConversationCacheForTests)

test('retains earlier cached turns before a partial frozen page when switching to Codex', async () => {
  const turn = (id: string, index: number) => ({
    id,
    status: 'done',
    messageIndex: index,
    position: index,
    items: [{ type: 'assistant_text' as const, id: id + '-answer', content: id }],
  })
  const first = turn('first', 0)
  const second = turn('second', 2)
  await synchronizeRuntimeConversation(
    async () => ({ ...response(''), runtime: 'claude_code', turns: [first, second] }),
    address
  )
  await synchronizeRuntimeConversation(
    async () => ({
      ...response(''),
      threadId: 'new',
      turns: [
        { ...second, sessionOffset: -1 },
        { ...turn('current', 0), messageIndex: undefined },
      ],
    }),
    address
  )
  expect(getRuntimeConversationTurns(address).map(t => t.id)).toEqual([
    'first',
    'second',
    'current',
  ])
  await synchronizeRuntimeConversation(
    async () => ({
      ...response(''),
      runtime: 'claude_code',
      turns: [second, turn('current', 4), turn('next', 6)],
    }),
    address
  )
  expect(getRuntimeConversationTurns(address).map(t => t.id)).toEqual([
    'first',
    'second',
    'current',
    'next',
  ])
})

test('merges a switch during a slow snapshot and only reuses complete handoff history', async () => {
  const segment = (segmentSeq: number) => ({
    taskId: address.taskId,
    segmentSeq,
    segmentId: String(segmentSeq),
    runtime: 'codex' as const,
    modelLabel: 'Example',
    executionState: 'completed' as const,
    handoffReason: 'provider_switch',
    startedAt: segmentSeq,
  })
  const started = deferred<boolean>()
  const pending = deferred<RuntimeTranscriptResponse>()
  const slow = synchronizeRuntimeConversation(async () => {
    started.resolve(true)
    return pending.promise
  }, address)
  await started.promise
  setRuntimeConversationHandoffSegments(address, [{ ...segment(1), endedAt: 2 }, segment(2)])
  pending.resolve({ ...response('previous'), handoffSegments: [segment(0), segment(1)] })
  await slow
  expect(getRuntimeConversationHandoffSegments(address)).toEqual([
    segment(0),
    { ...segment(1), endedAt: 2 },
    segment(2),
  ])
  await synchronizeRuntimeConversation(async request => {
    expect(request.knownCompletedHandoffSegmentId).toBe('2')
    return response('latest')
  }, address)
  expect(getRuntimeConversationHandoffSegments(address)).toHaveLength(3)
  const failed = { ...segment(3), firstTurnId: 'old', executionState: 'failed' as const }
  setRuntimeConversationHandoffSegments(address, [failed])
  setRuntimeConversationHandoffSegments(address, [{ ...failed, executionState: 'running' }])
  expect(getRuntimeConversationHandoffSegments(address).at(-1)).toEqual(failed)
  const retry = {
    ...segment(3),
    firstTurnId: 'retry',
    handoffMeta: { retryAttempt: 1 },
    executionState: 'running' as const,
  }
  setRuntimeConversationHandoffSegments(address, [retry])
  setRuntimeConversationHandoffSegments(address, [failed])
  expect(getRuntimeConversationHandoffSegments(address).at(-1)).toEqual(retry)
})

test.each([
  undefined,
  { projectId: 'project', issueId: 'another-issue' },
  { projectId: 'another-project', issueId: 'issue' },
])('keeps a scoped Issue read independent from an in-flight read in %j', async firstScope => {
  const pending = deferred<RuntimeTranscriptResponse>()
  const firstRead = vi.fn(() => pending.promise)
  const first = synchronizeRuntimeConversation(firstRead, {
    ...address,
    ...(firstScope ? { projectSession: firstScope } : {}),
  })
  await vi.waitFor(() => expect(firstRead).toHaveBeenCalledTimes(1))
  const issueRead = vi.fn().mockRejectedValue(new Error('Scoped history read failed'))
  const issue = synchronizeRuntimeConversation(issueRead, {
    ...address,
    projectSession: { projectId: 'project', issueId: 'issue' },
  })
  const failed = expect(issue).rejects.toThrow('Scoped history read failed')
  pending.resolve(response('The cached transcript is retained'))
  await first
  await failed
  expect(issueRead).toHaveBeenCalledExactlyOnceWith(
    {
      ...address,
      projectSession: { projectId: 'project', issueId: 'issue' },
    },
    { signal: expect.any(AbortSignal) }
  )
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    content: 'The cached transcript is retained',
  })
})

test('keeps the started native turn when an earlier user-only snapshot resolves', async () => {
  const user = { id: 'user', role: 'user' as const, content: 'Start a child agent' }
  applyRuntimeConversationAction(address, { type: 'user_added', message: user })
  const pending = deferred<RuntimeTranscriptResponse>()
  const read = vi.fn(() => pending.promise)
  const hydration = synchronizeRuntimeConversation(read, address)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  applyRuntimeConversationAction(address, {
    type: 'assistant_started',
    subtaskId: 'native-turn',
    clientUserMessageId: user.id,
  })
  pending.resolve({
    ...response(''),
    turns: [],
    messages: [user],
  })
  await hydration
  expect(getRuntimeConversationTurns(address)[0]).toMatchObject({
    id: 'native-turn',
    status: 'streaming',
  })
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    type: 'user_message',
    message: { subtaskId: 'native-turn', turnId: 'native-turn' },
  })
  applyRuntimeConversationAction(address, {
    type: 'block_created',
    subtaskId: 'native-turn',
    block: {
      id: 'child-reasoning',
      subtaskId: 'native-turn',
      type: 'thinking',
      content: 'Child reasoning',
      parentToolUseId: 'child',
      status: 'done',
      createdAt: 1,
    },
  })
  expect(getRuntimeConversationTurns(address)[0].items).toContainEqual(
    expect.objectContaining({ id: 'child-reasoning' })
  )
})

test('removes explicit superseded turns and rejects their late live events', async () => {
  await synchronizeRuntimeConversation(
    async () => ({ ...response('Old'), threadId: 'thread' }),
    address
  )
  await synchronizeRuntimeConversation(
    async () => ({
      ...response('Empty'),
      threadId: 'thread',
      turns: [],
      supersededTurnIds: ['turn'],
    }),
    address
  )
  expect(getRuntimeConversationTurns(address)).toEqual([])
  applyRuntimeConversationAction(address, { type: 'assistant_started', subtaskId: 'turn' })
  expect(getRuntimeConversationTurns(address)).toEqual([])
  await synchronizeRuntimeConversation(
    async () => ({ ...response('New branch'), threadId: 'new' }),
    address
  )
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'New branch' })
})

test('matches superseded Claude turns against this window on ordinary pagination', async () => {
  const claude = { ...address, runtime: 'claude_code' }
  const initial = { ...response('Original reply'), runtime: 'claude_code' }
  await synchronizeRuntimeConversation(async () => initial, claude)
  const older = vi.fn(async () => ({
    ...initial,
    turns: [{ ...initial.turns[0], id: 'older' }],
    supersededTurnIds: ['turn'],
  }))

  await synchronizeRuntimeConversation(older, claude, { beforeCursor: 'offset:10' })

  expect(older).toHaveBeenCalledExactlyOnceWith(
    { ...claude, beforeCursor: 'offset:10', reconcileSupersededTurnIds: ['turn'] },
    { signal: expect.any(AbortSignal) }
  )
  expect(getRuntimeConversationTurns(claude).map(turn => turn.id)).toEqual(['older'])
  applyRuntimeConversationAction(claude, { type: 'assistant_started', subtaskId: 'turn' })
  expect(getRuntimeConversationTurns(claude).map(turn => turn.id)).toEqual(['older'])
})

test('a retired turn cannot consume the next input or force a history scan for each summary', async () => {
  const history = [1, 2, 3].map(position => ({
    id: 'old-' + position,
    status: 'done' as const,
    position,
    items: [],
  }))
  await synchronizeRuntimeConversation(
    async () => ({ ...response(''), turns: history, supersededTurnIds: ['retired'] }),
    address
  )
  const previous = getRuntimeConversationTurns(address)
  const middle = previous[1]
  const read = vi.fn(() => middle)
  Object.defineProperty(previous, 1, { get: read })
  const input = {
    id: 'typed',
    role: 'user' as const,
    content: 'Manual',
    status: 'done' as const,
    createdAt: '',
  }
  applyRuntimeConversationAction(address, { type: 'user_added', message: input })
  applyRuntimeConversationAction(address, {
    type: 'assistant_error',
    subtaskId: 'retired',
    error: 'Late',
  })
  applyRuntimeConversationAction(address, {
    type: 'assistant_started',
    subtaskId: 'manual',
    clientUserMessageId: input.id,
  })
  cacheRuntimeConversationQueuedMessages(address, [
    { id: 'next', content: 'Next', createdAt: '', status: 'sending', deliveryMode: 'message' },
  ])
  for (const id of ['one', 'two']) {
    const message = { ...input, id, content: 'Summary ' + id }
    applyRuntimeConversationAction(address, { type: 'user_added', subtaskId: 'retired', message })
    applyRuntimeConversationAction(address, { type: 'user_added', subtaskId: id, message })
    applyRuntimeConversationAction(address, {
      type: 'assistant_started',
      subtaskId: id,
      clientUserMessageId: id,
    })
    const listener = vi.fn()
    const unsubscribe = subscribeRuntimeConversation(address, listener)
    applyRuntimeConversationAction(address, { type: 'user_added', subtaskId: id, message })
    unsubscribe()
    expect(listener).not.toHaveBeenCalled()
  }
  expect(read).not.toHaveBeenCalled()
  expect(
    getRuntimeConversationTurns(address)
      .slice(-3)
      .map(turn => turn.items[0]?.id)
  ).toEqual(['typed', 'one', 'two'])
})

test('reads the committed edit after an older transcript refresh has started', async () => {
  const claude = { ...address, runtime: 'claude_code' }
  const pending = deferred<RuntimeTranscriptResponse>()
  const read = vi
    .fn<
      (request: RuntimeTaskAddress & { refresh?: boolean }) => Promise<RuntimeTranscriptResponse>
    >()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce({
      ...response('Revised reply'),
      runtime: 'claude_code',
      turns: [{ ...response('Revised reply').turns[0], id: 'edit:revision' }],
      supersededTurnIds: ['turn'],
    })
  const olderRead = synchronizeRuntimeConversation(read, claude, { refresh: true })
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))

  const committedRead = synchronizeRuntimeConversation(read, claude, {
    refresh: true,
    refreshAfterTurnId: 'edit:revision',
  })
  pending.resolve({ ...response('Original reply'), runtime: 'claude_code' })
  await olderRead
  await committedRead

  expect(read).toHaveBeenCalledTimes(2)
  expect(read.mock.calls[1][0]).toEqual({ ...claude, refresh: true })
  expect(getRuntimeConversationTurns(claude).map(turn => turn.id)).toEqual(['edit:revision'])
})

test('a superseded alias read cannot switch the canonical conversation back to an old thread', async () => {
  const oldResponse = deferred<RuntimeTranscriptResponse>()
  const currentResponse = deferred<RuntimeTranscriptResponse>()
  const oldAddress = { ...address, deviceId: 'device-alias', threadId: 'old' }
  const currentAddress = { ...address, threadId: 'new' }
  const oldRead = vi.fn(() => oldResponse.promise)
  const currentRead = vi.fn(() => currentResponse.promise)
  const old = synchronizeRuntimeConversation(oldRead, oldAddress)
  const current = synchronizeRuntimeConversation(currentRead, currentAddress)
  await vi.waitFor(() => {
    expect(oldRead).toHaveBeenCalledTimes(1)
    expect(currentRead).toHaveBeenCalledTimes(1)
  })
  syncRuntimeConversationDeviceAliases([
    {
      id: 1,
      device_id: address.deviceId,
      socket_device_id: 'device-alias',
      runtime_instance_id: 'runtime',
      name: 'Local Executor',
      status: 'online',
      is_default: true,
      device_type: 'local',
      bind_shell: 'codex',
    },
  ])
  currentResponse.resolve({ ...response('Current branch'), threadId: 'new' })
  await current
  oldResponse.resolve({ ...response('Old branch'), threadId: 'old' })
  await old
  expect(getRuntimeConversationTurns(address)[0]?.items[0]).toMatchObject({
    content: 'Current branch',
  })
})

test('does not merge positions belonging to a replaced native thread', async () => {
  await synchronizeRuntimeConversation(
    async () => ({ ...response('Old branch'), threadId: 'old' }),
    address
  )
  const next = response('New branch')
  next.turns[0].items[0].id = 'new-text'
  await synchronizeRuntimeConversation(async () => ({ ...next, threadId: 'new' }), address)
  expect(getRuntimeConversationTurns(address)[0].items.map(item => item.id)).toEqual(['new-text'])
})

test('an older assistant address cannot cancel or erase the latest page during rotation', async () => {
  const assistant = { ...address, runtimeHandle: { origin: { type: 'stand_in_identity' } } }
  const pending = deferred<RuntimeTranscriptResponse>()
  const current = synchronizeRuntimeConversation(() => pending.promise, {
    ...assistant,
    threadId: 'current',
  })
  const older = response('Earlier')
  older.turns[0] = { ...older.turns[0], id: 'earlier', sessionOffset: -1 }
  older.turns[0].items[0].id = 'earlier-message'
  const previous = synchronizeRuntimeConversation(
    async () => ({ ...older, threadId: 'current' }),
    { ...assistant, threadId: 'previous' },
    { beforeCursor: 'previous-page' }
  )
  pending.resolve({ ...response('Latest'), threadId: 'current' })
  await Promise.all([current, previous])
  expect(getRuntimeConversationTurns(assistant).map(turn => turn.id)).toEqual(['earlier', 'turn'])
})

test('a cancelled assistant page cannot block or overwrite a new session', async () => {
  const assistant = { ...address, runtimeHandle: { origin: { type: 'stand_in_identity' } } }
  const controller = new AbortController()
  const page = deferred<RuntimeTranscriptResponse>()
  const read = vi.fn(() => page.promise)
  const previous = synchronizeRuntimeConversation(
    read,
    { ...assistant, threadId: 'previous' },
    { beforeCursor: 'previous-page', signal: controller.signal }
  )
  const cancelled = expect(previous).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce())
  const current = synchronizeRuntimeConversation(
    async () => ({ ...response('Latest'), threadId: 'current' }),
    { ...assistant, threadId: 'current' }
  )
  controller.abort()
  await cancelled
  await current
  page.resolve({ ...response('Stale'), threadId: 'previous' })
  await page.promise
  expect(getRuntimeConversationTurns(assistant)[0].items[0]).toMatchObject({ content: 'Latest' })
})

test('rejects an older in-flight read when a new thread identity takes its place', async () => {
  const first = deferred<RuntimeTranscriptResponse>()
  const read = vi
    .fn()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue({ ...response('New branch'), threadId: 'new' })
  const old = synchronizeRuntimeConversation(read, { ...address, threadId: 'old' })
  const oldResult = expect(old).rejects.toBeInstanceOf(Error)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  const current = synchronizeRuntimeConversation(read, { ...address, threadId: 'new' })
  first.resolve({ ...response('Stale branch'), threadId: 'old' })
  await oldResult
  await current
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'New branch' })
})

test('coalesces equivalent reads and commits live updates after the snapshot', async () => {
  const pending = deferred<RuntimeTranscriptResponse>()
  const read = vi.fn(() => pending.promise)
  const first = synchronizeRuntimeConversation(read, address, { limit: 5 })
  const second = synchronizeRuntimeConversation(read, address, { limit: 5 })
  expect(first).toBe(second)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  applyRuntimeConversationAction(address, { type: 'assistant_started', subtaskId: 'turn' })
  applyRuntimeConversationAction(address, {
    type: 'assistant_chunk',
    subtaskId: 'turn',
    itemId: 'text',
    content: 'Newest live output',
    contentMode: 'snapshot',
  })
  pending.resolve(response('Old history'))
  await first
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    content: 'Newest live output',
    position: 10,
  })
})

test('serializes competing page and recovery reads without blocking another task', async () => {
  const pending = deferred<RuntimeTranscriptResponse>()
  const read = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(response('Recovered'))
  const first = synchronizeRuntimeConversation(read, address, { limit: 5 })
  const second = synchronizeRuntimeConversation(read, address, { refresh: true })
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  await synchronizeRuntimeConversation(async () => response('Other task'), {
    ...address,
    taskId: 'other-task',
  })
  expect(read).toHaveBeenCalledTimes(1)
  pending.resolve(response('First page'))
  await Promise.all([first, second])
  expect(read).toHaveBeenCalledTimes(2)
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'Recovered' })
})

test('does not resurrect a task evicted while its history is loading', async () => {
  const pending = deferred<RuntimeTranscriptResponse>()
  const read = vi.fn(() => pending.promise)
  const request = synchronizeRuntimeConversation(read, address)
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
  evictRuntimeConversation(address)
  pending.resolve(response('Archived history'))
  await request
  expect(getRuntimeConversationTurns(address)).toEqual([])
})

test('releases the writer on failure so a later explicit recovery can proceed', async () => {
  await expect(
    synchronizeRuntimeConversation(async () => {
      throw new Error('Disconnected')
    }, address)
  ).rejects.toThrow('Disconnected')
  await synchronizeRuntimeConversation(async () => response('Recovered'), address)
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'Recovered' })
})

test('restores running runtime commands beside completed native history without cached text', async () => {
  await synchronizeRuntimeConversation(
    async () => ({
      ...response('Native answer'),
      running: false,
      turns: response('Native answer').turns.map(turn => ({ ...turn, status: 'completed' })),
      runtimeTurns: [
        {
          id: 'turn',
          status: 'completed',
          items: [
            {
              id: 'command',
              type: 'block',
              block: {
                id: 'command',
                type: 'tool',
                status: 'pending',
                tool_name: 'bash',
                tool_output: 'ready',
                render_payload: { kind: 'command_execution', status: 'inProgress' },
              },
            },
            response('Native answer').turns[0].items[0],
          ],
        },
      ],
    }),
    address
  )
  const turn = getRuntimeConversationTurns(address)[0]
  expect(turn.status).toBe('done')
  expect(turn.items.map(item => item.id)).toEqual(['command', 'text'])
  expect(turn.items[0]).toMatchObject({ block: { toolOutput: 'ready' } })
})

test('reading a child thread cannot replace or invalidate its parent task conversation', async () => {
  await synchronizeRuntimeConversation(
    async () => ({ ...response('Parent'), threadId: 'parent' }),
    address
  )
  const child = await readRuntimeThreadConversation(
    async () => ({ ...response('Child'), threadId: 'child' }),
    { ...address, threadId: 'child' }
  )
  expect(child.messages).toEqual([])
  expect(child.turns[0].items[0]).toMatchObject({ content: 'Child' })
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'Parent' })
  applyRuntimeConversationAction(address, {
    type: 'assistant_chunk',
    subtaskId: 'turn',
    itemId: 'text',
    content: ' continues',
  })
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    content: 'Parent continues',
  })
})

test('isolated search pages use canonical projection without adopting or overwriting live history', async () => {
  await synchronizeRuntimeConversation(
    async () => ({ ...response('Live parent'), threadId: 'parent' }),
    { ...address, threadId: 'parent' }
  )
  const read = vi.fn(async () => ({ ...response('Historical match'), threadId: 'historical' }))
  const historical = await synchronizeRuntimeConversation(
    read,
    { ...address, threadId: 'historical' },
    { isolated: true, beforeCursor: 'search-cursor', limit: 5 }
  )
  expect(read).toHaveBeenCalledExactlyOnceWith({
    ...address,
    threadId: 'historical',
    beforeCursor: 'search-cursor',
    limit: 5,
  })
  expect(historical.turns[0].items[0]).toMatchObject({ content: 'Historical match' })
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({ content: 'Live parent' })
  applyRuntimeConversationAction(address, {
    type: 'assistant_chunk',
    subtaskId: 'turn',
    itemId: 'text',
    content: ' continues',
  })
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    content: 'Live parent continues',
  })
})

test('isolated context paging neither queues behind nor supersedes a concurrent live snapshot', async () => {
  const pending = deferred<RuntimeTranscriptResponse>()
  const liveRead = vi.fn(() => pending.promise)
  const live = synchronizeRuntimeConversation(liveRead, { ...address, threadId: 'parent' })
  await vi.waitFor(() => expect(liveRead).toHaveBeenCalledTimes(1))
  const searchRead = vi.fn(async () => ({ ...response('Search context'), threadId: 'historical' }))
  const context = await synchronizeRuntimeConversation(
    searchRead,
    { ...address, threadId: 'historical' },
    { isolated: true, afterCursor: 'context-cursor', limit: 5 }
  )
  expect(searchRead).toHaveBeenCalledExactlyOnceWith({
    ...address,
    threadId: 'historical',
    afterCursor: 'context-cursor',
    limit: 5,
  })
  expect(context.turns[0].items[0]).toMatchObject({ content: 'Search context' })
  pending.resolve({ ...response('Current live snapshot'), threadId: 'parent' })
  await live
  expect(getRuntimeConversationTurns(address)[0].items[0]).toMatchObject({
    content: 'Current live snapshot',
  })
})

test('publishes authoritative coverage for live refreshes and preserves unloaded ranges', async () => {
  const readPage =
    (start: number, end: number, threadId = 'original') =>
    async () => ({
      ...response('History'),
      threadId,
      rangeStart: start,
      rangeEnd: end,
    })

  await synchronizeRuntimeConversation(readPage(0, 2), address)
  await synchronizeRuntimeConversation(readPage(4, 6), address, { refresh: true })
  await synchronizeRuntimeConversation(readPage(2, 4), address, { isolated: true })
  expect(getRuntimeConversationLoadedRanges(address)).toEqual([
    { start: 0, end: 2 },
    { start: 4, end: 6 },
  ])

  await synchronizeRuntimeConversation(readPage(2, 4), address, { beforeCursor: 'offset:4' })
  expect(getRuntimeConversationLoadedRanges(address)).toEqual([{ start: 0, end: 6 }])

  await synchronizeRuntimeConversation(readPage(0, 2, 'replacement'), address)
  expect(getRuntimeConversationLoadedRanges(address)).toEqual([{ start: 0, end: 2 }])
  evictRuntimeConversation(address)
  expect(getRuntimeConversationLoadedRanges(address)).toEqual([])
})
