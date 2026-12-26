import { describe, expect, it } from 'vitest'
import { chatReducer, type RuntimeStreamEvent } from './chatReducer'
import { projectAssistantTimeline, processingDurationLabel } from './messagePresentation'
import { projectMobileRuntimeTranscript } from './runtimeTranscript'
import { hydrateRuntimeTranscript } from './runtimeTranscriptHydration'

describe('command events and transcript ordering', () => {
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
    const replayed = chatReducer(hydrated.messages, {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'turn',
          data: {
            block_id: 'command',
            block: { ...command, status: 'streaming' },
            updates: { status: 'streaming' },
          },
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

  it.each(['done', 'error'] as const)(
    'keeps an observed command exit (%s) across stale refreshes and page overlaps',
    status => {
      const command = {
        id: 'command',
        type: 'tool',
        tool_name: 'bash',
        status: 'pending',
        render_payload: { kind: 'command_execution', status: 'inProgress', processId: '42' },
      } as const
      const stale = {
        id: 'runtime-view:turn:assistant',
        role: 'assistant',
        subtaskId: 'turn',
        content: 'Finished',
        status: 'done',
        blocks: [command],
      }
      const initial = chatReducer([], { type: 'replace', messages: [stale] })
      const result = {
        status,
        toolOutput: 'output',
        renderPayload: {
          kind: 'command_execution',
          status: status === 'done' ? 'completed' : 'failed',
          exitCode: status === 'done' ? 0 : 1,
        },
      }
      const exited = chatReducer(initial, {
        type: 'stream',
        event: {
          name: 'response.block.updated',
          payload: { subtaskId: 'turn', data: { block_id: 'command', updates: result } },
        },
      })
      const refreshed = hydrateRuntimeTranscript(
        exited,
        {
          taskId: 'task',
          workspacePath: '/work',
          runtime: 'codex',
          running: false,
          messages: [
            { ...stale, content: 'Updated answer' },
            { ...stale, id: 'runtime-view:other:assistant', subtaskId: 'other' },
          ],
        },
        [],
        true
      ).messages
      expect(refreshed).toMatchObject([
        { content: 'Updated answer', blocks: [result] },
        { subtaskId: 'other', blocks: [{ id: 'command', status: 'pending' }] },
      ])
      const regrouped = projectMobileRuntimeTranscript({
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        running: false,
        messages: [],
        turns: [
          {
            id: 'turn',
            status: 'completed',
            items: [
              { id: 'earlier', type: 'assistant_text', content: 'Earlier' },
              {
                id: 'guide',
                type: 'user_message',
                message: {
                  id: 'guide',
                  role: 'user',
                  content: 'Update',
                  runtimeGuidance: true,
                },
              },
              { id: command.id, type: 'block', block: command },
              { id: 'reply', type: 'assistant_text', content: 'Finished' },
            ],
          },
        ],
      })
      expect(hydrateRuntimeTranscript(exited, regrouped, [], true).messages).toMatchObject([
        { content: 'Earlier' },
        { content: 'Update' },
        { content: 'Finished', blocks: [{ toolName: 'conversation_guidance' }, result] },
      ])
      const lateExit = chatReducer(initial, {
        type: 'merge-latest',
        running: true,
        messages: [
          { ...stale, status: 'streaming', content: '', blocks: [{ ...command, ...result }] },
        ],
      })
      expect(lateExit).toMatchObject([
        { status: 'completed', content: 'Finished', blocks: [result] },
      ])
      const partial = chatReducer([], {
        type: 'replace',
        messages: [{ ...stale, blocks: [{ ...command, render_payload: undefined }] }],
      })
      const paged = chatReducer(partial, {
        type: 'prepend',
        messages: [{ ...stale, blocks: [{ ...command, ...result }] }],
      })
      expect(paged).toMatchObject([{ blocks: [result] }])
      expect(partial[0]!.blocks![0]!.status).toBe('pending')

      const silent = { ...command, status, renderPayload: result.renderPayload }
      const settled = chatReducer([], {
        type: 'replace',
        messages: [{ ...stale, threadId: 'current', blocks: [silent] }],
      })
      const refresh = (threadId: string) =>
        chatReducer(settled, { type: 'merge-latest', messages: [{ ...stale, threadId }] })
      expect(refresh('current')[0]!.blocks![0]).toMatchObject({
        status,
        renderPayload: result.renderPayload,
      })
      expect(refresh('other')[0]!.blocks![0]!.status).toBe('pending')
    }
  )

  it('keeps a running process truthful after turn completion and handles its late exit', () => {
    const command = {
      id: 'command',
      type: 'tool',
      tool_name: 'bash',
      status: 'streaming',
      renderPayload: { kind: 'command_execution', status: 'inProgress' },
    }
    const running = chatReducer([], {
      type: 'stream',
      event: {
        name: 'response.block.created',
        payload: { subtaskId: 'turn', data: { block: command } },
      },
    })
    const interaction = chatReducer(running, {
      type: 'stream',
      event: {
        name: 'response.block.updated',
        payload: {
          subtaskId: 'turn',
          data: {
            block_id: 'command',
            updates: { render_payload: { kind: 'command_execution', processId: '42', stdin: '' } },
          },
        },
      },
    })
    const reply = chatReducer(interaction, {
      type: 'stream',
      event: {
        name: 'response.completed',
        payload: { subtaskId: 'turn', data: { value: '完成。' } },
      },
    })
    expect(reply[0]).toMatchObject({
      status: 'completed',
      content: '完成。',
      blocks: [{ status: 'streaming', renderPayload: { status: 'inProgress', processId: '42' } }],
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
})
