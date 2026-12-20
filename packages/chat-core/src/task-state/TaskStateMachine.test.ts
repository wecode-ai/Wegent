// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest'
import { TaskStateMachine, type TaskStateMachineDeps } from '..'

function createRuntimeActions(overrides: Partial<TaskStateMachineDeps> = {}): TaskStateMachineDeps {
  return {
    joinTask: vi.fn().mockResolvedValue({ subtasks: [] }),
    pullRuntime: vi.fn().mockResolvedValue({
      task_id: 42,
      task_status: 'COMPLETED',
      status_updated_at: '2026-06-01T10:00:00',
      active_stream: null,
    }),
    isConnected: vi.fn(() => true),
    ...overrides,
  }
}

describe('TaskStateMachine', () => {
  it('makes older history loadable after reconnecting from an empty snapshot', async () => {
    const recent = Array.from({ length: 100 }, (_, index) => ({
      id: index + 51,
      message_id: index + 51,
      role: 'USER',
      status: 'COMPLETED',
      created_at: '2026-01-01T00:00:00',
    }))
    const joinTask = vi
      .fn()
      .mockResolvedValueOnce({ subtasks: [] })
      .mockResolvedValueOnce({ subtasks: recent })
    const machine = new TaskStateMachine(42, createRuntimeActions({ joinTask }))

    await machine.recover({ force: true })
    await machine.recover({ force: true, reason: 'websocket-reconnect' })

    expect(machine.getState().historyBefore).toEqual({
      id: 51,
      message_id: 51,
      created_at: '2026-01-01T00:00:00',
    })
  })

  it.each([false, true])('backfills a reconnect gap with a failed first attempt=%s', async failed => {
    const subtask = (id: number, value = 'History') => ({
      id,
      message_id: id,
      role: 'ASSISTANT',
      status: 'COMPLETED',
      created_at: '2026-01-01T00:00:00',
      result: { value },
    })
    const initial = Array.from({ length: 100 }, (_, index) => subtask(index + 3))
    const latest = Array.from({ length: 100 }, (_, index) => subtask(index + 205, 'Full snapshot'))
    const catchUp = Array.from({ length: 203 }, (_, index) => subtask(index + 103))
    const joinTask = vi
      .fn()
      .mockResolvedValueOnce({ subtasks: initial })
      .mockResolvedValueOnce({ subtasks: latest })
    if (failed) {
      joinTask
        .mockResolvedValueOnce({ error: 'Socket disconnected' })
        .mockResolvedValueOnce({ subtasks: latest })
    }
    joinTask.mockResolvedValueOnce({ subtasks: catchUp })
    const machine = new TaskStateMachine(42, createRuntimeActions({ joinTask }))
    await machine.recover({ force: true })
    const before = machine.getState().historyBefore

    await machine.recover({ force: true, reason: 'websocket-reconnect' })
    if (failed) {
      expect(machine.getState().error).toBe('Socket disconnected')
      machine.addUserMessage({
        id: 'live-user',
        subtaskId: 306,
        messageId: 306,
        timestamp: Date.now(),
        type: 'user',
        status: 'completed',
        content: 'A newer message arrived before retrying',
      })
      await machine.recover({ force: true })
    }

    expect(joinTask).toHaveBeenLastCalledWith(42, { forceRefresh: true, afterMessageId: 102 })
    const snapshot = machine.getState()
    expect(new Set(Array.from(snapshot.messages.values(), message => message.subtaskId))).toEqual(
      new Set(Array.from({ length: failed ? 304 : 303 }, (_, index) => index + 3))
    )
    expect(snapshot.messages.get('ai-205')?.content).toBe('Full snapshot')
    expect(snapshot.historyBefore).toBe(before)
  })

  it('retains older messages through reconnect and ignores retired history cursors', async () => {
    const subtask = (id: number) => ({
      id,
      message_id: id,
      role: id % 2 ? 'USER' : 'ASSISTANT',
      status: 'COMPLETED',
      created_at: '2026-01-01T00:00:00',
    })
    const recent = Array.from({ length: 100 }, (_, index) => subtask(index + 3))
    const joinTask = vi
      .fn()
      .mockResolvedValueOnce({ subtasks: recent })
      .mockResolvedValue({ subtasks: [...recent.slice(1), subtask(103)] })
    const machine = new TaskStateMachine(42, createRuntimeActions({ joinTask }))
    await machine.recover({ force: true })
    const before = machine.getState().historyBefore!
    expect(before.message_id).toBe(3)
    machine.handleChatBlockUpdated(2, {
      id: 'history-card',
      type: 'card',
      card_id: 'history-card',
      card_status: 'populated',
      status: 'done',
    })

    machine.prependHistory(
      before,
      [
        { ...subtask(1), inherited: true },
        {
          ...subtask(2),
          result: {
            value: 'Historical answer',
            blocks: [{ id: 'history-card', type: 'card', card_status: 'pending' }],
          },
        },
        subtask(3),
      ],
      false
    )
    machine.prependHistory(before, [subtask(105)], false)
    await machine.recover({ force: true, reason: 'websocket-reconnect' })

    const snapshot = machine.getState()
    expect(Array.from(snapshot.messages.values(), message => message.subtaskId)).toEqual(
      Array.from({ length: 103 }, (_, index) => index + 1)
    )
    expect(snapshot.historyBefore).toBeNull()
    expect(snapshot.messages.get('user-backend-1')?.inherited).toBe(true)
    expect(snapshot.messages.get('ai-2')).toMatchObject({
      messageId: 2,
      content: 'Historical answer',
      result: { blocks: [{ id: 'history-card', card_status: 'populated', status: 'done' }] },
    })
  })

  it('applies card progress updates after the text stream is done', () => {
    const machine = new TaskStateMachine(42, createRuntimeActions())
    machine.handleChatStart(7, 'Chat', 1)
    machine.handleChatChunk(7, '', {
      blocks: [
        {
          id: 'card-1',
          type: 'card',
          status: 'pending',
          card_id: 'card-1',
          card_type: 'video_director_generation',
          card_status: 'pending',
          card_data: {},
          card_preview_data: { progress: 10 },
          card_error: null,
        },
      ],
    })
    machine.handleChatDone(7, '')

    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      status: 'streaming',
      card_status: 'partial_ready',
      card_preview_data: { progress: 65 },
    })

    const message = machine.getState().messages.get('ai-7')
    const card = message?.result?.blocks?.[0]
    expect(message?.status).toBe('completed')
    expect(card).toMatchObject({
      id: 'card-1',
      type: 'card',
      card_status: 'partial_ready',
      card_preview_data: { progress: 65 },
    })
  })

  it('creates a missing card from a self-describing block update', () => {
    const machine = new TaskStateMachine(42, createRuntimeActions())

    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      status: 'pending',
      card_id: 'card-1',
      card_type: 'video_director_generation',
      card_status: 'pending',
      card_data: {},
      card_preview_data: { progress: 85 },
    })

    expect(machine.getState().messages.get('ai-7')?.result?.blocks).toEqual([
      {
        id: 'card-1',
        type: 'card',
        status: 'pending',
        card_id: 'card-1',
        card_type: 'video_director_generation',
        card_status: 'pending',
        card_data: {},
        card_preview_data: { progress: 85 },
      },
    ])
    expect(machine.getState().messages.get('ai-7')?.status).toBe('streaming')
  })

  it('creates a completed message from a terminal card update without chat start', () => {
    const machine = new TaskStateMachine(42, createRuntimeActions())

    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      status: 'done',
      card_id: 'card-1',
      card_type: 'video_director_generation',
      card_status: 'populated',
      card_data: { video_url: 'https://example.com/video.mp4' },
      card_preview_data: { progress: 100 },
    })

    expect(machine.getState().messages.get('ai-7')).toMatchObject({
      status: 'completed',
      result: {
        blocks: [
          {
            id: 'card-1',
            type: 'card',
            status: 'done',
            card_status: 'populated',
          },
        ],
      },
    })
  })

  it('preserves an interactive form update that arrives before block creation', () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const machine = new TaskStateMachine(42, createRuntimeActions())
    const renderPayload = {
      type: 'interactive_form_question',
      task_id: 42,
      subtask_id: 7,
      questions: [
        {
          id: 'audience',
          question: 'Who is the target audience?',
          input_type: 'text',
        },
      ],
    }

    machine.handleChatBlockUpdated(7, {
      id: 'tool-1',
      status: 'pending',
      render_payload: renderPayload,
    })
    machine.handleChatStart(7, 'Chat', 1)
    machine.handleChatBlockUpdated(7, {
      id: 'tool-1',
      type: 'tool',
      status: 'pending',
      tool_name: 'interactive_form_question',
      tool_use_id: 'tool-1',
      tool_input: {},
    })

    expect(machine.getState().messages.get('ai-7')).toMatchObject({
      status: 'streaming',
      result: {
        blocks: [
          {
            id: 'tool-1',
            type: 'tool',
            tool_name: 'interactive_form_question',
            tool_use_id: 'tool-1',
            render_payload: renderPayload,
          },
        ],
      },
    })
    expect(machine.getState().messages.get('ai-7')?.result?.blocks).toHaveLength(1)

    consoleInfoSpy.mockRestore()
  })

  it('does not regress a populated card when a delayed pending update arrives', () => {
    const machine = new TaskStateMachine(42, createRuntimeActions())
    machine.handleChatStart(7, 'Chat', 1)
    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      type: 'card',
      status: 'done',
      card_id: 'card-1',
      card_type: 'video_director_generation',
      card_status: 'populated',
      card_data: { video_url: 'https://example.com/video.mp4' },
      card_preview_data: { progress: 100 },
    })

    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      status: 'pending',
      card_status: 'pending',
      card_data: {},
      card_preview_data: { progress: 0 },
    })

    expect(machine.getState().messages.get('ai-7')?.result?.blocks?.[0]).toMatchObject({
      status: 'done',
      card_status: 'populated',
      card_data: { video_url: 'https://example.com/video.mp4' },
      card_preview_data: { progress: 100 },
    })
  })

  it('does not regress a populated card when chat done contains a stale snapshot', () => {
    const machine = new TaskStateMachine(42, createRuntimeActions())
    machine.handleChatStart(7, 'Chat', 1)
    machine.handleChatBlockUpdated(7, {
      id: 'card-1',
      type: 'card',
      status: 'done',
      card_id: 'card-1',
      card_type: 'video_director_generation',
      card_status: 'populated',
      card_data: { video_url: 'https://example.com/video.mp4' },
      card_preview_data: { progress: 100 },
    })

    machine.handleChatDone(
      7,
      '',
      {
        blocks: [
          {
            id: 'card-1',
            type: 'card',
            status: 'pending',
            card_id: 'card-1',
            card_type: 'video_director_generation',
            card_status: 'pending',
            card_data: {},
            card_preview_data: { progress: 0 },
          },
        ],
      },
      1
    )

    expect(machine.getState().messages.get('ai-7')?.result?.blocks?.[0]).toMatchObject({
      status: 'done',
      card_status: 'populated',
      card_data: { video_url: 'https://example.com/video.mp4' },
      card_preview_data: { progress: 100 },
    })
  })

  it('stores reasoning chunks as chronological thinking blocks', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', { reasoning_chunk: 'First thought. ' })
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Still thinking.' })
    machine.handleChatChunk(42, 'First answer.')
    machine.handleChatChunk(42, '', {
      blocks: [
        {
          id: 'tool-1',
          type: 'tool',
          tool_use_id: 'tool-1',
          tool_name: 'Read',
          tool_input: { file_path: 'README.md' },
          status: 'pending',
        },
      ],
    })
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Second thought.' })
    machine.handleChatChunk(42, 'Final answer.')

    const message = machine.getState().messages.get('ai-42')
    const blocks = message?.result?.blocks ?? []

    expect(blocks.map(block => block.type)).toEqual([
      'thinking',
      'text',
      'tool',
      'thinking',
      'text',
    ])
    expect(blocks[0]).toMatchObject({
      type: 'thinking',
      content: 'First thought. Still thinking.',
      status: 'done',
    })
    expect(blocks[1]).toMatchObject({
      type: 'text',
      content: 'First answer.',
      status: 'done',
    })
    expect(blocks[3]).toMatchObject({
      type: 'thinking',
      content: 'Second thought.',
      status: 'done',
    })
    expect(blocks[4]).toMatchObject({
      type: 'text',
      content: 'Final answer.',
      status: 'streaming',
    })
  })

  it('stores the bot name from chat start events on streaming AI messages', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7, 'Planner Bot')

    expect(machine.getState().messages.get('ai-42')?.botName).toBe('Planner Bot')
  })

  it('nests child agent blocks under their parent subagent block', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'ClaudeCode', 7)
    machine.handleChatChunk(42, '', {
      blocks: [
        {
          id: 'task-1',
          type: 'subagent',
          tool_use_id: 'task-1',
          tool_name: 'Task',
          title: 'Query monitor for 10006 errors',
          status: 'streaming',
        },
      ],
    })
    machine.handleChatChunk(42, '', {
      blocks: [
        {
          id: 'tool-1',
          type: 'tool',
          tool_use_id: 'tool-1',
          parent_tool_use_id: 'task-1',
          tool_name: 'Bash',
          tool_input: { command: 'ks logs' },
          status: 'pending',
        },
      ],
    })
    machine.handleChatChunk(42, '', {
      blocks: [
        {
          id: 'tool-1',
          type: 'tool',
          tool_use_id: 'tool-1',
          parent_tool_use_id: 'task-1',
          tool_name: 'Bash',
          tool_output: 'ok',
          status: 'done',
        },
      ],
    })

    const blocks = machine.getState().messages.get('ai-42')?.result?.blocks ?? []

    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      id: 'task-1',
      type: 'subagent',
      children: [
        {
          id: 'tool-1',
          type: 'tool',
          tool_name: 'Bash',
          tool_input: { command: 'ks logs' },
          tool_output: 'ok',
          status: 'done',
        },
      ],
    })
  })

  it('nests subagent blocks recursively by parent tool use id', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })
    machine.handleChatStart(42, 'ClaudeCode', 7)

    machine.handleChatChunk(
      42,
      '',
      {
        blocks: [
          {
            id: 'Agent_0',
            type: 'subagent',
            tool_use_id: 'Agent_0',
            status: 'pending',
          },
        ],
      }
    )
    machine.handleChatChunk(
      42,
      '',
      {
        blocks: [
          {
            id: 'Agent_1',
            type: 'subagent',
            tool_use_id: 'Agent_1',
            parent_tool_use_id: 'Agent_0',
            status: 'pending',
          },
        ],
      }
    )
    machine.handleChatChunk(
      42,
      '',
      {
        blocks: [
          {
            id: 'child-tool',
            type: 'tool',
            tool_use_id: 'child-tool',
            tool_name: 'Read',
            parent_tool_use_id: 'Agent_1',
            status: 'done',
          },
        ],
      }
    )

    const blocks = machine.getState().messages.get('ai-42')?.result?.blocks || []
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({
      id: 'Agent_0',
      children: [
        {
          id: 'Agent_1',
          children: [{ id: 'child-tool', parent_tool_use_id: 'Agent_1' }],
        },
      ],
    })
  })

  it('preserves new done text blocks when inline thinking blocks exist', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Thought.' })
    machine.handleChatChunk(42, 'First answer.')
    machine.handleChatDone(42, 'First answer. Late answer.', {
      blocks: [
        {
          id: 'done-duplicate-text',
          type: 'text',
          content: 'First answer.',
          status: 'done',
        },
        {
          id: 'done-late-text',
          type: 'text',
          content: 'Late answer.',
          status: 'done',
        },
      ],
    })

    const message = machine.getState().messages.get('ai-42')
    const blocks = message?.result?.blocks ?? []

    expect(blocks.map(block => block.type)).toEqual(['thinking', 'text', 'text'])
    expect(
      blocks.map(block => (block.type === 'text' || block.type === 'thinking' ? block.content : ''))
    ).toEqual(['Thought.', 'First answer.', 'Late answer.'])
    expect(blocks.every(block => block.status === 'done')).toBe(true)
  })

  it('does not duplicate completed thinking blocks when chat done replays backend blocks', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Thought.' })
    machine.handleChatChunk(42, 'Answer.')
    machine.handleChatDone(42, 'Answer.', {
      blocks: [
        {
          id: 'backend-thinking-1',
          type: 'thinking',
          content: 'Thought.',
          status: 'done',
        },
        {
          id: 'backend-text-1',
          type: 'text',
          content: 'Answer.',
          status: 'done',
        },
      ],
    })

    const message = machine.getState().messages.get('ai-42')
    const blocks = message?.result?.blocks ?? []

    expect(blocks.map(block => block.type)).toEqual(['thinking', 'text'])
    expect(
      blocks.map(block => (block.type === 'text' || block.type === 'thinking' ? block.content : ''))
    ).toEqual(['Thought.', 'Answer.'])
    expect(blocks.every(block => block.status === 'done')).toBe(true)
  })

  it('does not duplicate done text blocks after unicode offset streaming', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })
    const finalContent = '看起来您在继续发数字 🤔\n\n不过目前'

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Thought.' })
    machine.handleChatChunk(42, '看起来您在', undefined, undefined, undefined, 0)
    machine.handleChatChunk(42, '继续发', undefined, undefined, undefined, 5)
    machine.handleChatChunk(42, '数字', undefined, undefined, undefined, 8)
    machine.handleChatChunk(42, ' 🤔\n\n', undefined, undefined, undefined, 10)
    machine.handleChatChunk(42, '不过目前', undefined, undefined, undefined, 14)
    machine.handleChatDone(42, finalContent, {
      blocks: [
        {
          id: 'backend-thinking-1',
          type: 'thinking',
          content: 'Thought.',
          status: 'done',
        },
        {
          id: 'backend-text-1',
          type: 'text',
          content: finalContent,
          status: 'done',
        },
      ],
    })

    const message = machine.getState().messages.get('ai-42')
    const textBlocks = (message?.result?.blocks ?? []).filter(block => block.type === 'text')

    expect(message?.content).toBe(finalContent)
    expect(textBlocks).toHaveLength(1)
    expect(textBlocks[0]).toMatchObject({
      type: 'text',
      content: finalContent,
      status: 'done',
    })
  })

  it('keeps a separately delivered guidance block when DONE supplies only reply blocks', () => {
    const machine = new TaskStateMachine(100, createRuntimeActions())
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatBlockUpdated(42, {
      id: 'guidance-1',
      type: 'guidance',
      guidance_id: 'g1',
      content: 'Keep the example short.',
      status: 'done',
    })
    machine.handleChatDone(42, 'Final answer.', {
      blocks: [{ id: 'reply', type: 'text', content: 'Final answer.', status: 'done' }],
    })

    const blocks = machine.getState().messages.get('ai-42')?.result?.blocks ?? []
    expect(blocks.map(block => block.id)).toEqual(['reply', 'guidance-1'])
    expect(blocks[1]).toMatchObject({ type: 'guidance', guidance_id: 'g1' })
  })

  it('finalizes streaming blocks on chat done without event result', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', { reasoning_chunk: 'Thought.' })
    machine.handleChatChunk(42, 'Final answer.')
    machine.handleChatDone(42, 'Final answer.')

    const message = machine.getState().messages.get('ai-42')
    const blocks = message?.result?.blocks ?? []

    expect(blocks.map(block => block.type)).toEqual(['thinking', 'text'])
    expect(blocks.every(block => block.status === 'done')).toBe(true)
  })

  it('does not debounce a recovery that exits before the socket is connected', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const joinTask = vi.fn().mockResolvedValue({ subtasks: [] })
    let connected = false

    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => connected,
    })

    await machine.recover()
    expect(joinTask).not.toHaveBeenCalled()

    connected = true
    await machine.recover()

    expect(joinTask).toHaveBeenCalledTimes(1)
    expect(joinTask).toHaveBeenCalledWith(100, {
      forceRefresh: true,
      afterMessageId: undefined,
    })

    nowSpy.mockRestore()
    consoleInfoSpy.mockRestore()
  })

  it('keeps pending socket recovery when terminal task detail arrives before socket connect', async () => {
    const joinTask = vi.fn().mockResolvedValue({ subtasks: [] })
    const pullRuntime = vi.fn().mockResolvedValue({
      task_id: 100,
      task_status: 'COMPLETED',
      status_updated_at: '2026-06-01T10:00:00.000Z',
      active_stream: null,
    })
    let connected = false

    const machine = new TaskStateMachine(100, {
      joinTask,
      pullRuntime,
      isConnected: () => connected,
    })

    await machine.recover({ force: true, reason: 'task-selected' })
    expect(machine.getState().phase).toBe('waiting_socket')

    machine.loadTask({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-06-01T10:00:00.000Z',
    })

    expect(machine.getState().phase).toBe('waiting_socket')
    expect(joinTask).not.toHaveBeenCalled()

    connected = true
    await machine.requestRuntimeCheck('websocket-reconnect')

    expect(pullRuntime).toHaveBeenCalledWith(100)
    expect(joinTask).toHaveBeenCalledWith(100, {
      forceRefresh: true,
      afterMessageId: undefined,
    })
  })

  it('fully resyncs terminal task cards after a websocket reconnect', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const joinTask = vi.fn().mockResolvedValue({
      subtasks: [
        {
          id: 42,
          task_id: 100,
          team_id: 1,
          title: 'video card',
          bot_ids: [],
          role: 'ASSISTANT',
          message_id: 7,
          parent_id: 1,
          prompt: '',
          executor_namespace: '',
          executor_name: '',
          status: 'COMPLETED',
          progress: 100,
          batch: 0,
          result: {
            value: 'Working',
            blocks: [
              {
                id: 'card-1',
                type: 'card',
                card_id: '1',
                card_type: 'video_director_generation',
                card_status: 'populated',
                card_data: { title: 'Ready' },
                card_preview_data: { progress: 100 },
                status: 'done',
              },
            ],
          },
          error_message: '',
          user_id: 1,
          created_at: '2026-06-01T10:00:00.000Z',
          updated_at: '2026-06-01T10:00:10.000Z',
          completed_at: '2026-06-01T10:00:01.000Z',
          bots: [],
        },
      ],
    })
    const pullRuntime = vi.fn().mockResolvedValue({
      task_id: 100,
      task_status: 'COMPLETED',
      status_updated_at: '2026-06-01T10:00:01.000Z',
      active_stream: null,
    })
    const machine = new TaskStateMachine(100, {
      joinTask,
      pullRuntime,
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, '', {
      blocks: [
        {
          id: 'card-1',
          type: 'card',
          card_id: '1',
          card_type: 'video_director_generation',
          card_status: 'pending',
          card_data: {},
          card_preview_data: { progress: 30 },
          status: 'done',
        },
      ],
    })
    machine.handleChatDone(42, 'Working', undefined, 7)

    await machine.requestRuntimeCheck('websocket-reconnect')

    expect(joinTask).toHaveBeenCalledWith(100, {
      forceRefresh: true,
      afterMessageId: undefined,
    })
    expect(machine.getState().messages.get('ai-42')?.result?.blocks).toContainEqual(
      expect.objectContaining({
        id: 'card-1',
        card_status: 'populated',
        card_data: { title: 'Ready' },
        card_preview_data: { progress: 100 },
      })
    )

    consoleInfoSpy.mockRestore()
  })

  it('checks runtime before resolving pending socket recovery on reconnect', async () => {
    const joinTask = vi.fn().mockResolvedValue({ subtasks: [] })
    const pullRuntime = vi.fn().mockResolvedValue({
      task_id: 100,
      task_status: 'RUNNING',
      active_stream: {
        subtask_id: 77,
        cursor: 12,
      },
    })
    let connected = false

    const machine = new TaskStateMachine(100, {
      joinTask,
      pullRuntime,
      isConnected: () => connected,
    })

    await machine.recover({ force: true, reason: 'task-selected' })
    expect(machine.getState().phase).toBe('waiting_socket')

    connected = true
    await machine.requestRuntimeCheck('websocket-reconnect')

    expect(pullRuntime).toHaveBeenCalledWith(100)
    expect(joinTask).toHaveBeenCalledWith(100, {
      forceRefresh: true,
      afterMessageId: undefined,
      resumeFromCursor: 0,
      activeStreamSubtaskId: 77,
    })
  })

  it('requires pullRuntime when resolving pending socket recovery on reconnect', async () => {
    const joinTask = vi.fn().mockResolvedValue({ subtasks: [] })
    let connected = false

    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => connected,
    })

    await machine.recover({ force: true, reason: 'task-selected' })
    expect(machine.getState().phase).toBe('waiting_socket')

    connected = true

    await expect(machine.requestRuntimeCheck('websocket-reconnect')).resolves.toBeUndefined()
    expect(joinTask).not.toHaveBeenCalled()
  })

  it('refreshes timestamp when the same AI message receives a new chat:error event', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(2000)

    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleChatStart(42, 'Chat', 7)

    const beforeError = machine.getState().messages.get('ai-42')
    expect(beforeError).toBeDefined()

    machine.handleChatError(42, 'first retry failed', 7, 'model_unavailable')

    const afterError = machine.getState().messages.get('ai-42')
    expect(afterError).toBeDefined()
    expect(afterError?.status).toBe('error')
    expect(afterError?.errorType).toBe('model_unavailable')
    expect(afterError?.timestamp).toBeGreaterThan(beforeError?.timestamp ?? 0)

    nowSpy.mockRestore()
  })

  it('enters running runtime phase and requests room join for active task status', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING', '2026-05-31T10:00:00.000Z')

    const state = machine.getState()
    expect(state.runtime).toMatchObject({
      taskId: 100,
      taskStatus: 'RUNNING',
      phase: 'running',
      joinedRoom: false,
      lastStatusUpdatedAt: '2026-05-31T10:00:00.000Z',
    })
    expect(state.derived).toMatchObject({
      isExecutionActive: true,
      isTerminal: false,
      shouldJoinRoom: true,
      blocksQueuedDispatch: true,
    })
  })

  it('marks runtime as streaming when chat starts for an active task', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)

    const state = machine.getState()
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(42)
    expect(state.derived.isStreaming).toBe(true)
    expect(state.derived.canQueueMessage).toBe(true)
  })

  it('marks runtime as running when a send is accepted before chat start', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.markSendAccepted('2026-05-31T10:00:00.000Z')

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime).toMatchObject({
      taskId: 100,
      taskStatus: 'RUNNING',
      phase: 'running',
      lastStatusUpdatedAt: '2026-05-31T10:00:00.000Z',
    })
    expect(state.derived).toMatchObject({
      isExecutionActive: true,
      blocksQueuedDispatch: true,
      canCancelTask: true,
    })
  })

  it('send accepted clears old terminal markers for follow-up sends', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:00:00.000Z')
    machine.markSendAccepted('2026-05-31T10:01:00.000Z')
    machine.syncTaskDetail({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-05-31T10:00:00.000Z',
    })

    const state = machine.getState()
    expect(state.runtime.taskStatus).toBe('RUNNING')
    expect(state.runtime.phase).toBe('running')
    expect(state.runtime.hasTerminalStatus).toBe(false)
    expect(state.runtime.lastTerminalStatusUpdatedAt).toBeUndefined()
    expect(state.derived.isTerminal).toBe(false)
  })

  it('terminal task status clears streaming runtime and unblocks queued dispatch', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.setStopping(true)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')

    const state = machine.getState()
    const message = state.messages.get('ai-42')
    expect(state.phase).toBe('ready')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.isStopping).toBe(false)
    expect(state.runtime).toMatchObject({
      taskStatus: 'COMPLETED',
      phase: 'terminal',
      activeStreamSubtaskId: undefined,
    })
    expect(state.derived).toMatchObject({
      isTerminal: true,
      blocksQueuedDispatch: false,
      canSendMessage: true,
    })
    expect(message?.status).toBe('completed')
    expect(message?.subtaskStatus).toBe('COMPLETED')
  })

  it('terminal task status discards pending chunks from a stale stream', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const joinTask = vi.fn().mockResolvedValue({
      subtasks: [
        {
          id: 42,
          task_id: 100,
          team_id: 1,
          title: 'done',
          bot_ids: [],
          role: 'TEAM',
          message_id: 7,
          parent_id: 0,
          prompt: '',
          executor_namespace: '',
          executor_name: '',
          status: 'COMPLETED',
          progress: 100,
          batch: 0,
          result: { value: 'done' },
          error_message: '',
          user_id: 1,
          created_at: '2026-05-31T10:00:00.000Z',
          updated_at: '2026-05-31T10:00:00.000Z',
          completed_at: '2026-05-31T10:00:00.000Z',
          bots: [],
        },
      ],
    })
    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => true,
    })

    machine.handleChatChunk(42, ' stale')
    machine.handleTaskStatus('COMPLETED')
    await machine.recover({ force: true })

    const message = machine.getState().messages.get('ai-42')
    expect(message?.content).toBe('done')
    expect(message?.status).toBe('completed')

    consoleInfoSpy.mockRestore()
  })

  it('syncs join subtasks when task detail marks the task terminal before join ack returns', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    let resolveJoin: (value: {
      subtasks: Array<Record<string, unknown>>
      streaming?: undefined
    }) => void = () => {}
    const joinTask = vi.fn(
      () =>
        new Promise<{
          subtasks: Array<Record<string, unknown>>
          streaming?: undefined
        }>(resolve => {
          resolveJoin = resolve
        })
    )

    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => true,
    })

    const recoverPromise = machine.recover({
      force: true,
      reason: 'task-selected',
    })

    machine.syncTaskDetail({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })

    resolveJoin({
      subtasks: [
        {
          id: 42,
          task_id: 100,
          team_id: 1,
          title: 'done',
          bot_ids: [],
          role: 'TEAM',
          message_id: 7,
          parent_id: 0,
          prompt: '',
          executor_namespace: '',
          executor_name: '',
          status: 'COMPLETED',
          progress: 100,
          batch: 0,
          result: { value: 'done' },
          error_message: '',
          user_id: 1,
          created_at: '2026-05-31T10:00:00.000Z',
          updated_at: '2026-05-31T10:00:00.000Z',
          completed_at: '2026-05-31T10:01:00.000Z',
          bots: [],
        },
      ],
    })

    await recoverPromise

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.joinedRoom).toBe(true)
    expect(state.messages.get('ai-42')?.content).toBe('done')

    consoleInfoSpy.mockRestore()
  })

  it('ignores stale lifecycle updates after a newer terminal status', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.syncTaskDetail({
      id: 100,
      status: 'RUNNING',
      updated_at: '2026-05-31T10:00:00.000Z',
    })

    const state = machine.getState()
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.derived.blocksQueuedDispatch).toBe(false)
  })

  it('ignores active lifecycle snapshots after an untimestamped terminal status', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED')
    machine.syncTaskDetail({
      id: 100,
      status: 'RUNNING',
      updated_at: '2026-05-31T10:00:00.000Z',
    })

    const state = machine.getState()
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.derived.blocksQueuedDispatch).toBe(false)
  })

  it('uses later chat done content when terminal status arrived first', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'partial')
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatDone(42, 'partial final')

    const state = machine.getState()
    const message = state.messages.get('ai-42')
    expect(state.runtime.phase).toBe('terminal')
    expect(message?.content).toBe('partial final')
    expect(message?.status).toBe('completed')
  })

  it('keeps failed terminal status authoritative when chat done arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'partial')
    machine.handleTaskStatus('FAILED', '2026-05-31T10:01:00.000Z')
    machine.handleChatDone(42, 'partial final')

    const message = machine.getState().messages.get('ai-42')
    expect(message?.status).toBe('error')
    expect(message?.subtaskStatus).toBe('FAILED')
  })

  it('keeps completed terminal status authoritative when chat error arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'done')
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatError(42, 'late error', 7, 'transport')

    const message = machine.getState().messages.get('ai-42')
    expect(message?.status).toBe('completed')
    expect(message?.subtaskStatus).toBe('COMPLETED')
    expect(message?.error).toBeUndefined()
  })

  it('keeps completed terminal status authoritative when chat cancelled arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'done')
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatCancelled(42)

    const message = machine.getState().messages.get('ai-42')
    expect(message?.status).toBe('completed')
    expect(message?.subtaskStatus).toBe('COMPLETED')
  })

  it('updates completed backend content after terminal status finalized a partial stream', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const joinTask = vi.fn().mockResolvedValue({
      subtasks: [
        {
          id: 42,
          task_id: 100,
          team_id: 1,
          title: 'done',
          bot_ids: [],
          role: 'TEAM',
          message_id: 7,
          parent_id: 0,
          prompt: '',
          executor_namespace: '',
          executor_name: '',
          status: 'COMPLETED',
          progress: 100,
          batch: 0,
          result: { value: 'partial final from backend' },
          error_message: '',
          user_id: 1,
          created_at: '2026-05-31T10:00:00.000Z',
          updated_at: '2026-05-31T10:00:00.000Z',
          completed_at: '2026-05-31T10:00:00.000Z',
          bots: [],
        },
      ],
    })
    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'partial')
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    await machine.recover({ force: true })

    const message = machine.getState().messages.get('ai-42')
    expect(message?.content).toBe('partial final from backend')
    expect(message?.status).toBe('completed')

    consoleInfoSpy.mockRestore()
  })

  it('does not mark existing streaming message completed from a pending backend snapshot', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const joinTask = vi.fn().mockResolvedValue({
      subtasks: [
        {
          id: 42,
          task_id: 100,
          team_id: 1,
          title: 'pending',
          bot_ids: [],
          role: 'TEAM',
          message_id: 7,
          parent_id: 0,
          prompt: '',
          executor_namespace: '',
          executor_name: '',
          status: 'PENDING',
          progress: 0,
          batch: 0,
          result: {},
          error_message: '',
          user_id: 1,
          created_at: '2026-05-31T10:00:00.000Z',
          updated_at: '2026-05-31T10:00:00.000Z',
          completed_at: '',
          bots: [],
        },
      ],
    })
    const machine = new TaskStateMachine(100, {
      joinTask,
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'partial')
    await machine.recover({ force: true })

    const state = machine.getState()
    const message = state.messages.get('ai-42')
    // serverConfirmedNoStream dominates: PENDING stale subtask with no stream
    // is finalized as error, not left in streaming and not marked completed
    expect(state.phase).toBe('ready')
    expect(state.derived.isStreaming).toBe(false)
    expect(state.derived.serverConfirmedNoStream).toBe(true)
    expect(message?.status).toBe('error')
    expect(message?.status).not.toBe('completed')
    expect(message?.content).toBe('partial')

    consoleInfoSpy.mockRestore()
  })

  it('ignores duplicate chat start for an already finalized terminal message', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(42, 'Chat', 7)

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isTerminal).toBe(true)
    expect(state.derived.isStreaming).toBe(false)
    expect(state.derived.canQueueMessage).toBe(false)
    expect(state.messages.get('ai-42')?.status).toBe('completed')
  })

  it('reopens a failed same-id subtask when retry emits chat start', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatChunk(42, 'stale partial')
    machine.handleChatError(42, 'model unavailable', 7, 'model_unavailable')

    const failedMessage = machine.getState().messages.get('ai-42')
    expect(failedMessage?.status).toBe('error')
    expect(failedMessage?.content).toBe('stale partial')
    expect(failedMessage?.error).toBe('model unavailable')

    machine.handleChatStart(42, 'Chat', 7)

    const retryingState = machine.getState()
    const retryingMessage = retryingState.messages.get('ai-42')
    expect(retryingState.phase).toBe('streaming')
    expect(retryingState.runtime.taskStatus).toBe('RUNNING')
    expect(retryingState.runtime.activeStreamSubtaskId).toBe(42)
    expect(retryingState.derived.isTerminal).toBe(false)
    expect(retryingState.derived.isStreaming).toBe(true)
    expect(retryingMessage).toMatchObject({
      status: 'streaming',
      content: '',
      subtaskId: 42,
      messageId: 7,
      result: { shell_type: 'Chat' },
    })
    expect(retryingMessage?.error).toBeUndefined()
    expect(retryingMessage?.errorType).toBeUndefined()
    expect(retryingMessage?.subtaskStatus).toBeUndefined()

    machine.handleChatChunk(42, 'Hi')
    machine.handleChatDone(42, 'Hi there!')

    const completedMessage = machine.getState().messages.get('ai-42')
    expect(completedMessage?.status).toBe('completed')
    expect(completedMessage?.content).toBe('Hi there!')
    expect(completedMessage?.error).toBeUndefined()
  })

  it('allows a new chat start after terminal lifecycle status for follow-up sends', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.runtime.taskStatus).toBe('RUNNING')
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.derived.isTerminal).toBe(false)
    expect(state.derived.isStreaming).toBe(true)
    expect(state.derived.canQueueMessage).toBe(true)
  })

  it('ignores old terminal snapshots after a follow-up chat start', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.syncTaskDetail({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.taskStatus).toBe('RUNNING')
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
  })

  it('ignores old terminal snapshots after an untimestamped terminal and follow-up chat start', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED')
    machine.handleChatStart(43, 'Chat', 8)
    machine.syncTaskDetail({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.taskStatus).toBe('RUNNING')
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
  })

  it('applies deferred terminal snapshot when the active follow-up stream ends', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED')
    machine.handleChatStart(43, 'Chat', 8)
    machine.syncTaskDetail({
      id: 100,
      status: 'COMPLETED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })
    machine.handleChatDone(43, 'follow-up done')

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isTerminal).toBe(true)
  })

  it('applies deferred terminal snapshot when the active follow-up stream errors', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED')
    machine.handleChatStart(43, 'Chat', 8)
    machine.syncTaskDetail({
      id: 100,
      status: 'FAILED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })
    machine.handleChatError(43, 'follow-up failed', 8, 'transport')

    const state = machine.getState()
    expect(state.phase).toBe('error')
    expect(state.runtime.taskStatus).toBe('FAILED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isTerminal).toBe(true)
  })

  it('applies deferred terminal snapshot when the active follow-up stream is cancelled', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('COMPLETED')
    machine.handleChatStart(43, 'Chat', 8)
    machine.syncTaskDetail({
      id: 100,
      status: 'CANCELLED',
      updated_at: '2026-05-31T10:01:00.000Z',
    })
    machine.handleChatCancelled(43)

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.taskStatus).toBe('CANCELLED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isTerminal).toBe(true)
  })

  it('keeps follow-up stream active when old chat done arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.handleChatDone(42, 'old done')

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.derived.isStreaming).toBe(true)
  })

  it('keeps old failed message immutable when chat done arrives after follow-up starts', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('FAILED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.handleChatDone(42, 'late success')

    const oldMessage = machine.getState().messages.get('ai-42')
    expect(oldMessage?.status).toBe('error')
    expect(oldMessage?.subtaskStatus).toBe('FAILED')
  })

  it('keeps old completed message immutable when late chat done reports an error after follow-up starts', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.handleChatDone(42, 'late error', undefined, undefined, undefined, true, 'old error')

    const oldMessage = machine.getState().messages.get('ai-42')
    expect(oldMessage?.status).toBe('completed')
    expect(oldMessage?.subtaskStatus).toBe('COMPLETED')
    expect(oldMessage?.error).toBeUndefined()
  })

  it('applies equal-timestamp terminal status for the current active stream', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
  })

  it('keeps follow-up stream active when old chat error arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.handleChatError(42, 'old error', 7, 'transport')

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.error).toBeNull()
  })

  it('keeps follow-up stream active when old chat cancelled arrives late', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleTaskStatus('COMPLETED', '2026-05-31T10:01:00.000Z')
    machine.handleChatStart(43, 'Chat', 8)
    machine.handleChatCancelled(42)

    const state = machine.getState()
    expect(state.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.runtime.phase).toBe('streaming')
    expect(state.runtime.activeStreamSubtaskId).toBe(43)
    expect(state.derived.isStreaming).toBe(true)
  })

  it('chat done ends the active stream and completes the task runtime', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatDone(42, 'done')

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.derived.blocksQueuedDispatch).toBe(false)
    expect(state.derived.canCancelTask).toBe(false)
  })

  it('chat error ends the active stream and fails the task runtime', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatError(42, 'network error', 7, 'transport')

    const state = machine.getState()
    expect(state.phase).toBe('error')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.runtime.taskStatus).toBe('FAILED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isStreaming).toBe(false)
    expect(state.derived.blocksQueuedDispatch).toBe(false)
    expect(state.derived.canCancelTask).toBe(false)
  })

  it('chat cancelled ends the active stream and cancels the task runtime', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatCancelled(42)

    const state = machine.getState()
    expect(state.phase).toBe('ready')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.runtime.taskStatus).toBe('CANCELLED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.isStreaming).toBe(false)
    expect(state.derived.blocksQueuedDispatch).toBe(false)
    expect(state.derived.canCancelTask).toBe(false)
  })

  it('ignores stale running snapshots after chat done completed the runtime', () => {
    const machine = new TaskStateMachine(100, {
      joinTask: vi.fn(),
      isConnected: () => true,
    })

    machine.handleTaskStatus('RUNNING', '2026-05-31T10:00:00.000Z')
    machine.handleChatStart(42, 'Chat', 7)
    machine.handleChatDone(42, 'done')
    machine.syncTaskDetail({
      id: 100,
      status: 'RUNNING',
      updated_at: '2026-05-31T10:02:00.000Z',
    })

    const state = machine.getState()
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.derived.blocksQueuedDispatch).toBe(false)
  })

  it('checkHealth joins when server has an active stream and local room is not joined', async () => {
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'RUNNING',
        status_updated_at: '2026-06-01T10:00:00',
        active_stream: {
          subtask_id: 77,
          cursor: 12,
          last_activity_at: '2026-06-01T10:00:01',
        },
      }),
      joinTask: vi.fn().mockResolvedValue({
        streaming: {
          subtask_id: 77,
          offset: 12,
          cached_content: 'hello world!',
        },
        subtasks: [],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    await machine.loadTask({
      id: 42,
      status: 'RUNNING',
      updated_at: '2026-06-01T10:00:00',
    })
    await machine.requestRuntimeCheck('page-visible')

    expect(actions.pullRuntime).toHaveBeenCalledTimes(1)
    expect(actions.joinTask).toHaveBeenCalledWith(42, {
      forceRefresh: true,
      afterMessageId: undefined,
      resumeFromCursor: 0,
      activeStreamSubtaskId: 77,
    })
    expect(machine.getState().runtime.joinedRoom).toBe(true)
    expect(machine.getState().runtime.activeStreamSubtaskId).toBe(77)
  })

  it('checks runtime before requesting transport connection while disconnected', async () => {
    const pullRuntime = vi.fn().mockResolvedValue({
      task_id: 42,
      task_status: 'RUNNING',
      status_updated_at: '2026-06-01T10:00:00',
      active_stream: {
        subtask_id: 77,
        cursor: 12,
        last_activity_at: '2026-06-01T10:00:01',
      },
    })
    const actions = createRuntimeActions({
      isConnected: vi.fn(() => false),
      ensureConnected: vi.fn(),
      pullRuntime,
    })
    const machine = new TaskStateMachine(42, actions)

    await machine.requestRuntimeCheck('page-visible')

    expect(actions.pullRuntime).toHaveBeenCalledWith(42)
    expect(actions.ensureConnected).toHaveBeenCalledTimes(1)
    expect(pullRuntime.mock.invocationCallOrder[0]).toBeLessThan(
      (actions.ensureConnected as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]
    )
    expect(actions.joinTask).not.toHaveBeenCalled()

    const state = machine.getState()
    expect(state.phase).toBe('waiting_socket')
    expect(state.runtime.recoveryReason).toBe('page-visible')
    expect(state.runtime.recoveryError).toBe('socket-disconnected')
  })

  it('does not request transport connection when disconnected runtime check requires no socket recovery', async () => {
    const actions = createRuntimeActions({
      isConnected: vi.fn(() => false),
      ensureConnected: vi.fn(),
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: undefined,
        active_stream: null,
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    await machine.requestRuntimeCheck('page-visible')

    expect(actions.pullRuntime).toHaveBeenCalledWith(42)
    expect(actions.ensureConnected).not.toHaveBeenCalled()
    expect(actions.joinTask).not.toHaveBeenCalled()
    expect(machine.getState().phase).toBe('ready')
    expect(machine.getState().runtime.taskStatus).toBe('COMPLETED')
  })

  it('checkHealth syncs messages when the task updatedAt has not been message-synced', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:10',
        active_stream: null,
      }),
      joinTask: vi.fn().mockResolvedValue({
        subtasks: [
          {
            id: 77,
            task_id: 42,
            team_id: 1,
            title: 'done',
            bot_ids: [],
            role: 'TEAM',
            message_id: 2,
            parent_id: 1,
            prompt: '',
            executor_namespace: '',
            executor_name: '',
            status: 'COMPLETED',
            progress: 100,
            batch: 0,
            result: { value: 'synced answer' },
            error_message: '',
            user_id: 1,
            created_at: '2026-06-01T10:00:05.000Z',
            updated_at: '2026-06-01T10:00:10.000Z',
            completed_at: '2026-06-01T10:00:10.000Z',
            bots: [],
          },
        ],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.loadTask({
      id: 42,
      status: 'COMPLETED',
      updated_at: '2026-06-01T10:00:10',
    })
    await machine.requestRuntimeCheck('page-visible')

    expect(actions.joinTask).toHaveBeenCalledWith(42, {
      forceRefresh: true,
      afterMessageId: undefined,
    })
    expect(machine.getState().messages.get('ai-77')?.content).toBe('synced answer')
    expect(machine.getState().runtime.messagesSyncedUpdatedAt).toBe('2026-06-01T10:00:10')
    ;(actions.joinTask as ReturnType<typeof vi.fn>).mockClear()
    await machine.requestRuntimeCheck('page-visible')
    expect(actions.joinTask).not.toHaveBeenCalled()

    consoleInfoSpy.mockRestore()
  })

  it('does not synthesize interactive form blocks from messages_chain on refresh', async () => {
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:10',
        active_stream: null,
      }),
      joinTask: vi.fn().mockResolvedValue({
        subtasks: [
          {
            id: 77,
            task_id: 42,
            team_id: 1,
            title: 'waiting',
            bot_ids: [],
            role: 'TEAM',
            message_id: 2,
            parent_id: 1,
            prompt: '',
            executor_namespace: '',
            executor_name: '',
            status: 'COMPLETED',
            progress: 100,
            batch: 0,
            result: {
              value: '请回答上面的几个问题',
              deferred_user_input: true,
              deferred_user_input_tool_use_id: 'tool_77',
              messages_chain: [
                {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tool_77',
                      type: 'function',
                      function: {
                        name: 'interactive_form_question',
                        arguments: JSON.stringify({
                          questions: [
                            {
                              id: 'genre',
                              question: '你想写什么类型的小说？',
                              input_type: 'choice',
                              options: [{ label: '玄幻/仙侠', value: 'fantasy' }],
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
                {
                  role: 'tool',
                  tool_call_id: 'tool_77',
                  name: 'interactive_form_question',
                  content: JSON.stringify({
                    __deferred_user_input__: true,
                    status: 'waiting_for_user_response',
                  }),
                },
              ],
            },
            error_message: '',
            user_id: 1,
            created_at: '2026-06-01T10:00:05.000Z',
            updated_at: '2026-06-01T10:00:10.000Z',
            completed_at: '2026-06-01T10:00:10.000Z',
            bots: [],
          },
        ],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.loadTask({
      id: 42,
      status: 'COMPLETED',
      updated_at: '2026-06-01T10:00:10',
    })
    await machine.requestRuntimeCheck('page-visible')

    expect(machine.getState().messages.get('ai-77')?.result?.blocks ?? []).toHaveLength(0)
  })

  it('does not recover persisted interactive form when render payload is missing', async () => {
    const deferredText = JSON.stringify({
      __silent_exit__: true,
      __deferred_user_input__: true,
      success: true,
      status: 'waiting_for_user_response',
    })
    const toolOutput = [{ type: 'text', text: deferredText, id: 'lc_1266' }]
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 793,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-03T20:34:56',
        active_stream: null,
      }),
      joinTask: vi.fn().mockResolvedValue({
        subtasks: [
          {
            id: 1266,
            task_id: 793,
            team_id: 31,
            title: 'Assistant response',
            bot_ids: [],
            role: 'ASSISTANT',
            message_id: 2,
            parent_id: 1,
            prompt: '',
            executor_namespace: '',
            executor_name: '',
            status: 'COMPLETED',
            progress: 100,
            batch: 0,
            result: {
              value: '我已经发出了第一个澄清表单，请回答这些问题',
              blocks: [
                {
                  id: 'tool_1266',
                  type: 'tool',
                  status: 'done',
                  tool_name:
                    'interactive_wegent-interactive-form-question_interactive_form_question',
                  tool_use_id: 'tool_1266',
                  tool_input: {
                    questions: [
                      {
                        id: 'novel_genre',
                        question: '你想写什么类型的小说？',
                        input_type: 'choice',
                        required: true,
                        options: [{ label: '科幻', value: 'sci_fi' }],
                      },
                    ],
                  },
                  tool_output: toolOutput,
                },
              ],
              stop_reason: 'end_turn',
              deferred_user_input: null,
              deferred_user_input_tool_use_id: null,
              messages_chain: [
                {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'tool_1266',
                      type: 'function',
                      function: {
                        name: 'interactive_wegent-interactive-form-question_interactive_form_question',
                        arguments: JSON.stringify({
                          questions: [
                            {
                              id: 'novel_genre',
                              question: '你想写什么类型的小说？',
                              input_type: 'choice',
                              required: true,
                              options: [{ label: '科幻', value: 'sci_fi' }],
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
                {
                  role: 'tool',
                  tool_call_id: 'tool_1266',
                  name: 'interactive_wegent-interactive-form-question_interactive_form_question',
                  content: JSON.stringify(toolOutput),
                },
              ],
            },
            error_message: '',
            user_id: 1,
            created_at: '2026-06-03T20:34:40.000Z',
            updated_at: '2026-06-03T20:34:56.000Z',
            completed_at: '2026-06-03T20:34:56.000Z',
            bots: [],
          },
        ],
      }),
    })
    const machine = new TaskStateMachine(793, actions)

    machine.loadTask({
      id: 793,
      status: 'COMPLETED',
      updated_at: '2026-06-03T20:34:56',
    })
    await machine.requestRuntimeCheck('page-visible')

    const blocks = machine.getState().messages.get('ai-1266')?.result?.blocks ?? []
    expect(blocks).toEqual([
      expect.objectContaining({
        id: 'tool_1266',
        type: 'tool',
        tool_use_id: 'tool_1266',
        status: 'done',
      }),
    ])
    expect(blocks[0]).toMatchObject({
      id: 'tool_1266',
      type: 'tool',
      tool_use_id: 'tool_1266',
      status: 'done',
    })
    expect(blocks[0]).not.toHaveProperty('render_payload')
  })

  it('checkHealth resyncs the active stream message when chat done was missed', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const finalAssistantSubtask = {
      id: 77,
      task_id: 42,
      team_id: 1,
      title: 'done',
      bot_ids: [],
      role: 'TEAM',
      message_id: 2,
      parent_id: 1,
      prompt: '',
      executor_namespace: '',
      executor_name: '',
      status: 'COMPLETED',
      progress: 100,
      batch: 0,
      result: { value: 'partial final answer' },
      error_message: '',
      user_id: 1,
      created_at: '2026-06-01T10:00:05.000Z',
      updated_at: '2026-06-01T10:00:10.000Z',
      completed_at: '2026-06-01T10:00:10.000Z',
      bots: [],
    }
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:10',
        active_stream: null,
      }),
      joinTask: vi.fn().mockImplementation((_taskId, options) =>
        Promise.resolve({
          subtasks: options.afterMessageId === 1 ? [finalAssistantSubtask] : [],
        })
      ),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.handleTaskStatus('RUNNING', '2026-06-01T10:00:00')
    machine.addUserMessage({
      id: 'user-1',
      type: 'user',
      status: 'completed',
      content: 'ask',
      timestamp: Date.now(),
      subtaskId: 1,
      messageId: 1,
    })
    machine.handleChatStart(77, 'Chat', 2)
    machine.handleChatChunk(77, 'partial')
    await machine.requestRuntimeCheck('page-visible')

    expect(actions.joinTask).toHaveBeenCalledWith(42, {
      forceRefresh: true,
      afterMessageId: 1,
    })
    const message = machine.getState().messages.get('ai-77')
    expect(message?.status).toBe('completed')
    expect(message?.content).toBe('partial final answer')
    expect(machine.getState().runtime.phase).toBe('terminal')

    consoleInfoSpy.mockRestore()
  })

  it('resyncs a completed video placeholder when reconnect lost the active stream id', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const finalAssistantSubtask = {
      id: 77,
      task_id: 42,
      team_id: 1,
      title: 'done',
      bot_ids: [],
      role: 'TEAM',
      message_id: 2,
      parent_id: 1,
      prompt: '',
      executor_namespace: '',
      executor_name: '',
      status: 'COMPLETED',
      progress: 100,
      batch: 0,
      result: {
        value: 'Video generation completed',
        blocks: [
          {
            id: 'video-77',
            type: 'video',
            status: 'done',
            video_url: 'https://example.com/final.mp4',
            is_placeholder: false,
          },
        ],
      },
      error_message: '',
      user_id: 1,
      created_at: '2026-06-01T10:00:05.000Z',
      updated_at: '2026-06-01T10:00:10.000Z',
      completed_at: '2026-06-01T10:00:10.000Z',
      bots: [],
    }
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:10',
        active_stream: null,
      }),
      joinTask: vi.fn().mockImplementation((_taskId, options) =>
        Promise.resolve({
          subtasks: options.afterMessageId === undefined ? [finalAssistantSubtask] : [],
        })
      ),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.handleTaskStatus('RUNNING', '2026-06-01T10:00:00')
    machine.addUserMessage({
      id: 'user-1',
      type: 'user',
      status: 'completed',
      content: 'generate a video',
      timestamp: Date.now(),
      subtaskId: 1,
      messageId: 1,
    })
    machine.handleChatStart(77, 'Chat', 2)
    machine.handleChatChunk(77, '', {
      blocks: [
        {
          id: 'video-77',
          type: 'video',
          status: 'streaming',
          video_url: '',
          video_progress: 9,
          is_placeholder: true,
        },
      ],
    })
    machine.loadTask({
      id: 42,
      status: 'COMPLETED',
      updated_at: '2026-06-01T10:00:10',
    })

    expect(machine.getState().runtime.activeStreamSubtaskId).toBeUndefined()
    expect(machine.getState().messages.get('ai-77')?.result?.blocks?.[0]).toMatchObject({
      is_placeholder: true,
    })

    await machine.requestRuntimeCheck('websocket-reconnect')

    expect(actions.joinTask).toHaveBeenCalledWith(42, {
      forceRefresh: true,
      afterMessageId: undefined,
    })
    expect(machine.getState().messages.get('ai-77')?.result?.blocks?.[0]).toMatchObject({
      video_url: 'https://example.com/final.mp4',
      is_placeholder: false,
    })

    consoleInfoSpy.mockRestore()
  })

  it('restores a running image generation placeholder from persisted image config', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const actions = createRuntimeActions({
      joinTask: vi.fn().mockResolvedValue({
        streaming: {
          subtask_id: 77,
          offset: 0,
          cached_content: '',
        },
        subtasks: [
          {
            id: 76,
            role: 'USER',
            message_id: 1,
            prompt: 'make an image',
            status: 'COMPLETED',
            result: {
              image_config: {
                model: 'gpt-image',
                size: '1512x648',
              },
            },
            created_at: '2026-08-11T12:00:00.000Z',
          },
          {
            id: 77,
            role: 'TEAM',
            message_id: 2,
            prompt: '',
            status: 'RUNNING',
            result: { value: '' },
            created_at: '2026-08-11T12:00:01.000Z',
            bots: [],
          },
        ],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.loadTask({
      id: 42,
      status: 'RUNNING',
      updated_at: '2026-08-11T12:00:01.000Z',
    })
    await machine.recover({ force: true })

    const message = machine.getState().messages.get('ai-77')
    expect(message?.status).toBe('streaming')
    expect(message?.result?.blocks).toEqual([
      expect.objectContaining({
        id: 'image-placeholder-77',
        type: 'image',
        status: 'streaming',
        is_placeholder: true,
        image_urls: [],
        image_count: 0,
        image_size: '1512x648',
      }),
    ])

    consoleInfoSpy.mockRestore()
  })

  it('uses chat chunk offsets to ignore content already covered by cached recovery', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const actions = createRuntimeActions({
      joinTask: vi.fn().mockResolvedValue({
        streaming: {
          subtask_id: 77,
          offset: 11,
          cached_content: 'hello world',
        },
        subtasks: [],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.loadTask({
      id: 42,
      status: 'RUNNING',
      updated_at: '2026-06-01T10:00:00',
    })
    await machine.recover({ force: true })

    machine.handleChatChunk(77, 'hello', undefined, undefined, undefined, 0)
    machine.handleChatChunk(77, ' world', undefined, undefined, undefined, 5)
    machine.handleChatChunk(77, '!', undefined, undefined, undefined, 11)

    const message = machine.getState().messages.get('ai-77')
    expect(message?.content).toBe('hello world!')
    expect(
      message?.result?.blocks
        ?.map(block => (block.type === 'text' || block.type === 'thinking' ? block.content : ''))
        .join('')
    ).toBe('!')

    consoleInfoSpy.mockRestore()
  })

  it('uses chunk offset to replace conflicting local stream tails', async () => {
    const consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation(() => {})
    const actions = createRuntimeActions({
      joinTask: vi.fn().mockResolvedValue({
        streaming: {
          subtask_id: 77,
          offset: 11,
          cached_content: 'hello world',
        },
        subtasks: [],
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.loadTask({
      id: 42,
      status: 'RUNNING',
      updated_at: '2026-06-01T10:00:00',
    })
    await machine.recover({ force: true })

    machine.handleChatChunk(77, 'wurld!', undefined, undefined, undefined, 6)

    expect(machine.getState().messages.get('ai-77')?.content).toBe('hello wurld!')

    consoleInfoSpy.mockRestore()
  })

  it('checkHealth clears local streaming when server is terminal with no active stream', async () => {
    const actions = createRuntimeActions({
      pullRuntime: vi.fn().mockResolvedValue({
        task_id: 42,
        task_status: 'COMPLETED',
        status_updated_at: '2026-06-01T10:00:10',
        active_stream: null,
      }),
    })
    const machine = new TaskStateMachine(42, actions)

    machine.handleChatStart(77)
    machine.handleChatChunk(77, 'partial')
    await machine.requestRuntimeCheck('page-visible')

    const state = machine.getState()
    expect(state.runtime.taskStatus).toBe('COMPLETED')
    expect(state.runtime.phase).toBe('terminal')
    expect(state.runtime.activeStreamSubtaskId).toBeUndefined()
    expect(state.derived.blocksQueuedDispatch).toBe(false)
  })
})
