import { describe, expect, it, vi } from 'vitest'
import { projectRuntimeAssistantDisplay } from '../../../packages/chat-core/src/runtime-turn-projection'
import { PLUGIN_WORKSPACE_RESULT_MARKER } from '../../../packages/chat-core/src/plugin-workspace-result'
import { chatReducer, type RuntimeStreamEvent } from './chatReducer'
import { FollowUpQueue, FollowUpRegistry, pendingMessage } from './followUpQueue'
import { projectAssistantTimeline } from './messagePresentation'
import { projectMobileRuntimeTranscript } from './runtimeTranscript'
import { hydrateRuntimeTranscript } from './runtimeTranscriptHydration'
import { RuntimeTaskLifecycleProjection } from './runtimeTaskLifecycle'

function stream(state: ReturnType<typeof chatReducer>, event: RuntimeStreamEvent) {
  return chatReducer(state, { type: 'stream', event })
}

describe('streaming assistant timeline', () => {
  it.each(['before', 'during', 'after'])('keeps executor timing %s a history read', when => {
    const completedAt = Date.parse('2026-09-16T10:00:10Z')
    const event = {
      name: 'response.completed',
      payload: {
        taskId: 'task',
        threadId: 'thread',
        subtaskId: 'turn',
        data: { itemId: 'answer', value: 'Live', completedAt, durationMs: 7900 },
      },
    }
    const page = (threadId: string, time?: number) =>
      projectMobileRuntimeTranscript({
        taskId: 'task',
        threadId,
        runtime: 'codex',
        workspacePath: '/work',
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'completed',
            completedAt: time,
            items: [{ id: 'answer', type: 'assistant_text', content: 'History' }],
          },
        ],
      })
    const untimed = {
      name: event.name,
      payload: { ...event.payload, data: { itemId: 'answer', value: 'Live' } },
    }
    if (when === 'after') {
      const history = hydrateRuntimeTranscript([], page('thread'), [], false).messages
      expect(history[0]).toMatchObject({ status: 'completed', completedAt: undefined })
      const replayed = stream(history, untimed)
      expect(replayed).toHaveLength(1)
      expect(replayed[0]?.completedAt).toBeUndefined()
      expect(stream(replayed, event)[0]).toMatchObject({ completedAt, durationMs: 7900 })
      return
    }
    const read = (thread: string, time?: number) =>
      hydrateRuntimeTranscript(
        when === 'before' ? stream([], event) : [],
        page(thread, time),
        when === 'during' ? [{ type: 'stream', event }] : [],
        true
      ).messages[0]!
    expect(read('thread')).toMatchObject({ content: 'History', completedAt, durationMs: 7900 })
    expect(read('thread', completedAt + 1).completedAt).toBe(completedAt + 1)
    expect(read('other').completedAt).toBeUndefined()
    if (when === 'during') {
      const history = chatReducer([], {
        type: 'replace',
        messages: Array.from({ length: 512 }, (_, i) => ({
          id: 'previous-' + i,
          role: 'assistant',
          content: 'Previous',
          status: 'done',
        })),
      })
      const reply = page('thread')
      const previous = stream(history, untimed)
      expect(previous[512]?.completedAt).toBeDefined()
      const refreshed = hydrateRuntimeTranscript(previous, reply, [{ type: 'stream', event }], true)
      expect(refreshed.messages).toHaveLength(513)
      expect(refreshed.messages[511]?.completedAt).toBeUndefined()
      expect(refreshed.messages[512]).toMatchObject({ content: 'History', completedAt })
    }
  })

  it.each(['before start', 'after start', 'before receipt'])(
    'keeps the live reply when the executor applies guidance to another turn %s',
    async timing => {
      const address = { deviceId: 'desktop', taskId: 'task' }
      const lifecycle = new RuntimeTaskLifecycleProjection()
      let rows: ReturnType<typeof chatReducer> = []
      const emit = (subtaskId: string, name: string, data: Record<string, unknown>) => {
        rows = stream(rows, { name, payload: { ...address, subtaskId, data } })
      }
      const start = (turn: string) => {
        lifecycle.executorStarted(address, { id: turn })
        emit(turn, 'response.created', { task: { ...address, threadId: 'root' } })
      }
      const write = (turn: string, itemId: string, delta: string) =>
        emit(turn, 'response.output_text.delta', { itemId, delta })
      const apply = () =>
        emit('B', 'response.guidance.applied', {
          clientGuidanceId: 'guide',
          guidanceId: 'native',
          message: 'Steer',
        })
      const receipt = Promise.withResolvers<{ accepted: boolean; turnId: string }>()
      const queue = new FollowUpQueue(
        {
          api: { sendMessage: vi.fn(), guideTask: () => receipt.promise },
          lifecycle,
          publish: vi.fn(),
          captureReceipt: () => action => {
            if (action.type === 'confirm-delivery') return false
            rows = chatReducer(rows, action)
            return true
          },
        },
        new FollowUpRegistry(),
        address
      )
      start('A')
      write('A', 'one', 'First')
      const files = [
        {
          id: 1,
          filename: 'note.txt',
          file_extension: 'txt',
          mime_type: 'text/plain',
          file_size: 2,
          created_at: '2026-01-01T00:00:00Z',
          status: 'ready' as const,
        },
      ]
      const sending = queue.submit('guide', pendingMessage('guide', 'Steer', files, null))
      const openNext = () => {
        start('B')
        write('B', 'two', 'Second')
      }
      if (timing === 'before receipt') {
        openNext()
        apply()
      }
      receipt.resolve({ accepted: true, turnId: 'B' })
      expect(await sending).toBe('已发送引导')
      const earlier = rows
      if (timing === 'after start') {
        write('A', 'tail', 'Tail')
        openNext()
      }
      if (timing !== 'before receipt') apply()
      write('B', 'answer', 'live')
      const expected = [
        timing === 'after start' ? 'First\n\nTail' : 'First',
        ...(timing === 'before start' ? [] : ['Second']),
        'Steer',
        'live',
      ]
      expect(rows.map(row => row.content)).toEqual(expected)
      expect(rows.at(-2)).toMatchObject({
        id: 'guide',
        subtaskId: 'B',
        status: 'completed',
        attachments: files,
      })
      expect(rows.at(-1)).toMatchObject({ subtaskId: 'B', blocks: [{ status: 'done' }] })
      const delivered = rows
      apply()
      expect(rows).toBe(delivered)
      if (timing !== 'before receipt') expect(earlier.at(-2)?.status).toBe('pending')
      const text = (id: string, content: string) => ({
        type: 'assistant_text' as const,
        id,
        content,
      })
      const page = projectMobileRuntimeTranscript({
        taskId: address.taskId,
        threadId: 'root',
        runtime: 'codex',
        workspacePath: '/repo',
        messages: [],
        running: true,
        turns: [
          {
            id: 'A',
            status: 'completed',
            items: [
              text('one', 'First'),
              ...(timing === 'after start' ? [text('tail', 'Tail')] : []),
            ],
          },
          {
            id: 'B',
            status: 'inProgress',
            items: [
              ...(timing === 'before start' ? [] : [text('two', 'Second')]),
              {
                id: 'native',
                type: 'user_message',
                message: {
                  id: 'native',
                  clientUserMessageId: 'guide',
                  role: 'user',
                  content: 'Steer',
                  runtimeGuidance: true,
                },
              },
              text('answer', 'l'),
            ],
          },
        ],
      })
      const refreshed = hydrateRuntimeTranscript(rows, page, [], true).messages
      expect(refreshed.map(row => row.content)).toEqual(expected)
      expect(refreshed.at(-1)?.id).toBe(delivered.at(-1)?.id)
    }
  )

  it.each([8, 128, 512])('does not reread prose interleaved with %i tools on a delta', count => {
    const items = Array.from({ length: count }, (_, i) => {
      const block = { id: `tool-${i}`, type: 'tool', tool_name: 'bash', status: 'done' } as const
      return [
        { id: `note-${i}`, type: 'assistant_text' as const, content: `Note ${i}` },
        { id: block.id, type: 'block' as const, block },
      ]
    }).flat()
    const page = projectMobileRuntimeTranscript({
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [],
      running: true,
      turns: [
        {
          id: 'turn',
          status: 'inProgress',
          items: [
            ...items,
            {
              id: 'progress',
              type: 'block',
              block: { id: 'progress', type: 'text', content: 'Read', status: 'streaming' },
            },
            { id: 'reply', type: 'assistant_text', content: 'Hi' },
          ],
        },
      ],
    })
    const initial = hydrateRuntimeTranscript([], page, [], false).messages
    const first = projectAssistantTimeline(initial[0])
    expect(first.segments).toHaveLength(2 * count + 1)
    let reads = 0
    const kind = first.segments[0].kind
    Object.defineProperty(first.segments[0], 'kind', {
      get() {
        reads++
        return kind
      },
    })
    for (const item of initial[0].runtimeDisplayItems!) {
      if (item.type !== 'assistant_text' || item.id === 'reply') continue
      const content = item.content
      Object.defineProperty(item, 'content', {
        get() {
          reads++
          return content
        },
      })
    }
    let state = initial
    const progress = (delta: string) => {
      state = stream(state, {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'turn',
          data: { blockId: 'progress', updates: { content_delta: delta } },
        },
      })
    }
    for (const delta of ['🙂', '!']) {
      progress(delta)
      const updated = projectAssistantTimeline(state[0])
      expect(updated.blocks.at(-1)).toHaveProperty('content', delta === '!' ? 'Read🙂!' : 'Read🙂')
      state = stream(state, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'reply', delta } },
      })
      const timeline = projectAssistantTimeline(state[0])
      expect(timeline.segments[0]).toBe(first.segments[0])
      expect(timeline.segments.at(-2)).toBe(updated.segments.at(-2))
      expect(timeline.segments.at(-1)).toMatchObject({ content: delta === '!' ? 'Hi🙂!' : 'Hi🙂' })
      expect(projectAssistantTimeline(initial[0]).segments).toBe(first.segments)
      expect(projectAssistantTimeline(state[0]).segments).toBe(timeline.segments)
      expect(reads).toBe(0)
    }
    expect(state[0].content).toBe(initial[0].content + '🙂!')
    expect(first.blocks.at(-1)).toHaveProperty('content', 'Read')
    expect(first.segments.at(-1)).toMatchObject({ content: 'Hi' })
    progress('?')
    state = stream(state, {
      name: 'response.output_text.done',
      payload: { subtaskId: 'turn', data: { itemId: 'reply', text: 'Corrected' } },
    })
    const batched = projectAssistantTimeline(state[0])
    expect(batched.segments.at(-2)).toMatchObject({
      blocks: [{ id: `tool-${count - 1}` }, { id: 'progress', content: 'Read🙂!?' }],
    })
    expect(batched.segments.at(-1)).toMatchObject({ content: 'Corrected' })
    expect(reads).toBe(0)
    // The first command after prose starts a group. A burst extends only its tail.
    const append = (id: string) => {
      state = stream(state, {
        name: 'response.block.created',
        payload: {
          subtaskId: 'turn',
          data: { block: { id, type: 'tool', tool_name: 'bash', status: 'streaming' } },
        },
      })
    }
    append('a')
    const single = projectAssistantTimeline(state[0])
    append('b')
    progress('!')
    append('c')
    const extended = projectAssistantTimeline(state[0])
    expect(extended.segments.at(-3)).toMatchObject({
      blocks: [{ id: `tool-${count - 1}` }, { id: 'progress', content: 'Read🙂!?!' }],
    })
    expect(extended.segments.at(-2)).toMatchObject({ content: 'Corrected' })
    expect(extended.segments.at(-1)).toMatchObject({
      blocks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    })
    expect(single.segments.at(-1)).toMatchObject({ blocks: [{ id: 'a' }] })
    expect(reads).toBe(0)

    // A command and the next draft can arrive in the same render. A retry
    // can revoke either the visible draft or its reclassified process text.
    // The first paragraph ID anchors the visible reply on every render.
    for (const item of [state[0].blocks![0], state[0].runtimeDisplayItems![2]]) {
      const id = item.id
      Object.defineProperty(item, 'id', {
        get() {
          reads++
          return id
        },
      })
    }
    const emit = (name: string, data: Record<string, unknown>) => {
      state = stream(state, { name, payload: { subtaskId: 'turn', data } })
    }
    append('d')
    for (const text of ['First', 'Second']) {
      emit('response.output_text.delta', { itemId: 'draft', delta: text })
      const visible = projectAssistantTimeline(state[0])
      expect(visible.segments.at(-2)).toMatchObject({
        blocks: ['a', 'b', 'c', 'd'].map(id => ({ id })),
      })
      expect(visible.segments.at(-1)).toMatchObject({ id: 'draft', content: text })
      emit('response.output_text.discarded', { item_ids: ['draft'] })
      expect(projectAssistantTimeline(state[0]).segments.at(-1)).toMatchObject({
        kind: 'processing',
      })
      emit('response.output_text.delta', { itemId: 'draft', delta: text })
      expect(projectAssistantTimeline(state[0]).segments.at(-1)).toMatchObject({ content: text })
      const correction = `Corrected ${text}`
      emit('response.output_text.done', { itemId: 'reply', text: correction })
      emit('response.block.created', {
        replacesItemId: 'draft',
        block: { id: 'draft', type: 'text', content: text, status: 'done' },
      })
      expect(projectAssistantTimeline(state[0]).blocks.at(-1)).toMatchObject({
        id: 'draft',
        content: text,
      })
      // A parallel command can stream or finish before the retry withdraws the note.
      const status = text === 'First' ? 'streaming' : 'done'
      emit('response.block.updated', {
        block_id: 'd',
        updates: status === 'streaming' ? { status, tool_output_delta: 'result' } : { status },
      })
      const pending = projectAssistantTimeline(state[0])
      emit('response.output_text.discarded', { item_ids: ['draft'] })
      const restored = projectAssistantTimeline(state[0])
      expect(state[0].blocks!.at(-1)).toMatchObject({ id: 'd', status, toolOutput: 'result' })
      expect(restored.blocks.at(-1)).toMatchObject({ id: 'd', status })
      expect(restored.segments.at(-1)).toMatchObject({
        blocks: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd', status }],
      })
      expect(pending.blocks.at(-1)).toMatchObject({ id: 'draft', content: text })
      expect(restored.segments.at(-2)).toMatchObject({ content: correction })
      expect(visible.segments.at(-1)).toMatchObject({ content: text })
      expect(reads).toBe(0)
    }
  })

  it('keeps PC prose boundaries across batched corrections, CRLF and marker lines', () => {
    const marker =
      PLUGIN_WORKSPACE_RESULT_MARKER +
      JSON.stringify({
        schemaVersion: 1,
        taskId: 'task',
        relativePath: 'plugin',
        name: 'sample',
        displayName: 'Sample',
        description: 'quoted "} bracket',
        version: '1',
        listingType: 'plugin',
        logo: '',
        sha256: '0'.repeat(64),
        status: 'ready',
      })
    let state: ReturnType<typeof chatReducer> = []
    const send = (name: string, data: Record<string, unknown>) => {
      state = stream(state, { name, payload: { subtaskId: 'turn', data } })
    }
    const set = (itemId: string, text: string) =>
      send('response.output_text.done', { itemId, text })
    set('first', 'First')
    set('second', 'Second')
    send('response.block.created', {
      block: { id: 'tool', type: 'tool', tool_name: 'bash', status: 'done' },
    })
    set('result', 'Result')
    const original = projectAssistantTimeline(state[0])
    // Compare every streamed frame with the PC snapshot, including a complete
    // result line that becomes ordinary text when the next chunk arrives.
    const escape = marker.indexOf('\\') + 1
    for (const delta of [
      '\r',
      '\n' + marker.slice(0, 8),
      marker.slice(8, escape),
      marker.slice(escape, escape + 2),
      marker.slice(escape + 2, -1),
      '}',
      '  ',
      'literal',
      '\r\n' + marker + '\r',
      '\n~~~\n::git-',
      'commit{}\n~~~\n🙂',
    ]) {
      send('response.output_text.delta', { itemId: 'second', delta })
      const current = projectAssistantTimeline(state[0])
      expect(current).toEqual(projectRuntimeAssistantDisplay(state[0], current.blocks))
    }
    send('response.output_text.delta', { itemId: 'second', offset: 2, delta: 't' })
    expect(projectAssistantTimeline(state[0]).segments[0]).toMatchObject({
      content: 'First\n\nSet',
    })
    for (const first of ['Edited', 'Space  ', 'CR\r', `Before\r\n${marker}`, marker, 'Again']) {
      set('first', first)
      set('second', `${marker}\r\nNext`)
      set('result', 'Done \t')
      const current = projectAssistantTimeline(state[0])
      expect(current).toEqual(projectRuntimeAssistantDisplay(state[0], current.blocks))
    }
    expect(original.segments[0]).toMatchObject({ content: 'First\n\nSecond' })
    const current = projectAssistantTimeline(state[0])
    expect(current.segments[0]).toMatchObject({ content: 'Again\n\nNext' })
    const indexed = projectRuntimeAssistantDisplay(state[0], current.blocks, true)
    expect(indexed.finalRegion.sources[1]).toEqual({
      itemId: 'second',
      start: 7,
      end: 11,
      sourceStart: marker.length + 2,
      sourceEnd: marker.length + 6,
    })
  })
})
