import { submittedAttachment, uploadedImagePreview } from './mobileUploadPreview'
import { describe, expect, it } from 'vitest'
import { projectRuntimeAssistantDisplay } from '../../../packages/chat-core/src/runtime-turn-projection'
import { PLUGIN_WORKSPACE_RESULT_MARKER } from '../../../packages/chat-core/src/plugin-workspace-result'
import { chatReducer, type ChatAction, type RuntimeStreamEvent } from './chatReducer'
import { projectAssistantTimeline } from './messagePresentation'
import { collectMobileSubagents, mobileSubagentActive } from './mobileSubagents'
import { projectMobileRuntimeTranscript } from './runtimeTranscript'
import { hydrateRuntimeTranscript } from './runtimeTranscriptHydration'
import type { RuntimeTranscriptResponse } from '@/types/runtime'

const assistant = {
  id: 'runtime-view:turn:assistant',
  role: 'assistant',
  subtaskId: 'turn',
  content: 'Reply',
  status: 'streaming',
  runtimeItems: [{ id: 'text', type: 'assistant_text' as const, content: 'Reply' }],
}
const user = {
  id: 'provider-user',
  clientUserMessageId: 'client-user',
  role: 'user',
  content: 'Question',
}
const delta: ChatAction = {
  type: 'stream',
  event: {
    name: 'response.output_text.delta',
    payload: {
      subtaskId: 'turn',
      clientUserMessageId: 'client-user',
      data: { itemId: 'text', delta: '!', offset: 5 },
    },
  },
}

function stream(state: ReturnType<typeof chatReducer>, event: RuntimeStreamEvent) {
  return chatReducer(state, { type: 'stream', event })
}

function toolSnapshot(
  id?: string,
  status: 'pending' | 'done' = 'done',
  content = 'Hel',
  after?: string
) {
  const block = { id: 'command', type: 'tool', tool_name: 'bash', status } as const
  return projectMobileRuntimeTranscript({
    taskId: 'task',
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
          ...(id ? [{ id, type: 'assistant_text' as const, content }] : []),
          { id: block.id, type: 'block', block },
          ...(after ? [{ id: 'note', type: 'assistant_text' as const, content: after }] : []),
        ],
      },
    ],
  })
}

