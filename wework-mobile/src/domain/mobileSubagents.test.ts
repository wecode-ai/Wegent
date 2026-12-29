import { describe, expect, it, vi } from 'vitest'
import * as pluginResults from '../../../packages/chat-core/src/plugin-workspace-result'
import { chatReducer } from './chatReducer'
import {
  buildMessageDisplaySegments,
  generatedImagesFromBlocks,
  processingActivityStats,
  projectAssistantTimeline,
  timelineAnchors,
  toolCommand,
} from './messagePresentation'
import {
  collectMobileSubagents,
  mobileSubagentActive,
  mobileSubagentPreviewSource,
  mobileSubagentSummary,
  rootProcessingBlocks,
} from './mobileSubagents'
import { createPreviewOverlay } from './transcriptRows'
import { projectMobileRuntimeTranscript } from './runtimeTranscript'
import { hydrateRuntimeTranscript } from './runtimeTranscriptHydration'

const rawAgent = {
  id: 'agent-block',
  type: 'subagent',
  agent_thread_id: 'child-thread',
  agent_type: 'Explorer',
  description: 'Inspect events',
  status: 'streaming',
  createdAt: 1,
} as const
const history = (blocks: Record<string, unknown>[]) =>
  chatReducer([], {
    type: 'replace',
    messages: [
      { id: 'parent-message', subtaskId: 'parent-turn', role: 'assistant', content: '', blocks },
    ],
  })

