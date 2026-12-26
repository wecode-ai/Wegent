import { describe, expect, it } from 'vitest'

import { chatReducer, type RuntimeStreamEvent } from './chatReducer'
import {
  generatedImagesFromBlocks,
  projectAssistantTimeline,
  processingDurationLabel,
} from './messagePresentation'
import { projectMobileRuntimeTranscript } from './runtimeTranscript'
import { hydrateRuntimeTranscript } from './runtimeTranscriptHydration'
import type { Attachment, ChatMessage } from '@/types/runtime'

const attachment: Attachment = {
  id: 17,
  filename: 'report.png',
  file_size: 120,
  mime_type: 'image/png',
  status: 'ready',
  file_extension: 'png',
  created_at: '2026-11-14T10:00:00Z',
  workspace_file: { device_id: 'storage-device', workspace_path: '/worktree', path: 'report.png' },
  image_width: 320,
  image_height: 180,
  ui_group_id: 'artifact',
  ui_group_role: 'primary',
  ui_kind: 'appshot',
}

function stream(state: ReturnType<typeof chatReducer>, event: RuntimeStreamEvent) {
  return chatReducer(state, { type: 'stream', event })
}

describe('chatReducer', () => {
  it.each([true, false])(
    'keeps one guidance boundary when delivery arrives first=%s',
    appliedFirst => {
      const initial = stream([], {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'before', delta: 'Inspect' } },
      })
      const applied = {
        name: 'response.guidance.applied',
        payload: {
          subtaskId: 'turn',
          data: {
            clientGuidanceId: 'g',
            guidanceId: 'native',
            message: 'Fix it',
            appliedAtMs: 1234,
          },
        },
      }
      const receipt = chatReducer(appliedFirst ? stream(initial, applied) : initial, {
        type: 'follow-up',
        message: {
          id: 'g',
          role: 'user',
          status: 'pending',
          runtimeGuidance: true,
          content: 'Fix it',
          subtaskId: 'turn',
          turnId: 'turn',
          createdAt: 1233,
          attachments: [attachment],
        },
      })
      expect(receipt[2]?.blocks?.[0]).toMatchObject({
        toolName: 'conversation_guidance',
        status: appliedFirst ? 'done' : 'streaming',
      })
      const continued = stream(receipt, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { itemId: 'after', delta: 'Fixed' } },
      })
      const delivered = stream(continued, applied)
      expect(delivered.map(item => item.content)).toEqual(['Inspect', 'Fix it', 'Fixed'])
      expect(delivered[1]).toMatchObject({ status: 'completed', attachments: [attachment] })
      expect(delivered[2].blocks?.[0]).toMatchObject({ status: 'done' })
      expect(stream(delivered, applied)).toBe(delivered)
      if (!appliedFirst) {
        const ended = stream(receipt, {
          name: 'response.completed',
          payload: { subtaskId: 'turn', data: {} },
        })
        expect(ended[2].blocks?.[0]?.status).toBe('error')
      }
    }
  )

  it('keeps subsequent guidance addressable when an earlier receipt lacked a turn', () => {
    const guide = (state: ChatMessage[], id: string, subtaskId?: string) =>
      chatReducer(state, {
        type: 'follow-up',
        message: {
          id,
          role: 'user',
          runtimeGuidance: true,
          content: id,
          status: 'pending',
          subtaskId,
          createdAt: 1,
        },
      })
    const apply = (state: ChatMessage[], id: string) =>
      stream(state, {
        name: 'response.guidance.applied',
        payload: { subtaskId: 'turn', data: { clientGuidanceId: id, message: id } },
      })
    const messages = guide(guide([], 'a'), 'b', 'turn')
    const applied = apply(apply(messages, 'a'), 'b')
    expect(applied.map(message => message.blocks?.[0]?.status ?? message.id)).toEqual([
      'a',
      'done',
      'b',
      'done',
    ])
  })

  it('preserves canonical diff identity and bytes on transcript summaries and blocks', () => {
    const source = {
      version: 1 as const,
      status: 'active' as const,
      artifact_id: 'artifact',
      device_id: 'storage',
      workspace_path: '/original',
      file_count: 1,
      additions: 1,
      deletions: 0,
      files: [
        {
          path: 'a.ts',
          change_type: 'created' as const,
          additions: 1,
          deletions: 0,
          binary: false,
        },
      ],
      diff: 'diff --git a/a.ts b/a.ts\n+hello',
    }
    const [message] = chatReducer([], {
      type: 'replace',
      messages: [
        {
          id: 'assistant',
          role: 'assistant',
          content: '',
          subtaskId: 'turn',
          blocks: [{ id: 'changes', type: 'file_changes', file_changes: source, status: 'done' }],
        },
      ],
    })
    expect(message.fileChanges?.source).toMatchObject(source)
    expect(message.blocks?.[0]).toMatchObject({ fileChanges: { source } })
    const streamed = stream([], {
      name: 'response.completed',
      payload: { subtaskId: 'turn', data: { file_changes: source } },
    })
    expect(streamed[0].fileChanges?.source).toMatchObject(source)
  })
  it('keeps complete attachment metadata through canonical projection and message hydration', () => {
    const transcript = projectMobileRuntimeTranscript({
      taskId: 'task',
      workspacePath: '/worktree',
      runtime: 'codex',
      messages: [],
      runtimeTurns: [],
      turns: [
        {
          id: 'turn',
          status: 'completed',
          items: [
            {
              id: 'input',
              type: 'user_message',
              message: {
                id: 'provider-user',
                clientUserMessageId: 'user',
                role: 'user',
                content: 'Inspect',
                attachments: [attachment],
              },
            },
          ],
        },
      ],
    })
    const [message] = chatReducer([], { type: 'replace', messages: transcript.messages })
    expect(message.id).toBe('user')
    expect(message.attachments).toEqual([attachment])
  })

  it('retains optimistic attachments when confirmation and reconnect omit optional metadata', () => {
    const optimistic = chatReducer([], {
      type: 'optimistic-user',
      id: 'user',
      content: 'Inspect',
      createdAt: 10,
      attachments: [attachment],
    })
    const delivered = chatReducer(optimistic, { type: 'user-delivered', id: 'user' })
    expect(delivered[0]).toMatchObject({ attachments: [attachment], pendingDelivery: false })
    const result = hydrateRuntimeTranscript(
      delivered,
      {
        taskId: 'task',
        workspacePath: '/worktree',
        runtime: 'codex',
        messages: [
          { id: 'provider-user', clientUserMessageId: 'user', role: 'user', content: 'Inspect' },
        ],
      },
      [],
      true
    )
    expect(result.messages).toHaveLength(1)
    expect(result.messages[0].attachments).toEqual([attachment])
  })

  it('accepts authoritative attachment updates and explicit removal without reviving old attachments', () => {
    const original = chatReducer([], {
      type: 'replace',
      messages: [{ id: 'user', role: 'user', content: 'Inspect', attachments: [attachment] }],
    })
    const updated = { ...attachment, filename: 'renamed.png', image_width: 640 }
    const merged = chatReducer(original, {
      type: 'merge-latest',
      messages: [{ id: 'user', role: 'user', content: 'Inspect', attachments: [updated] }],
    })
    expect(merged[0].attachments).toEqual([updated])
    const removed = chatReducer(merged, {
      type: 'merge-latest',
      messages: [{ id: 'user', role: 'user', content: 'Inspect', attachments: [] }],
    })
    const prepended = chatReducer(removed, {
      type: 'prepend',
      messages: [{ id: 'user', role: 'user', content: 'Inspect', attachments: [attachment] }],
    })
    expect(prepended[0].attachments).toEqual([])
  })

  it('does not lose attachments at an overlapping pagination boundary', () => {
    const current = chatReducer([], {
      type: 'replace',
      messages: [{ id: 'user', role: 'user', content: 'Inspect' }],
    })
    const prepended = chatReducer(current, {
      type: 'prepend',
      messages: [{ id: 'user', role: 'user', content: 'Inspect', attachments: [attachment] }],
    })
    expect(prepended).toHaveLength(1)
    expect(prepended[0].attachments).toEqual([attachment])
  })

  it('joins a streamed reply to its canonical reconnect snapshot without duplicating it', () => {
    const previous = stream([], {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn-1', data: { itemId: 'reply', delta: 'Hel', offset: 0 } },
    })
    const transcript = projectMobileRuntimeTranscript({
      taskId: 'task-1',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [],
      runtimeTurns: [],
      turns: [
        {
          id: 'turn-1',
          status: 'inProgress',
          items: [{ id: 'reply', type: 'assistant_text', content: 'Hel' }],
        },
      ],
    })
    const result = hydrateRuntimeTranscript(
      previous,
      transcript,
      [
        {
          type: 'stream',
          event: {
            name: 'response.output_text.delta',
            payload: { subtaskId: 'turn-1', data: { itemId: 'reply', delta: 'lo', offset: 3 } },
          },
        },
      ],
      true
    )
    expect(result.resetPagination).toBe(false)
    expect(result.messages).toMatchObject([
      {
        id: previous[0].id,
        subtaskId: 'turn-1',
        content: 'Hello',
        runtimeDisplayItems: [{ id: 'reply', content: 'Hello' }],
        status: 'streaming',
      },
    ])
  })

  it('continues the latest guidance view while late tool updates retain their original owner', () => {
    const transcript = projectMobileRuntimeTranscript({
      taskId: 'task-1',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [],
      runtimeTurns: [],
      turns: [
        {
          id: 'turn-1',
          status: 'inProgress',
          items: [
            { id: 'before', type: 'assistant_text', content: 'Inspect' },
            {
              id: 'command',
              type: 'block',
              block: { id: 'command', type: 'tool', tool_name: 'bash', status: 'pending' },
            },
            {
              id: 'guide',
              type: 'user_message',
              message: { id: 'guide', role: 'user', content: 'Fix it', runtimeGuidance: true },
            },
            { id: 'after', type: 'assistant_text', content: 'Fi' },
          ],
        },
      ],
    })
    const initial = chatReducer([], { type: 'replace', messages: transcript.messages })
    const continued = stream(initial, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn-1', data: { itemId: 'after', delta: 'xed', offset: 2 } },
    })
    const result = stream(continued, {
      name: 'response.block.updated',
      payload: { subtaskId: 'turn-1', data: { blockId: 'command', updates: { status: 'done' } } },
    })
    expect(result.map(message => message.content)).toEqual(['Inspect', 'Fix it', 'Fixed'])
    expect(result[0].blocks?.find(block => block.id === 'command')?.status).toBe('done')
    expect(result[2].blocks?.some(block => block.id === 'command')).toBe(false)
  })

  it('hydrates canonical transcript identity, blocks, status, errors and timestamps', () => {
    const result = chatReducer([], {
      type: 'replace',
      messages: [
        {
          id: 'provider-user-id',
          clientUserMessageId: 'user-1',
          role: 'user',
          content: '开始',
          createdAt: 1788099302000,
        },
        {
          id: 'assistant-1',
          subtaskId: 'turn-1',
          role: 'assistant',
          content: '# 完成',
          status: 'completed',
          blocks: [
            {
              id: 'tool-1',
              type: 'tool',
              tool_name: 'bash',
              status: 'done',
              createdAt: 1788099303000,
            },
          ],
        },
      ],
    })

    expect(result[0]).toMatchObject({ id: 'user-1', createdAt: 1788099302000 })
    expect(result[1]).toMatchObject({
      id: 'assistant-1',
      subtaskId: 'turn-1',
      content: '# 完成',
      status: 'completed',
      blocks: [{ id: 'tool-1', type: 'tool', toolName: 'bash', status: 'done' }],
    })
  })

  it('prepends an older transcript page without duplicating boundary messages', () => {
    const recent = chatReducer([], {
      type: 'replace',
      messages: [
        { id: 'message-5', role: 'user', content: 'recent' },
        { id: 'message-6', role: 'assistant', content: 'latest' },
      ],
    })
    const combined = chatReducer(recent, {
      type: 'prepend',
      messages: [
        { id: 'message-4', role: 'assistant', content: 'older' },
        { id: 'message-5', role: 'user', content: 'recent' },
      ],
    })

    expect(combined.map(message => message.id)).toEqual(['message-4', 'message-5', 'message-6'])
  })

  it('restores file change blocks and the turn summary from transcript history', () => {
    const [message] = chatReducer([], {
      type: 'replace',
      messages: [
        {
          id: 'assistant-file-edit',
          subtaskId: 'turn-file-edit',
          role: 'assistant',
          content: '已写入 abc.txt。',
          status: 'completed',
          blocks: [
            {
              id: 'apply-patch-1',
              type: 'tool',
              tool_name: 'apply_patch',
              status: 'done',
            },
            {
              id: 'file-changes-1',
              type: 'file_changes',
              status: 'done',
              file_changes: {
                file_count: 1,
                additions: 1,
                deletions: 0,
                files: [
                  {
                    path: 'abc.txt',
                    change_type: 'created',
                    additions: 1,
                    deletions: 0,
                    binary: false,
                  },
                ],
              },
            },
          ],
        },
      ],
    })

    expect(message).toMatchObject({
      fileChanges: { fileCount: 1, additions: 1, deletions: 0 },
      blocks: [
        { type: 'tool', toolName: 'apply_patch' },
        {
          type: 'file_changes',
          fileChanges: { files: [{ path: 'abc.txt', changeType: 'created' }] },
        },
      ],
    })
  })

  it('assembles Wework reasoning and Markdown output by subtask and item identity', () => {
    const started = stream([], {
      name: 'response.created',
      payload: { taskId: 'task-1', subtaskId: 'turn-1', data: {} },
    })
    const reasoning = stream(started, {
      name: 'response.reasoning_summary_text.delta',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { delta: '分析', offset: 0 },
      },
    })
    const output = stream(reasoning, {
      name: 'response.output_text.delta',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { item_id: 'item-1', delta: '# 标题\n\n- 条目', offset: 0 },
      },
    })

    expect(reasoning[0]).toMatchObject({
      id: 'runtime-view:turn-1:assistant',
      streamingThinkingContent: '分析',
      status: 'streaming',
      blocks: [{ type: 'thinking', content: '分析' }],
    })
    expect(output[0]).toMatchObject({
      content: '# 标题\n\n- 条目',
      runtimeDisplayItems: [
        { id: 'thinking-turn-1-1', type: 'block' },
        { id: 'item-1', type: 'assistant_text', content: '# 标题\n\n- 条目' },
      ],
      streamingThinkingContent: undefined,
      status: 'streaming',
    })
  })

  it('keeps visible tools and images stable while reasoning streams, then applies tool changes', () => {
    const emit = (name: string, data: Record<string, unknown>) => ({
      name,
      payload: { subtaskId: 'turn', data },
    })
    const created = stream(
      [],
      emit('response.block.created', {
        block: {
          id: 'image',
          type: 'tool',
          tool_name: 'image_generation',
          status: 'streaming',
          render_payload: { imageBase64: 'aW1hZ2U=', mimeType: 'image/png' },
        },
      })
    )
    let state = stream(created, emit('response.reasoning_summary_text.delta', { delta: 'Start' }))
    const tools = projectAssistantTimeline(state[0]!).blocks
    const images = generatedImagesFromBlocks(state[0]!.blocks)
    expect(images[0]?.src).toBe('data:image/png;base64,aW1hZ2U=')
    for (const text of [' A', ' B']) {
      state = stream(state, emit('response.reasoning_summary_text.delta', { delta: text }))
      expect(projectAssistantTimeline(state[0]!, true).blocks.at(-1)).toMatchObject({
        type: 'thinking',
        content: expect.stringContaining(text),
      })
      expect(projectAssistantTimeline(state[0]!).blocks).toBe(tools)
      expect(generatedImagesFromBlocks(state[0]!.blocks)).toBe(images)
    }
    state = stream(
      state,
      emit('response.block.updated', {
        block_id: 'image',
        updates: { status: 'done', render_payload: { imageBase64: 'bmV3', mimeType: 'image/png' } },
      })
    )
    expect(projectAssistantTimeline(state[0]!).blocks[0]?.status).toBe('done')
    expect(generatedImagesFromBlocks(state[0]!.blocks)[0]?.src).toBe('data:image/png;base64,bmV3')
    expect(tools[0]?.status).toBe('streaming')
  })

  it('uses output_text.done as an authoritative item snapshot', () => {
    const partial = stream([], {
      name: 'response.output_text.delta',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { itemId: 'item-1', delta: '半成', offset: 0 },
      },
    })
    const done = stream(partial, {
      name: 'response.output_text.done',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { itemId: 'item-1', text: '完整内容' },
      },
    })

    expect(done[0]).toMatchObject({
      content: '完整内容',
      runtimeDisplayItems: [{ id: 'item-1', content: '完整内容' }],
    })
  })

  it('keeps text before a later tool block and updates the tool lifecycle', () => {
    const text = stream([], {
      name: 'response.output_text.delta',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { itemId: 'item-1', delta: '先解释', offset: 0 },
      },
    })
    const tool = stream(text, {
      name: 'response.output_item.added',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { item: { id: 'call-1', type: 'shell_call', name: 'exec_command' } },
      },
    })
    const completed = stream(tool, {
      name: 'response.output_item.done',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { item: { id: 'call-1', type: 'shell_call', output: 'ok' } },
      },
    })

    expect(tool[0]?.runtimeDisplayItems).toEqual([
      { id: 'item-1', type: 'assistant_text', content: '先解释' },
      { id: 'call-1', type: 'block' },
    ])
    expect(tool[0]?.blocks).toMatchObject([
      { id: 'call-1', type: 'tool', toolName: 'bash', status: 'pending' },
    ])
    expect(completed[0]?.blocks?.[0]).toMatchObject({ status: 'done', toolOutput: 'ok' })
  })

  it('reconciles streamed commentary and its completed block before the next tool (phone trace)', () => {
    const text = '检查🙂当前会话'
    let state = stream([], {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { item_id: 'message', delta: text } },
    })
    state = stream(state, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          block: {
            id: 'message',
            type: 'text',
            content: text,
            status: 'done',
            process_item_id: 'message',
          },
        },
      },
    })
    expect(state[0].content).toBe('')
    expect(state[0].runtimeDisplayItems).toEqual([{ id: 'message', type: 'block' }])
    state = stream(state, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          block: {
            id: 'tool',
            type: 'tool',
            tool_name: 'exec_command',
            status: 'pending',
          },
        },
      },
    })
    expect(state[0].blocks?.map(block => block.id)).toEqual(['message', 'tool'])
    expect(state[0].blocks?.filter(block => block.type === 'text')).toMatchObject([
      { id: 'message', content: text },
    ])
  })

  it('preserves provider identities across tool boundaries and updates late snapshots in place', () => {
    let state = stream([], {
      name: 'response.output_text.delta',
      payload: {
        subtaskId: 'turn',
        data: { item_id: 'first', delta: '重复🙂', offset: 100, block_offset: 0 },
      },
    })
    state = stream(state, {
      name: 'response.output_item.added',
      payload: { subtaskId: 'turn', data: { item: { id: 'tool', type: 'shell_call' } } },
    })
    state = stream(state, {
      name: 'response.output_text.delta',
      payload: {
        subtaskId: 'turn',
        data: { item_id: 'first', delta: '🙂', offset: 103, block_offset: 2 },
      },
    })
    expect(state[0].content).toBe('重复🙂')
    state = stream(state, {
      name: 'response.output_text.done',
      payload: { subtaskId: 'turn', data: { item_id: 'first', text: '修正🙂' } },
    })
    expect(state[0].content).toBe('修正🙂')
    expect(state[0].runtimeDisplayItems).toEqual([
      { id: 'first', type: 'assistant_text', content: '修正🙂' },
      { id: 'tool', type: 'block' },
    ])
    state = stream(state, {
      name: 'response.output_text.delta',
      payload: { subtaskId: 'turn', data: { item_id: 'second', delta: '修正🙂', block_offset: 0 } },
    })
    expect(state[0].content).toBe('修正🙂\n\n修正🙂')
    expect(state[0].runtimeDisplayItems?.at(-1)).toEqual({
      id: 'second',
      type: 'assistant_text',
      content: '修正🙂',
    })
  })

  it('keeps different items with identical text and accepts rewritten snapshots under the original ID', () => {
    let state: ReturnType<typeof chatReducer> = []
    for (const item_id of ['first', 'second'])
      state = stream(state, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { item_id, delta: '相同内容' } },
      })
    state = stream(state, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          block: {
            id: 'first',
            type: 'text',
            content: '修订后的第一段',
            status: 'done',
          },
        },
      },
    })
    expect(state[0].content).toBe('相同内容')
    expect(state[0].blocks).toMatchObject([{ id: 'first', content: '修订后的第一段' }])
    expect(state[0].runtimeDisplayItems).toEqual([
      { id: 'first', type: 'block' },
      { id: 'second', type: 'assistant_text', content: '相同内容' },
    ])
    state = stream(state, {
      name: 'response.block.created',
      payload: {
        subtaskId: 'turn',
        data: {
          block: {
            id: 'first',
            type: 'text',
            content: '相同内容',
            status: 'done',
          },
        },
      },
    })
    expect(state[0].blocks).toMatchObject([{ id: 'first', content: '相同内容' }])
    expect(state[0].content).toBe('相同内容')
    expect(state[0].runtimeDisplayItems?.map(item => item.id)).toEqual(['first', 'second'])
  })

  it('applies response block creation and incremental updates', () => {
    const created = stream([], {
      name: 'response.block.created',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: {
          block: {
            id: 'plan-1',
            type: 'plan',
            content: '第一步',
            status: 'streaming',
            timestamp: 100,
          },
        },
      },
    })
    const updated = stream(created, {
      name: 'response.block.updated',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: {
          blockId: 'plan-1',
          updates: { contentDelta: '\n第二步', status: 'done', durationMs: 25 },
        },
      },
    })

    expect(updated[0]?.blocks?.[0]).toMatchObject({
      id: 'plan-1',
      content: '第一步\n第二步',
      status: 'done',
      durationMs: 25,
      completedAt: 125,
    })
  })

  it('uses the completed response as canonical Markdown and settles open blocks', () => {
    const partial = stream([], {
      name: 'response.reasoning_summary_text.delta',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { delta: '思考' },
      },
    })
    const completed = stream(partial, {
      name: 'response.completed',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: {
          response: {
            output: [
              {
                content: [{ type: 'output_text', text: '**粗体**\n\n```ts\nconst ok = true\n```' }],
              },
            ],
            file_changes: {
              file_count: 41,
              additions: 12_000,
              deletions: 0,
              files: [
                {
                  path: 'src/App.tsx',
                  change_type: 'modified',
                  additions: 8,
                  deletions: 0,
                  binary: false,
                },
              ],
            },
          },
        },
      },
    })

    expect(completed[0]).toMatchObject({
      content: '**粗体**\n\n```ts\nconst ok = true\n```',
      streamingThinkingContent: undefined,
      status: 'completed',
      blocks: [{ type: 'thinking', status: 'done' }],
      fileChanges: {
        fileCount: 41,
        additions: 12_000,
        deletions: 0,
        files: [{ path: 'src/App.tsx', changeType: 'modified' }],
      },
    })
  })

  it('keeps Codex history order and settled tools when a command snapshot is replayed', () => {
    const command = {
      id: 'command',
      type: 'tool' as const,
      tool_name: 'bash',
      status: 'done' as const,
      timestamp: 400,
      renderPayload: { kind: 'command_execution', status: 'completed', exitCode: 0 },
    }
    const fileChanges = {
      version: 1 as const,
      status: 'active' as const,
      artifact_id: 'edit-artifact',
      device_id: 'storage',
      workspace_path: '/work',
      file_count: 1,
      additions: 3,
      deletions: 1,
      files: [
        {
          path: 'stand_in_lifecycle.rs',
          change_type: 'modified' as const,
          additions: 3,
          deletions: 1,
          binary: false,
        },
      ],
    }
    const transcript = projectMobileRuntimeTranscript({
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [
        {
          id: 'summary',
          subtaskId: 'turn',
          role: 'assistant',
          content: '完成。',
          status: 'done',
          blocks: [{ ...command, status: 'pending' }],
        },
      ],
      turns: [
        {
          id: 'turn',
          status: 'completed',
          durationMs: 450_000,
          fileChanges: fileChanges,
          items: [
            { id: 'progress', type: 'assistant_text', content: '正在核对结果。' },
            { id: command.id, type: 'block', block: command },
            {
              id: 'edit',
              type: 'block',
              block: {
                id: 'edit',
                type: 'file_changes',
                status: 'done',
                timestamp: 100,
                file_changes: fileChanges,
              },
            },
            { id: 'reply', type: 'assistant_text', content: '完成。' },
          ],
        },
      ],
    })
    const hydrated = hydrateRuntimeTranscript([], transcript, [], false)
    const replayed = stream(hydrated.messages, {
      name: 'response.block.updated',
      payload: {
        subtaskId: 'turn',
        data: {
          block_id: 'command',
          block: { ...command, status: 'streaming' },
          updates: { status: 'streaming' },
        },
      },
    })
    expect(replayed).toHaveLength(1)
    const [message] = replayed
    expect(message.status).toBe('completed')
    expect(projectAssistantTimeline(message).segments).toMatchObject([
      { kind: 'content', content: '正在核对结果。' },
      {
        kind: 'processing',
        blocks: [
          { id: 'command', status: 'done' },
          { id: 'edit', fileChanges: { fileCount: 1, additions: 3, deletions: 1 } },
        ],
      },
      { kind: 'content', content: '完成。' },
    ])
    expect(message.fileChanges).toMatchObject({ fileCount: 1, additions: 3, deletions: 1 })
    expect(
      processingDurationLabel(
        message.blocks,
        message.createdAt,
        message.completedAt,
        message.durationMs
      )
    ).toBe('用时 7分钟 30秒')
  })

  it('completes a streamed reply without an item ID in its original position', () => {
    const send = (
      state: ReturnType<typeof chatReducer>,
      name: string,
      data: Record<string, unknown>
    ) => stream(state, { name, payload: { subtaskId: 'turn', data } })
    const introduction = send([], 'response.output_text.delta', {
      itemId: 'intro',
      delta: 'Checking.',
    })
    const command = send(introduction, 'response.block.created', {
      block: { id: 'command', type: 'tool', tool_name: 'bash', status: 'done' },
    })
    const partial = send(command, 'response.output_text.delta', {
      itemId: 'reply',
      delta: 'Hel',
    })

    const [message] = send(partial, 'response.completed', { itemId: null, value: 'Hello' })

    expect(message).toMatchObject({ status: 'completed', content: 'Checking.\n\nHello' })
    expect(projectAssistantTimeline(message).segments).toMatchObject([
      { kind: 'content', content: 'Checking.' },
      { kind: 'processing', blocks: [{ id: 'command', status: 'done' }] },
      { kind: 'content', content: 'Hello' },
    ])
  })

  it('renders an independent final reply after a streamed introduction and tool', () => {
    const send = (
      state: ReturnType<typeof chatReducer>,
      name: string,
      data: Record<string, unknown>
    ) => stream(state, { name, payload: { subtaskId: 'turn', data } })
    const introduction = send([], 'response.output_text.delta', {
      itemId: 'intro',
      delta: 'Checking.',
    })
    const command = send(introduction, 'response.block.created', {
      block: { id: 'command', type: 'tool', tool_name: 'bash', status: 'done' },
    })
    const completion = { itemId: null, value: 'Final answer.' }
    const completed = send(command, 'response.completed', completion)
    const [message] = send(completed, 'response.completed', completion)

    expect(message).toMatchObject({ status: 'completed', content: 'Checking.\n\nFinal answer.' })
    expect(projectAssistantTimeline(message).segments).toMatchObject([
      { kind: 'content', content: 'Checking.' },
      { kind: 'processing', blocks: [{ id: 'command', status: 'done' }] },
      { kind: 'content', content: 'Final answer.' },
    ])
  })

  it('keeps a running process truthful after turn completion and handles its late exit', () => {
    const command = {
      id: 'command',
      type: 'tool',
      tool_name: 'bash',
      status: 'streaming',
      renderPayload: { kind: 'command_execution', status: 'inProgress' },
    }
    const running = stream([], {
      name: 'response.block.created',
      payload: { subtaskId: 'turn', data: { block: command } },
    })
    const reply = stream(running, {
      name: 'response.completed',
      payload: { subtaskId: 'turn', data: { value: '完成。' } },
    })
    expect(reply[0]).toMatchObject({
      status: 'completed',
      content: '完成。',
      blocks: [{ status: 'streaming' }],
    })
    const exitEvent: RuntimeStreamEvent = {
      name: 'response.block.updated',
      payload: {
        subtaskId: 'turn',
        data: {
          block_id: 'command',
          block: {
            ...command,
            status: 'done',
            renderPayload: { kind: 'command_execution', status: 'completed' },
          },
          updates: { status: 'done' },
        },
      },
    }
    const exited = hydrateRuntimeTranscript(
      reply,
      {
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        running: false,
        messages: [
          {
            ...reply[0],
            blocks: [command],
            runtimeItems: reply[0].runtimeDisplayItems,
          },
        ],
      },
      [{ type: 'stream', event: exitEvent }],
      true
    ).messages
    expect(exited[0]).toMatchObject({
      status: 'completed',
      content: '完成。',
      blocks: [{ status: 'done' }],
    })
    expect(projectAssistantTimeline(exited[0]).segments).toMatchObject([
      { kind: 'processing', blocks: [{ id: 'command', status: 'done' }] },
      { kind: 'content', content: '完成。' },
    ])
  })

  it('surfaces terminal stream failures only when Wework subtask identity exists', () => {
    const dropped = stream([], {
      name: 'response.failed',
      payload: { taskId: 'task-1', data: { error: { message: 'missing identity' } } },
    })
    const failed = stream([], {
      name: 'response.failed',
      payload: {
        taskId: 'task-1',
        subtaskId: 'turn-1',
        data: { error: { message: 'executor offline' } },
      },
    })

    expect(dropped).toEqual([])
    expect(failed[0]).toMatchObject({
      subtaskId: 'turn-1',
      status: 'failed',
      error: 'executor offline',
    })
  })

  it('does not duplicate replayed unicode deltas at the same code-point offset', () => {
    let state: ChatMessage[] = []
    const append = (delta: string, offset: number) => {
      state = stream(state, {
        name: 'response.output_text.delta',
        payload: { subtaskId: 'turn', data: { item_id: 'reply', delta, offset } },
      })
      return state[0]!.content
    }
    expect(append('你🙂', 0)).toBe('你🙂')
    expect(append('🙂', 1)).toBe('你🙂')
    expect(append('！', 2)).toBe('你🙂！')
    expect(append('改🙂', 1)).toBe('你改🙂')
    expect(append('。', 3)).toBe('你改🙂。')
    const full = '你改🙂。 😃\n🚀'
    expect(append(' 😃\n🚀', 4)).toBe(full)
    expect(append('🚀', 7)).toBe(full)
    expect(append('🙂。 😃', 2)).toBe(full)
    expect(append('\n', 6)).toBe(full)
    expect(append('更🤖', 5)).toBe('你改🙂。 更🤖')
    expect(append('🤖', 6)).toBe('你改🙂。 更🤖')
  })
})