describe('native subagent waits across turns', () => {
  const block = {
    id: 'subagent-worker',
    type: 'subagent',
    agent_thread_id: 'worker',
    status: 'streaming',
  } as const
  const update = {
    name: 'response.block.updated',
    payload: {
      taskId: 'task',
      subtaskId: 'wait',
      clientUserMessageId: 'later-user',
      data: { block_id: block.id, updates: { status: 'done', agent_status: 'done' } },
    },
  }
  const page = (spawnOffset = 0, waitOffset = 0, worker = 'worker', content = 'Live') =>
    projectMobileRuntimeTranscript({
      taskId: 'task',
      threadId: 'root',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [],
      turns: [
        {
          id: 'spawn',
          status: 'completed',
          sessionOffset: spawnOffset,
          items: [
            {
              id: 'item',
              type: 'block',
              block: {
                ...block,
                agent_thread_id: worker,
                children: [
                  {
                    id: 'child',
                    type: 'text',
                    content,
                    status: 'done',
                    parent_tool_use_id: block.id,
                  },
                ],
              },
            },
          ],
        },
        {
          id: 'wait',
          status: 'completed',
          sessionOffset: waitOffset,
          items: [{ id: 'reply', type: 'assistant_text', content: 'Root reply' }],
        },
      ],
    })
  it('settles the spawn without moving either reply or binding the later user', () => {
    const snapshot = page()
    const initial = hydrateRuntimeTranscript([], snapshot, [], false)
    const live = stream(initial.messages, update)
    const replay = hydrateRuntimeTranscript(
      initial.messages,
      snapshot,
      [{ type: 'stream', event: update }],
      true,
      { recovering: true, edges: initial.edges }
    )
    expect(live[1]).toBe(initial.messages[1])
    for (const rows of [live, replay.messages]) {
      expect(rows).toMatchObject([
        { subtaskId: 'spawn', status: 'completed', runtimeClientUserMessageId: undefined },
        { subtaskId: 'wait', status: 'completed', content: 'Root reply' },
      ])
      const [agent] = collectMobileSubagents(rows)
      expect(agent).toMatchObject({ agentStatus: 'done', status: 'done', agentThreadId: 'worker' })
      expect(mobileSubagentActive(agent!)).toBe(false)
      expect(stream(rows, update)).toBe(rows)
    }
    const refreshed = hydrateRuntimeTranscript(live, page(0, 0, 'worker', 'Snapshot'), [], true)
    expect(collectMobileSubagents(refreshed.messages)[0]).toMatchObject({
      status: 'done',
      children: [{ content: 'Snapshot' }],
    })
    const older = hydrateRuntimeTranscript(live, page(-1), [], true)
    expect(collectMobileSubagents(older.messages)[0]?.status).toBe('streaming')
  })

  it('accepts a live interruption only from a turn opened on the same thread', () => {
    const initial = hydrateRuntimeTranscript([], page(), [], false).messages
    const taskId = 'task'
    const subtaskId = 'latest'
    for (const threadId of [undefined, 'other', 'root']) {
      const active = stream(initial, {
        name: 'response.created',
        payload: { taskId, subtaskId, data: { task: { taskId, threadId } } },
      })
      const result = stream(active, {
        name: update.name,
        payload: {
          taskId,
          subtaskId,
          data: { block_id: block.id, updates: { agent_status: 'interrupted', status: 'error' } },
        },
      })
      if (threadId !== 'root') expect(result).toBe(active)
      else
        expect(collectMobileSubagents(result)[0]).toMatchObject({
          agentStatus: 'interrupted',
          status: 'error',
        })
    }
  })

  it('ignores other sessions, unrelated agents and ordinary blocks with the same ID', () => {
    const initial = hydrateRuntimeTranscript([], page(), [], false)
    for (const invalid of [page(-1), page(0, -1), page(-1, -1), page(0, 0, 'replacement')]) {
      const { messages } = hydrateRuntimeTranscript([], invalid, [], false)
      expect(stream(messages, update)).toBe(messages)
    }
    for (const fields of [
      { taskId: 'other' },
      { threadId: 'other' },
      { subtaskId: 'missing' },
      { data: { block_id: block.id, updates: { status: 'done', agent_status: 'running' } } },
    ]) {
      expect(
        stream(initial.messages, { ...update, payload: { ...update.payload, ...fields } })
      ).toBe(initial.messages)
    }
    const collision = stream(initial.messages, {
      name: 'response.block.created',
      payload: {
        taskId: 'task',
        subtaskId: 'wait',
        data: { block: { id: block.id, type: 'tool', tool_name: 'bash', status: 'pending' } },
      },
    })
    expect(collision[1].blocks?.[0]).toMatchObject({ type: 'tool', status: 'pending' })
    expect(stream(collision, update)).toBe(collision)
  })
})