describe('Mobile subagent PC projection parity', () => {
  it.each([16, 256])('appends root tools without revisiting %i previous tools', count => {
    type State = ReturnType<typeof chatReducer>
    const send = (state: State, name: string, data: Record<string, unknown>) =>
      chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    const append = (state: State, id: string) =>
      send(state, 'response.block.created', {
        block: { id, type: 'tool', tool_name: 'bash', status: 'streaming' },
      })
    let initial = send([], 'response.reasoning_summary_text.delta', { delta: 'Thinking' })
    for (let i = 0; i < count; i++) initial = append(initial, `tool-${i}`)
    const before = projectAssistantTimeline(initial[0]!)
    const images = generatedImagesFromBlocks(initial[0]!.blocks)
    const stats = processingActivityStats(buildMessageDisplaySegments(before.blocks, '')[0]!.rows)
    const agents = mobileSubagentSummary(initial)
    const anchors = timelineAnchors(initial[0]!)!
    let reads = 0
    // The first visible tool supplies the segment ID on every render.
    for (const items of [before.blocks, initial[0]!.runtimeDisplayItems!]) {
      for (const item of items.slice(1)) {
        for (const field of ['id', 'type'] as const) {
          const value = item[field]
          Object.defineProperty(item, field, {
            get() {
              reads++
              return value
            },
          })
        }
      }
    }
    const first = append(initial, 'first')
    const edited = send(first, 'response.block.updated', {
      block_id: 'first',
      updates: { tool_output_delta: 'partial' },
    })
    const second = append(edited, 'second')
    const fork = append(initial, 'second')
    const timeline = projectAssistantTimeline(second[0]!)
    const other = projectAssistantTimeline(fork[0]!)
    expect(mobileSubagentSummary(second)).toBe(agents)
    expect(reads).toBe(0)
    expect(second[0]!.streamingThinkingContent).toBe('Thinking')
    expect(second[0]!.blocks?.at(-2)).toHaveProperty('toolOutput', 'partial')
    expect(timeline.blocks.at(-2)).not.toHaveProperty('toolOutput')
    expect(timeline.blocks.slice(-2).map(block => block.id)).toEqual(['first', 'second'])
    expect(timelineAnchors(second[0]!)!('second')).toBe(count + 2)
    expect(timelineAnchors(fork[0]!)!('second')).toBe(count + 1)
    expect(anchors('second')).toBeUndefined()
    expect(before.blocks).toHaveLength(count)
    expect(other.blocks).toHaveLength(count + 1)
    expect(projectAssistantTimeline(first[0]!).blocks.at(-1)?.id).toBe('first')
    const rows = buildMessageDisplaySegments(timeline.blocks, '')[0]!.rows
    expect(rows).toHaveLength(count + 2)
    expect(processingActivityStats(rows).command).toBe(stats.command + 2)
    expect(generatedImagesFromBlocks(second[0]!.blocks)).toBe(images)
    expect(reads).toBe(0)
  })

  it.each([8, 128, 512])('keeps new child steps and deltas independent of %i main tools', count => {
    const preview = createPreviewOverlay(
      chatReducer([], {
        type: 'replace',
        messages: [{ id: 'preview', role: 'user', content: 'Ask' }],
      })
    )
    let state = history([
      { id: 'earlier', type: 'thinking', content: 'First', status: 'streaming' },
      { id: 'root', type: 'thinking', content: 'Main', status: 'streaming' },
      ...Array.from({ length: count }, (_, i) => ({
        id: `tool-${i}`,
        type: 'tool',
        tool_name: 'bash',
        status: 'done',
      })),
      rawAgent,
    ])
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'parent-turn', data } },
      })
    }
    const child = { parent_tool_use_id: rawAgent.id, content: 'Read', status: 'streaming' }
    const reason = { ...child, id: 'reason', type: 'thinking' }
    dispatch('response.in_progress', {})
    dispatch('response.block.updated', { block_id: 'root', updates: { content_delta: ' thought' } })
    dispatch('response.block.created', { block: { ...child, id: 'reply', type: 'text' } })
    expect(state[0]!.streamingThinkingContent).toBe('Main thought')
    dispatch('response.block.updated', { block_id: 'reply', updates: { content_delta: ' more' } })
    expect(state[0]!.streamingThinkingContent).toBe('Main thought')
    dispatch('response.output_text.delta', { item_id: 'answer', delta: 'Reply' })
    expect(state[0]!.streamingThinkingContent).toBeUndefined()
    const timeline = () => projectAssistantTimeline(preview.rows(state).at(-1)!)
    const main = timeline().blocks
    expect(main).toHaveLength(count)
    const previous = collectMobileSubagents(state)
    const images = generatedImagesFromBlocks(state[0]!.blocks)
    let reads = 0
    for (const block of main) {
      const type = block.type
      Object.defineProperty(block, 'type', {
        get() {
          reads++
          return type
        },
      })
    }
    dispatch('response.block.created', { block: reason })
    const initial = collectMobileSubagents(state)
    expect(previous[0]?.children).toHaveLength(1)
    for (const block of [
      { ...child, id: 'nested-command', type: 'tool', tool_name: 'bash' },
      { ...child, id: 'nested-reply', type: 'text' },
    ]) {
      dispatch('response.block.created', { block })
      expect(collectMobileSubagents(state)[0]?.children?.at(-1)?.id).toBe(block.id)
      expect(timeline().blocks).toBe(main)
      expect(reads).toBe(0)
    }
    for (const content_delta of [' files', ' now']) {
      dispatch('response.block.updated', {
        block_id: reason.id,
        updates: { status: 'streaming', content_delta },
      })
      dispatch('response.block.created', { block: reason })
      expect(timeline().blocks).toBe(main)
      expect(reads).toBe(0)
      expect(state[0]!.streamingThinkingContent).toBeUndefined()
    }
    expect(initial[0]?.children?.[1]).toHaveProperty('content', 'Read')
    expect(collectMobileSubagents(state)[0]?.children?.[1]).toHaveProperty(
      'content',
      'Read files now'
    )
    const snapshot = state
    dispatch('response.block.created', {
      block: { id: 'next', type: 'thinking', status: 'streaming', content: 'Next' },
    })
    expect(state[0]!.streamingThinkingContent).toBe('Next')
    expect(timeline().blocks).toBe(main)
    expect(reads).toBe(0)
    state = snapshot
    for (const [block_id, updates, expected] of [
      ['earlier', { content_delta: ' step' }, 'Main thought'],
      ['root', { content: '  ' }, 'First step'],
      ['earlier', { content: '' }, undefined],
      ['root', { content_delta: 'Next' }, '  Next'],
    ] as const) {
      dispatch('response.block.updated', { block_id, updates })
      expect(preview.rows(state).at(-1)?.streamingThinkingContent).toBe(expected)
      expect(timeline().blocks).toBe(main)
      expect(reads).toBe(0)
    }
    state = snapshot
    dispatch('response.block.updated', { block_id: 'root', updates: { content: '' } })
    expect(state[0]!.streamingThinkingContent).toBe('First')

    const agents = collectMobileSubagents(state)
    const tool = { type: 'tool', tool_name: 'bash', status: 'streaming', timestamp: 100 }
    const command = { ...tool, id: 'command' }
    dispatch('response.block.created', { block: command })
    dispatch('response.block.updated', {
      block_id: command.id,
      updates: { tool_output_delta: 'result' },
    })
    const running = timeline()
    dispatch('response.block.created', { block: { ...tool, id: 'sibling' } })
    const beforeExit = state
    dispatch('response.block.updated', {
      block_id: command.id,
      block: { ...command, status: 'done', timestamp: 140, tool_output: '' },
      updates: { status: 'done', duration_ms: 40 },
    })
    // The sibling has not yet been rendered when its terminal event arrives.
    dispatch('response.block.updated', { block_id: 'sibling', updates: { status: 'error' } })
    const finished = timeline()
    expect(generatedImagesFromBlocks(state[0]!.blocks)).toBe(images)
    expect(collectMobileSubagents(state)).toBe(agents)
    expect(reads).toBe(0)
    expect(running.blocks.at(-1)?.status).toBe('streaming')
    expect(finished.blocks.slice(-2)).toMatchObject([
      { id: 'command', status: 'done', toolOutput: 'result', createdAt: 100, completedAt: 140 },
      { id: 'sibling', status: 'error' },
    ])
    expect(finished.segments.at(-1)).toMatchObject({
      kind: 'processing',
      blocks: [
        { id: 'command', status: 'done' },
        { id: 'sibling', status: 'error' },
      ],
    })
    dispatch('response.block.updated', {
      block_id: command.id,
      block: command,
      updates: { status: 'streaming', tool_output_delta: 'stale' },
    })
    expect(timeline().blocks.at(-2)).toMatchObject({ status: 'done', toolOutput: 'result' })
    expect(projectAssistantTimeline(beforeExit[0]!).blocks.at(-1)?.status).toBe('streaming')
    state = beforeExit
    dispatch('response.block.updated', {
      block_id: 'sibling',
      block: { ...tool, id: 'sibling', status: 'done', timestamp: 400 },
      updates: { status: 'done', duration_ms: 300 },
    })
    expect(timeline().blocks.at(-1)).toMatchObject({ createdAt: 100, completedAt: 400 })
    expect(finished.blocks.at(-1)?.status).toBe('error')
  })

  it('reveals an orphan image only when its ordinary parent arrives, keeping agent images hidden', () => {
    const image = {
      type: 'tool',
      tool_name: 'image_generation',
      status: 'done',
      render_payload: { imageBase64: 'aW1hZ2U=' },
    }
    let state = history([
      rawAgent,
      { ...image, id: 'private', parent_tool_use_id: rawAgent.id },
      { ...image, id: 'orphan', parent_tool_use_id: 'late' },
    ])
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'parent-turn', data } },
      })
    }
    dispatch('response.in_progress', {})
    expect(generatedImagesFromBlocks(state[0]!.blocks)).toEqual([])
    dispatch('response.block.created', { block: { ...image, id: 'public' } })
    const before = state[0]!
    expect(generatedImagesFromBlocks(before.blocks).map(item => item.id)).toEqual(['public'])
    dispatch('response.block.created', {
      block: { id: 'late', type: 'tool', tool_name: 'bash', status: 'streaming' },
    })
    expect(generatedImagesFromBlocks(state[0]!.blocks).map(item => item.id)).toEqual([
      'orphan',
      'public',
    ])
    expect(projectAssistantTimeline(before).blocks.map(block => block.id)).toEqual(['public'])
    expect(collectMobileSubagents(state)[0]!.children).toMatchObject([{ id: 'private' }])
  })

  it('keeps batched parent notes independent of reasoning and hides only exact reply copies', () => {
    let state = history([
      rawAgent,
      { id: 'command', type: 'tool', tool_name: 'bash', status: 'done' },
      { id: 'reason', type: 'thinking', content: 'Reason', status: 'streaming' },
      { id: 'note', type: 'text', content: 'Ready', status: 'streaming' },
      { id: 'plan', type: 'plan', content: 'Check', status: 'streaming' },
      { id: 'copy', type: 'text', content: 'Ready', status: 'streaming' },
    ])
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'parent-turn', data } },
      })
    }
    const edit = (block_id: string, updates: Record<string, unknown>) =>
      dispatch('response.block.updated', { block_id, updates })
    const groups = (thinking = false) =>
      buildMessageDisplaySegments(
        projectAssistantTimeline(state[0]!, thinking).blocks,
        '',
        thinking
      )
    const notes = (thinking = false) =>
      groups(thinking)[1]!.rows.flatMap(row =>
        row.type === 'narrative' ? [row.block.content] : []
      )
    dispatch('response.in_progress', {})
    const initial = groups()
    edit('note', { content_delta: ' to' })
    edit('plan', { content_delta: ' files' })
    edit('note', { content_delta: ' go' })
    for (const thinking of [true, false, true, false]) {
      expect(notes(thinking)).toEqual([
        ...(thinking ? ['Reason'] : []),
        'Ready to go',
        'Check files',
        'Ready',
      ])
    }
    expect(groups()[0]).toBe(initial[0])
    expect(initial[1]!.rows).toMatchObject([
      { block: { content: 'Ready' } },
      { block: { content: 'Check' } },
      { block: { content: 'Ready' } },
    ])
    dispatch('response.output_text.delta', { item_id: 'reply', delta: 'Ready' })
    expect(notes()).toEqual(['Ready to go', 'Check files'])
    edit('copy', { content: '   ' })
    expect(notes()).toEqual(['Ready to go', 'Check files'])
    edit('copy', { content: 'Done' })
    expect(notes()).toEqual(['Ready to go', 'Check files', 'Done'])
    dispatch('response.completed', {})
    expect(groups()[1]!.rows).toMatchObject([
      { block: { status: 'done' } },
      { block: { status: 'done' } },
      { block: { status: 'done' } },
    ])
  })

  it('keeps the main command layout stable while output streams and regroups it on exit', () => {
    const command = {
      id: 'job',
      type: 'tool',
      tool_name: 'bash',
      tool_input: { command: 'echo 你好' },
      status: 'streaming',
    }
    const preview = createPreviewOverlay(history([rawAgent]))
    let state: ReturnType<typeof chatReducer> = []
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    }
    const timeline = () => projectAssistantTimeline(preview.rows(state).at(-1)!)
    dispatch('response.output_text.delta', { item_id: 'intro', delta: '开始检查' })
    dispatch('response.block.created', { block: { ...command, id: 'before', status: 'done' } })
    dispatch('response.block.created', { block: rawAgent })
    dispatch('response.block.created', { block: command })
    const agents = collectMobileSubagents(state)
    const initial = timeline()
    expect(initial.segments[0]).toMatchObject({ kind: 'content', content: '开始检查' })
    const running = buildMessageDisplaySegments(initial.blocks, '')[0]!.rows
    expect(running.map(row => row.type)).toEqual(['tool-group', 'tool'])
    expect(running[1]?.type === 'tool' && toolCommand(running[1].block)).toBe('echo 你好')
    for (const chunk of ['你好', '🙂']) {
      dispatch('response.block.updated', {
        block_id: command.id,
        updates: { status: 'streaming', tool_output_delta: chunk },
      })
      expect(timeline().segments[1]).toBe(initial.segments[1])
      expect(collectMobileSubagents(state)).toBe(agents)
    }
    expect(rootProcessingBlocks(state[0]!.blocks)?.at(-1)).toHaveProperty('toolOutput', '你好🙂')
    const done = { ...command, status: 'done' }
    dispatch('response.block.updated', {
      block_id: command.id,
      block: done,
      updates: { status: 'done' },
    })
    expect(state[0]?.blocks?.at(-1)).toMatchObject({ status: 'done', toolOutput: '你好🙂' })
    dispatch('response.completed', { blocks: [done] })
    expect(buildMessageDisplaySegments(timeline().blocks, '')[0]!.rows).toMatchObject([
      {
        type: 'tool-group',
        label: '已运行 2 条命令',
        blocks: [{ id: 'before' }, { id: 'job', toolOutput: '你好🙂' }],
      },
    ])
    expect(initial.blocks.at(-1)?.status).toBe('streaming')
    expect(mobileSubagentSummary(state).active).toBe(1)
  })

  it('accepts the first final child text after the agent and then the parent reply finish', () => {
    const child = {
      id: 'agent-block:reply',
      type: 'text',
      parent_tool_use_id: rawAgent.id,
      content: 'Draft',
      status: 'streaming',
    }
    let state = history([rawAgent, child])
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'parent-turn', data } },
      })
    }
    dispatch('response.block.updated', {
      block_id: rawAgent.id,
      updates: { status: 'done', agent_status: 'done' },
    })
    dispatch('response.completed', {})
    for (const content of ['Complete child reply', 'Stale replay']) {
      dispatch('response.block.updated', {
        block_id: child.id,
        updates: { content, status: 'done' },
      })
    }
    const agent = collectMobileSubagents(state)[0]!
    expect(mobileSubagentPreviewSource(agent).children).toMatchObject([
      { content: 'Complete child reply', status: 'done' },
    ])
    expect(mobileSubagentActive(agent)).toBe(false)
    expect(state[0]?.status).toBe('completed')
  })

  it('leaves child tools running and retains output omitted from the final command event', () => {
    let state: ReturnType<typeof chatReducer> = []
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    }
    const command = {
      id: 'call',
      type: 'tool',
      tool_name: 'bash',
      parent_tool_use_id: rawAgent.id,
      render_payload: { kind: 'command_execution', status: 'inProgress' },
      status: 'pending',
    }
    dispatch('response.block.created', {
      block: { id: 'main', type: 'tool', tool_name: 'bash', status: 'done' },
    })
    dispatch('response.block.created', { block: rawAgent })
    dispatch('response.block.created', { block: command })
    dispatch('response.block.created', {
      block: { ...command, id: 'search', tool_name: 'web_search', render_payload: undefined },
    })
    dispatch('response.completed', {})
    const visible = projectAssistantTimeline(state[0]!).blocks
    const earlier = collectMobileSubagents(state)
    expect(visible.map(block => block.id)).toEqual(['main'])
    dispatch('response.block.updated', {
      block_id: command.id,
      updates: { status: 'streaming', tool_output_delta: 'failed' },
    })
    dispatch('response.block.updated', {
      block_id: command.id,
      block: {
        ...command,
        status: 'done',
        render_payload: { kind: 'command_execution', status: 'failed', exitCode: 1 },
      },
      updates: { status: 'error' },
    })
    expect(collectMobileSubagents(state)[0]?.children).toMatchObject([
      { id: 'call', status: 'error', toolOutput: 'failed', renderPayload: { exitCode: 1 } },
      { id: 'search', status: 'pending' },
    ])
    expect(projectAssistantTimeline(state[0]!).blocks).toBe(visible)
    expect(earlier[0]?.children?.[0]?.status).toBe('pending')
    expect(state[0]?.status).toBe('completed')
  })

  it.each(['spawn', 'wait'])(
    'settles a child only on its own thread after guidance during %s',
    guidedTurn => {
      const taskId = 'task'
      const block = { ...rawAgent, id: 'subagent-child-thread' }
      let state: ReturnType<typeof chatReducer> = []
      const send = (subtaskId: string, name: string, data: Record<string, unknown>) => {
        state = chatReducer(state, {
          type: 'stream',
          event: { name, payload: { taskId, subtaskId, data } },
        })
      }
      const start = (turn: string) => {
        send(turn, 'response.created', { task: { taskId, threadId: 'root' } })
        if (turn !== guidedTurn) return
        if (turn === 'spawn') {
          state = chatReducer(state, {
            type: 'follow-up',
            message: {
              id: 'guide',
              role: 'user',
              runtimeGuidance: true,
              taskId,
              subtaskId: turn,
              content: 'Continue',
              createdAt: 1,
              status: 'pending',
            },
          })
        }
        send(turn, 'response.guidance.applied', {
          client_guidance_id: 'guide',
          message: 'Continue',
        })
      }
      start('spawn')
      send('spawn', 'response.block.created', { block })
      send('spawn', 'response.completed', {})
      start('wait')
      expect(state.some(message => message.runtimeGuidanceContinuation)).toBe(true)
      const finish = {
        block_id: block.id,
        updates: { status: 'done', agent_status: 'done' },
      }
      send('wait', 'response.block.updated', { ...finish, threadId: 'other' })
      expect(mobileSubagentSummary(state).active).toBe(1)
      send('wait', 'response.block.updated', finish)
      expect(collectMobileSubagents(state)).toMatchObject([{ id: block.id, status: 'done' }])
      expect(mobileSubagentSummary(state).active).toBe(0)
    }
  )

  it('keeps child output under the original agent across guidance and reconnect', () => {
    let state: ReturnType<typeof chatReducer> = []
    const dispatch = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'turn', data } },
      })
    }
    const child = {
      id: 'agent-block:reply',
      type: 'text',
      parent_tool_use_id: rawAgent.id,
      content: 'Read',
      status: 'streaming',
    } as const
    const append = (content_delta: string) =>
      dispatch('response.block.updated', {
        block_id: child.id,
        updates: { content_delta, status: 'streaming' },
      })
    const visible = () => ({
      child: collectMobileSubagents(state)[0]?.children,
      main: state
        .flatMap(row => projectAssistantTimeline(row).blocks)
        .filter(block => block.id === child.id),
    })
    dispatch('response.block.created', { block: rawAgent })
    dispatch('response.guidance.applied', { client_guidance_id: 'guide', message: 'Continue' })
    dispatch('response.block.created', { block: child })
    append(' files')
    const live = visible()
    const sibling = {
      ...rawAgent,
      id: 'other-block',
      agent_thread_id: 'other-thread',
      status: 'done' as const,
    }
    const page = projectMobileRuntimeTranscript({
      taskId: 'task',
      workspacePath: '/project',
      runtime: 'codex',
      running: true,
      messages: [],
      runtimeTurns: [],
      turns: [
        {
          id: 'turn',
          status: 'inProgress',
          items: [
            { id: rawAgent.id, type: 'block', block: rawAgent },
            { id: sibling.id, type: 'block', block: sibling },
            {
              id: 'guide',
              type: 'user_message',
              message: {
                id: 'guide',
                role: 'user',
                content: 'Continue',
                runtimeGuidance: true,
              },
            },
            { id: child.id, type: 'block', block: { ...child, content: 'Read files' } },
          ],
        },
      ],
    })
    state = hydrateRuntimeTranscript(state, page, [], true, { recovering: true }).messages
    const before = collectMobileSubagents(state)
    expect(before[1]?.id).toBe(sibling.id)
    append(' now')
    const resumed = visible()
    expect(collectMobileSubagents(state)[1]).toBe(before[1])
    expect(before[0]?.children).toMatchObject([{ content: 'Read files' }])
    expect([live, resumed]).toMatchObject([
      { child: [{ id: child.id, content: 'Read files' }], main: [] },
      { child: [{ id: child.id, content: 'Read files now' }], main: [] },
    ])
    dispatch('response.block.updated', {
      block_id: child.id,
      updates: { content: 'Finished', status: 'done' },
    })
    append(' stale')
    expect(visible()).toMatchObject({ child: [{ content: 'Finished', status: 'done' }], main: [] })

    // Before the parent arrives, the child must not flash in the main reply.
    state = []
    dispatch('response.block.created', { block: child })
    expect(visible().main).toEqual([])
    append(' files')
    dispatch('response.block.created', { block: child })
    dispatch('response.block.created', { block: rawAgent })
    expect(visible()).toMatchObject({ child: [{ content: 'Read files' }], main: [] })
    dispatch('response.completed', {})
    append(' NOW')
    expect(state).toMatchObject([{ status: 'completed', content: '' }])
    expect(visible()).toMatchObject({
      child: [{ content: 'Read files NOW', status: 'streaming' }],
      main: [],
    })
    dispatch('response.block.created', {
      block: { ...child, id: 'final-only', content: 'Done', status: 'done' },
    })
    expect(visible().child?.[1]).toMatchObject({
      id: 'final-only',
      content: 'Done',
      status: 'done',
    })
    dispatch('response.block.created', {
      block: { ...rawAgent, agent_thread_id: 'replacement', children: [] },
    })
    append(' stale')
    expect(visible()).toMatchObject({ child: [], main: [] })
  })

  it('preserves native subagent identity, live child ownership, output updates and parent completion independence', () => {
    let state = history([
      rawAgent,
      { ...rawAgent, id: 'peer-agent', agent_thread_id: 'peer-thread' },
      { id: 'parent-plan', type: 'plan', content: 'Plan', status: 'streaming' },
      {
        id: 'child-text',
        type: 'text',
        parent_tool_use_id: 'agent-block',
        content: 'Inspecting',
        status: 'streaming',
      },
    ])
    const apply = (name: string, data: Record<string, unknown>) => {
      state = chatReducer(state, {
        type: 'stream',
        event: { name, payload: { subtaskId: 'parent-turn', data } },
      })
    }
    const initial = collectMobileSubagents(state)
    expect(initial[0]).toMatchObject({
      agentThreadId: 'child-thread',
      agentType: 'Explorer',
      children: [{ id: 'child-text', content: 'Inspecting' }],
    })
    // A marker-shaped example stays visible and makes repeated parsing measurable.
    const reply = 'Parent'.repeat(1024) + pluginResults.PLUGIN_WORKSPACE_RESULT_MARKER + '{}'
    apply('response.output_text.delta', { itemId: 'parent-text', delta: reply + '\r' })
    expect(collectMobileSubagents(state)).toBe(initial)
    apply('response.block.updated', { block_id: 'parent-plan', updates: { content_delta: ' A' } })
    expect(collectMobileSubagents(state)).toBe(initial)
    const preview = createPreviewOverlay(
      chatReducer([], {
        type: 'replace',
        messages: [{ id: 'preview', role: 'user', content: 'Ask' }],
      })
    )
    const parent = () => projectAssistantTimeline(preview.rows(state).at(-1)!).content
    expect(parent()).toBe(reply)
    const scans = vi.spyOn(pluginResults, 'stripPluginWorkspaceResultMarkers')
    try {
      apply('response.block.updated', {
        blockId: 'child-text',
        updates: { contentDelta: ' files' },
      })
      expect(parent()).toBe(reply)
      apply('response.output_text.delta', { itemId: 'parent-text', delta: '\nDone' })
      expect(parent()).toBe(reply + '\nDone')
      expect(collectMobileSubagents(state)[0]?.children?.[0]).toHaveProperty(
        'content',
        'Inspecting files'
      )
      expect(initial[0]?.children?.[0]).toHaveProperty('content', 'Inspecting')
      apply('response.block.updated', {
        block_id: 'parent-plan',
        updates: { parent_tool_use_id: 'agent-block', content_delta: ' B' },
      })
      expect(collectMobileSubagents(state)[0]?.children).toContainEqual(
        expect.objectContaining({ id: 'parent-plan', content: 'Plan A B' })
      )
      apply('response.completed', {})
      const completed = state[0]!
      const visible = projectAssistantTimeline(completed).blocks
      for (const id of ['late-1', 'late-2']) {
        apply('response.block.created', {
          block: {
            id,
            type: 'text',
            parent_tool_use_id: rawAgent.id,
            content: id,
            status: 'streaming',
          },
        })
        expect(collectMobileSubagents(state)[0]?.children?.at(-1)?.id).toBe(id)
        expect(parent()).toBe(reply + '\nDone')
        expect(projectAssistantTimeline(state[0]!).blocks).toBe(visible)
        expect(state[0]?.status).toBe('completed')
        expect(state[0]?.runtimeDisplayItems?.at(-2)?.id).toBe(id)
        expect(state[0]?.runtimeDisplayItems?.at(-1)?.id).toBe('parent-text')
      }
      expect(completed.runtimeDisplayItems?.length).toBe(state[0]!.runtimeDisplayItems!.length - 2)
      expect(scans.mock.calls.filter(([text]) => text.length >= reply.length)).toHaveLength(0)
    } finally {
      scans.mockRestore()
    }
    const running = collectMobileSubagents(state)
    expect(running[0]?.status).toBe('streaming')
    expect(mobileSubagentSummary(state).active).toBe(2)
    const completed = state
    apply('response.in_progress', {})
    apply('response.block.created', {
      block: { id: 'resumed', type: 'tool', tool_name: 'bash', status: 'pending' },
    })
    expect(projectAssistantTimeline(state[0]!).segments.at(-1)?.kind).toBe('processing')
    apply('response.output_text.delta', { itemId: 'parent-text', delta: ' again' })
    expect(projectAssistantTimeline(state[0]!).segments.at(-2)).toMatchObject({
      kind: 'content',
      content: reply + '\nDone again',
    })
    state = completed
    apply('response.block.updated', {
      blockId: 'agent-block',
      updates: { output: 'Result', summary: 'Reviewed', agentStatus: 'done', status: 'done' },
    })
    expect(collectMobileSubagents(state)[0]).toMatchObject({
      output: 'Result',
      summary: 'Reviewed',
      agentStatus: 'done',
      status: 'done',
    })
    const settled = collectMobileSubagents(state)
    expect(mobileSubagentActive(settled[0]!)).toBe(false)
    expect(settled[0]?.children).toBe(running[0]?.children)
    expect(settled[1]).toBe(running[1])
    expect(running[0]?.status).toBe('streaming')
    expect(mobileSubagentSummary(state).active).toBe(1)
  })

  it('refreshes a child plan whose owner only appears in the nested copy', () => {
    const plan = { id: 'plan', type: 'plan', content: 'Read', status: 'streaming' }
    const state = history([{ ...rawAgent, children: [plan] }, plan])
    const initial = collectMobileSubagents(state)
    const next = chatReducer(state, {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'parent-turn',
          data: { block_id: plan.id, updates: { content_delta: ' files' } },
        },
      },
    })
    expect(collectMobileSubagents(next)[0]?.children?.[0]).toHaveProperty('content', 'Read files')
    expect(initial[0]?.children?.[0]).toHaveProperty('content', 'Read')
  })

  it('uses the shared persisted spawn/wait projection instead of counting tool calls as separate agents', () => {
    const state = history([
      {
        id: 'spawn',
        type: 'tool',
        toolName: 'multi_agent_v1.spawn_agent',
        toolInput: { message: 'Say hello', agent_type: 'explorer' },
        toolOutput: JSON.stringify({ agent_id: 'agent-1' }),
        status: 'done',
      },
      {
        id: 'wait',
        type: 'tool',
        toolName: 'multi_agent_v1.wait_agent',
        toolInput: { targets: ['agent-1'] },
        toolOutput: JSON.stringify({ status: 'completed' }),
        status: 'done',
      },
    ])
    expect(collectMobileSubagents(state)).toEqual([
      expect.objectContaining({
        agentThreadId: 'agent-1',
        description: 'Say hello',
        status: 'done',
      }),
    ])
  })

  it('collects descendants and keeps the latest duplicate child identity without reordering it', () => {
    const first = history([
      { ...rawAgent, children: [{ ...rawAgent, id: 'nested', agent_thread_id: 'nested-thread' }] },
    ])
    const later = history([{ ...rawAgent, id: 'later-block', output: 'Latest', status: 'done' }])
    expect(collectMobileSubagents([...first, ...later])).toMatchObject([
      { id: 'later-block', agentThreadId: 'child-thread', output: 'Latest' },
      { id: 'nested', agentThreadId: 'nested-thread' },
    ])
  })

  it('preserves canonical file-change ownership when normalized native blocks are reused in child panels', () => {
    const source = {
      version: 1,
      status: 'active',
      artifact_id: 'artifact',
      device_id: 'owner',
      workspace_path: '/child-tree',
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [{ path: 'a.ts', change_type: 'created', additions: 1, deletions: 0, binary: false }],
      diff: 'diff --git a/a.ts b/a.ts\n+new',
    }
    const initial = history([
      { id: 'diff', type: 'file_changes', file_changes: source, status: 'done' },
    ])
    const repeated = chatReducer([], {
      type: 'replace',
      messages: initial.map(message => ({
        ...message,
        blocks: message.blocks?.map(block => ({ ...block })),
      })),
    })
    expect(repeated[0]?.fileChanges?.source).toMatchObject(source)
  })
})