describe('live user and assistant order', () => {
  it('keeps streaming text by item while accepting tool progress and replacement items', () => {
    const live = stream([], {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'text', delta: 'Hello', offset: 0 } },
    })
    for (const id of ['text', 'replacement']) {
      const snapshot = toolSnapshot(id)
      const previous =
        id === 'text'
          ? live
          : stream(live, {
              name: 'response.block.created',
              payload: {
                subtaskId: 'turn',
                data: {
                  replacesItemId: 'text',
                  block: { id: 'command', type: 'tool', tool_name: 'bash', status: 'pending' },
                },
              },
            })
      const { messages } = hydrateRuntimeTranscript(previous, snapshot, [], true)
      const [message] = stream(messages, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: id, delta: id === 'text' ? '!' : 'p' } },
      })
      expect(projectAssistantTimeline(message).segments).toMatchObject([
        { kind: 'content', content: id === 'text' ? 'Hello!' : 'Help' },
        { kind: 'processing', blocks: [{ id: 'command', status: 'done' }] },
      ])
    }
  })

  it('keeps pre-read text and terminal tool progress across running history reads', () => {
    const snapshot = toolSnapshot()
    const delta = (text: string, offset: number) => ({
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'text', delta: text, offset } },
    })
    const first = hydrateRuntimeTranscript([], snapshot, [], false).messages
    const block = { id: 'next', type: 'tool', tool_name: 'bash', status: 'done' }
    const second = stream(first, {
      name: 'response.block.created',
      payload: { subtaskId: 'turn', data: { block } },
    })
    for (const previous of [[], first, second]) {
      const live = stream(previous, delta('Hello', 0))
      const stale = previous.length ? toolSnapshot(undefined, 'pending') : snapshot
      const { messages } = hydrateRuntimeTranscript(live, stale, [], !!previous.length)
      const [message] = stream(messages, delta('!', 5))
      const ids = previous === second ? ['command', 'next'] : ['command']
      expect(projectAssistantTimeline(message).segments).toMatchObject([
        { kind: 'processing', blocks: ids.map(id => ({ id, status: 'done' })) },
        { kind: 'content', content: 'Hello!' },
      ])
    }
  })

  it('keeps an independent reply after a tool across initial history and earlier text corrections', () => {
    const before = toolSnapshot('before', 'done', 'Checking')
    const corrected = toolSnapshot('before', 'done', 'Checked')
    for (const mode of ['initial', 'empty', 'corrected']) {
      const prior =
        mode === 'corrected' ? hydrateRuntimeTranscript([], before, [], false).messages : []
      const live = stream(prior, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: 'Live reply', offset: 0 } },
      })
      const previous =
        mode === 'empty'
          ? hydrateRuntimeTranscript(live, { ...before, messages: [] }, [], false).messages
          : live
      const first = hydrateRuntimeTranscript(previous, corrected, [], mode !== 'initial')
      const updated = hydrateRuntimeTranscript(first.messages, corrected, [], true)
      const original = projectAssistantTimeline(updated.messages[0])
      const [message] = stream(updated.messages, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: '!', offset: 10 } },
      })
      const timeline = projectAssistantTimeline(message)
      expect(timeline.segments[1]).toBe(original.segments[1])
      expect(timeline.segments).toMatchObject([
        { kind: 'content', content: 'Checked' },
        { kind: 'processing', blocks: [{ id: 'command', status: 'done' }] },
        { kind: 'content', content: 'Live reply!' },
      ])
    }
  })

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

  it('updates tool visibility and status across changes to surrounding prose', () => {
    const snapshot = toolSnapshot('before', 'pending', 'Inspect', 'Result')
    let state = hydrateRuntimeTranscript([], snapshot, [], false).messages
    const timeline = () => projectAssistantTimeline(state[0])
    const change = (delta: string) => {
      state = stream(state, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'before', offset: 0, delta } },
      })
    }
    expect(timeline().interleaved).toBe(true)
    for (const status of ['pending', 'done']) {
      change(' ')
      expect(timeline().interleaved).toBe(false)
      state = stream(state, {
        name: 'response.block.updated',
        payload: { subtaskId: 'turn', data: { blockId: 'command', updates: { status } } },
      })
      change('Checked')
      expect(timeline().segments).toMatchObject([
        { kind: 'content', content: 'Checked' },
        { kind: 'processing', blocks: [{ id: 'command', status }] },
        { kind: 'content', content: 'Result' },
      ])
    }
  })

  it('keeps independent text after a shared tool even if the page ends in different text', () => {
    const start = toolSnapshot()
    const first = hydrateRuntimeTranscript([], start, [], false).messages
    const live = stream(first, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: 'Live reply' } },
    })
    const earlier = toolSnapshot(undefined, 'done', '', 'Earlier')
    const updated = hydrateRuntimeTranscript(live, earlier, [], true)
    const repeated = hydrateRuntimeTranscript(updated.messages, earlier, [], true)
    expect(projectAssistantTimeline(repeated.messages[0]).segments.at(-1)).toMatchObject({
      kind: 'content',
      content: 'Earlier\n\nLive reply',
    })
  })

  it('preserves distinct text identities and does not reopen a completed reply on stale reads', () => {
    const live = stream([], {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: 'Hello there' } },
    })
    const stale = toolSnapshot('early', 'done', 'Hello')
    const hydrated = hydrateRuntimeTranscript(live, stale, [], false)
    const extended = stream(hydrated.messages, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: '!' } },
    })
    expect(projectAssistantTimeline(extended[0]).segments.at(-1)).toMatchObject({
      kind: 'content',
      content: 'Hello there!',
    })
    const completed = stream(extended, {
      name: 'response.completed',
      payload: { subtaskId: 'turn', data: {} },
    })
    const refreshed = hydrateRuntimeTranscript(completed, toolSnapshot('reply'), [], true)
    expect(refreshed.messages[0]).toMatchObject({
      content: 'Hello\n\nHello there!',
      status: 'completed',
    })
  })

  it('keeps live output beyond a disjoint older running page but accepts a settled deletion', () => {
    const live = stream([], {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'reply', delta: 'Live' } },
    })
    const page = {
      ...toolSnapshot(),
      messages: [{ id: 'history', role: 'user', content: 'Earlier', subtaskId: 'history' }],
    }
    const refreshed = hydrateRuntimeTranscript(live, page, [], true)
    expect(refreshed.messages.map(message => message.content)).toEqual(['Earlier', 'Live'])
    expect(
      hydrateRuntimeTranscript(
        refreshed.messages,
        { ...page, running: false },
        [],
        true
      ).messages.map(message => message.content)
    ).toEqual(['Earlier'])
  })

  it('starts a separate assistant view after a new user boundary within the same runtime turn', () => {
    let messages = chatReducer([], {
      type: 'replace',
      messages: [
        { id: 'old-user', role: 'user', content: 'Old question', subtaskId: 'turn' },
        {
          ...assistant,
          content: 'Old reply',
          status: 'completed',
          runtimeItems: [{ id: 'old-text', type: 'assistant_text', content: 'Old reply' }],
        },
      ],
    })
    messages = chatReducer(messages, {
      type: 'optimistic-user',
      id: 'client-user',
      content: 'Question',
      createdAt: 1000,
    })
    messages = chatReducer(messages, {
      type: 'stream',
      event: {
        name: 'response.output_text.delta',
        payload: {
          subtaskId: 'turn',
          clientUserMessageId: 'client-user',
          data: { itemId: 'new-text', delta: 'New reply', offset: 0 },
        },
      },
    })
    expect(messages.map(message => message.content)).toEqual([
      'Old question',
      'Old reply',
      'Question',
      'New reply',
    ])
    expect(messages.at(-1)?.id).toBe('runtime-view:turn:after:client-user')
  })

  it('removes a withdrawn reply before guidance without losing the continuation', () => {
    const page = projectMobileRuntimeTranscript({
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [],
      runtimeTurns: [],
      turns: [
        {
          id: 'turn',
          status: 'inProgress',
          items: [
            { id: 'draft', type: 'assistant_text', content: 'Withdrawn' },
            {
              id: 'guide',
              type: 'user_message',
              message: { id: 'guide', role: 'user', content: 'Guide', runtimeGuidance: true },
            },
            { id: 'revision', type: 'assistant_text', content: 'Revised' },
          ],
        },
      ],
    })
    const discard = {
      name: 'response.output_text.discarded',
      payload: { subtaskId: 'turn', data: { item_ids: ['draft'] } },
    }
    const initial = chatReducer([], { type: 'replace', messages: page.messages })
    const next = stream(initial, discard)
    expect(next.map(message => message.content)).toEqual(['Guide', 'Revised'])
    expect(stream(next, discard)).toBe(next)
    const updated = stream(next, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'revision', delta: '!', offset: 7 } },
    })
    expect(updated.map(message => message.content)).toEqual(['Guide', 'Revised!'])
    expect(initial[0]?.content).toBe('Withdrawn')
  })

  it('splits at a guidance user before its first new assistant item while late items retain ownership', () => {
    const initial = chatReducer([], {
      type: 'replace',
      messages: [
        assistant,
        {
          id: 'guide',
          runtimeItemId: 'native-guide',
          role: 'user',
          content: 'Guidance',
          subtaskId: 'turn',
        },
      ],
    })
    const continued = chatReducer(initial, {
      type: 'stream',
      event: {
        name: 'response.output_text.delta',
        payload: {
          subtaskId: 'turn',
          data: { itemId: 'after-guidance', delta: 'Continued', offset: 0 },
        },
      },
    })
    const late = chatReducer(continued, {
      type: 'stream',
      event: {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'text', delta: '!', offset: 5 } },
      },
    })
    expect(late.map(message => message.content)).toEqual(['Reply!', 'Guidance', 'Continued'])
    expect(late.at(-1)?.id).toBe('runtime-view:turn:after:native-guide')
    const converted = stream(late, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          replacesItemId: 'text',
          block: { id: 'text', type: 'text', content: 'Reply!', status: 'streaming' },
        },
      },
    })
    const extended = stream(converted, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { itemId: 'text', delta: ' Late', offset: 6 } },
    })
    expect(extended[0]?.blocks?.[0]).toHaveProperty('content', 'Reply! Late')
    expect(extended.at(-1)?.content).toBe('Continued')
    const renamed = stream(late, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          replacesItemId: 'text',
          block: { id: 'replacement', type: 'text', content: 'Reply!', status: 'streaming' },
        },
      },
    })
    const corrected = stream(renamed, {
      name: 'response.block.updated',
      payload: { subtaskId: 'turn', data: { blockId: 'replacement', updates: { content: 'New' } } },
    })
    expect(corrected[0]?.blocks?.[0]).toHaveProperty('content', 'New')
    expect(late[0]?.runtimeDisplayItems?.[0]?.id).toBe('text')
    expect(converted[0]?.blocks?.[0]).toHaveProperty('content', 'Reply!')
  })
  it('uses canonical snapshot order when the reply was observed before its user message', () => {
    const live = chatReducer([], { type: 'replace', messages: [assistant] })
    const merged = chatReducer(live, { type: 'merge-latest', messages: [user, assistant] })
    expect(merged.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(merged[0].id).toBe('client-user')
  })

  it.each(['first', 'continuation'])(
    'keeps the completed %s reply before a new user when the running page omits it',
    subtaskId => {
      const prior = { id: 'create', role: 'user', content: 'Create PR', subtaskId: 'first' }
      const answer = {
        id: 'result',
        role: 'assistant',
        content: 'PR created',
        subtaskId,
        status: 'completed',
      }
      const previous = chatReducer([], { type: 'replace', messages: [prior, answer] })
      const page = {
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex' as const,
        running: true,
        messages: [prior, { ...user, subtaskId: 'turn' }, assistant],
      }
      const live = hydrateRuntimeTranscript(previous, page, [delta], true).messages
      expect(live.map(message => message.content)).toEqual([
        'Create PR',
        'PR created',
        'Question',
        'Reply!',
      ])
      const refreshed = hydrateRuntimeTranscript(
        live,
        {
          ...page,
          messages: [prior, answer, ...page.messages.slice(1)],
        },
        [],
        true
      ).messages
      expect(refreshed.map(message => message.id)).toEqual(live.map(message => message.id))
    }
  )

  it('does not reassign an earlier user when a continuation repeats its client ID', () => {
    const previous = chatReducer([], {
      type: 'replace',
      messages: [
        { ...user, subtaskId: 'first' },
        { id: 'result', role: 'assistant', content: 'PR created', subtaskId: 'first' },
      ],
    })
    const live = chatReducer(previous, delta)
    expect(live.map(message => message.subtaskId)).toEqual(['first', 'first', 'turn'])
  })

  it('retains older loaded messages before a canonical live tail', () => {
    const previous = chatReducer([], {
      type: 'replace',
      messages: [
        { id: 'history-user', role: 'user', content: 'Old question' },
        { id: 'history-reply', role: 'assistant', content: 'Old reply' },
        assistant,
      ],
    })
    const merged = chatReducer(previous, { type: 'merge-latest', messages: [user, assistant] })
    expect(merged.map(message => message.content)).toEqual([
      'Old question',
      'Old reply',
      'Question',
      'Reply',
    ])
  })

  it('binds a buffered optimistic user before its exact reply when history finishes during send', () => {
    const transcript: RuntimeTranscriptResponse = {
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [assistant],
    }
    const prompt: ChatAction = {
      type: 'optimistic-user',
      id: 'client-user',
      content: 'Question',
      createdAt: 1000,
    }
    for (const buffered of [
      [prompt, delta],
      [delta, prompt],
    ]) {
      const { messages } = hydrateRuntimeTranscript([], transcript, buffered, false)
      expect(messages.map(message => message.role)).toEqual(['user', 'assistant'])
      expect(messages[1].content).toBe('Reply!')
      expect(messages[0]).toMatchObject({
        id: 'client-user',
        subtaskId: 'turn',
        turnId: 'turn',
      })
      expect(chatReducer(messages, prompt)).toBe(messages)
    }
  })

  it.each(['before', 'after'])('keeps a queued receipt %s recovery of a split turn', timing => {
    const live = stream([], {
      name: 'response.output_text.delta',
      payload: {
        subtaskId: 'turn',
        clientUserMessageId: 'client-user',
        data: { item_id: 'text', delta: 'Draft', item_offset_chars: 0 },
      },
    })
    const receipt: ChatAction = {
      type: 'follow-up',
      message: {
        id: 'client-user',
        role: 'user',
        content: 'Question',
        status: 'completed',
        createdAt: 1,
      },
    }
    const history = (opening?: typeof user & { suppressedUserMessage?: boolean }) =>
      projectMobileRuntimeTranscript({
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        running: true,
        messages: [],
        beforeCursor: 'older-items',
        hasMoreBefore: true,
        turns: [
          {
            id: 'turn',
            status: 'inProgress',
            items: [
              ...(opening
                ? [{ id: 'prompt', type: 'user_message' as const, message: opening }]
                : []),
              { id: 'text', type: 'assistant_text', content: 'Reply', position: 501 },
            ],
          },
        ],
      })
    const page = history()
    const previous = timing === 'before' ? chatReducer(live, receipt) : live
    const recovered = hydrateRuntimeTranscript(previous, page, [], true, { recovering: true })
    const messages =
      timing === 'after' ? chatReducer(recovered.messages, receipt) : recovered.messages
    const refreshed = hydrateRuntimeTranscript(messages, page, [], true, { recovering: true })
    for (const rows of [messages, refreshed.messages]) {
      expect(rows).toMatchObject([
        { id: 'client-user', role: 'user', content: 'Question', subtaskId: 'turn', turnId: 'turn' },
        { role: 'assistant', content: 'Reply', subtaskId: 'turn' },
      ])
      expect(chatReducer(rows, receipt)).toBe(rows)
    }
    expect(live.map(row => row.content)).toEqual(['Draft'])
    const revised = history({ ...user, content: 'Revised' })
    const corrected = hydrateRuntimeTranscript(messages, revised, [], true).messages
    expect(hydrateRuntimeTranscript(corrected, page, [], true).messages).toMatchObject([
      { id: 'client-user', content: 'Revised' },
      { role: 'assistant', content: 'Reply' },
    ])
    for (const authoritative of [
      { ...page, beforeCursor: null, hasMoreBefore: false },
      history({ ...user, suppressedUserMessage: true }),
    ]) {
      expect(hydrateRuntimeTranscript(corrected, authoritative, [], true).messages).toMatchObject([
        { role: 'assistant', content: 'Reply' },
      ])
    }
  })

  it('does not attach an unrelated queued user to an autonomous reply', () => {
    const transcript: RuntimeTranscriptResponse = {
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [assistant],
    }
    const prompt: ChatAction = {
      type: 'optimistic-user',
      id: 'different-user',
      content: 'Queued question',
      createdAt: 1000,
    }
    for (const buffered of [
      [prompt, delta],
      [delta, prompt],
    ]) {
      const { messages } = hydrateRuntimeTranscript([], transcript, buffered, false)
      expect(messages.find(message => message.id === 'different-user')).not.toHaveProperty('turnId')
      expect(messages.map(message => message.role)).toEqual(['assistant', 'user'])
    }
  })
})

it('keeps the picker preview only on the same hydrated user message and attachment', () => {
  const file = {
    id: 51,
    filename: 'picked.png',
    file_size: 23,
    mime_type: 'image/png',
    file_extension: '.png',
    created_at: '',
    status: 'ready' as const,
  }
  const sent = submittedAttachment({ ...file, previewUri: 'file:///picked.png' })
  const send = {
    type: 'optimistic-user' as const,
    id: 'client-user',
    content: 'Question',
    attachments: [sent],
    createdAt: 1,
  }
  const live = chatReducer([], send)
  const incoming = projectMobileRuntimeTranscript({
    taskId: 'task',
    workspacePath: '/work',
    runtime: 'codex',
    runtimeTurns: [],
    turns: [],
    messages: [
      {
        ...user,
        role: 'user',
        id: 'client-user',
        attachments: [
          { ...file, local_preview_url: 'file:///foreign.png' },
          { ...file, id: 52 },
        ],
      },
    ],
  })
  for (const hydrated of [
    hydrateRuntimeTranscript(live, incoming, [], false),
    hydrateRuntimeTranscript([], incoming, [send], false),
  ]) {
    const files = hydrated.messages.find(m => m.id === 'client-user')!.attachments!
    expect(files.map(file => file.id)).toEqual([51, 52])
    expect(uploadedImagePreview(files[0])).toBe('file:///picked.png')
    expect(uploadedImagePreview(files[1])).toBeUndefined()
  }
})
