import { describe, expect, it } from 'vitest'
import { chatReducer, type ChatAction, type RuntimeStreamEvent } from './chatReducer'
import { projectAssistantTimeline } from './messagePresentation'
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

describe('live user and assistant order', () => {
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
  })
  it('uses canonical snapshot order when the reply was observed before its user message', () => {
    const live = chatReducer([], { type: 'replace', messages: [assistant] })
    const merged = chatReducer(live, { type: 'merge-latest', messages: [user, assistant] })
    expect(merged.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(merged[0].id).toBe('client-user')
  })

  it.each(['previous turn', 'reply only', 'question only'])(
    'keeps a phone send and its live reply when history returns the %s',
    partial => {
      const prior = [
        {
          id: 'prior',
          role: 'assistant',
          subtaskId: 'previous',
          content: 'Done',
          status: 'completed',
        },
      ]
      const question = { ...user, subtaskId: 'turn', runtimeItemId: 'native-input' }
      const page: RuntimeTranscriptResponse = {
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        running: partial !== 'previous turn',
        messages: [...prior],
      }
      let live = chatReducer([], { type: 'replace', messages: prior })
      live = chatReducer(live, {
        type: 'optimistic-user',
        id: 'client-user',
        content: 'Question',
        createdAt: 1000,
      })
      live = chatReducer(live, { type: 'user-delivered', id: 'client-user' })
      live = chatReducer(live, {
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
      if (partial === 'reply only') page.messages.push(assistant)
      if (partial === 'question only') page.messages.push(question)
      const hydrated = hydrateRuntimeTranscript(live, page, [delta], true).messages
      expect(hydrated.map(message => message.content)).toEqual(['Done', 'Question', 'Reply!'])
      const restored = hydrateRuntimeTranscript(
        hydrated,
        {
          ...page,
          running: false,
          messages: [...prior, question, { ...assistant, status: 'completed' }],
        },
        [],
        true
      ).messages
      expect(restored.map(message => message.id)).toEqual(['prior', 'client-user', assistant.id])
      expect(restored[1]).toMatchObject({ runtimeItemId: 'native-input', subtaskId: 'turn' })
      expect(restored[1].pendingDelivery).toBeUndefined()
    }
  )

  it('keeps native user identity if the page already contains the buffered send', () => {
    const { messages } = hydrateRuntimeTranscript(
      [],
      {
        taskId: 'task',
        workspacePath: '/work',
        runtime: 'codex',
        messages: [{ ...user, subtaskId: 'turn', runtimeItemId: 'native-input' }, assistant],
      },
      [
        { type: 'optimistic-user', id: 'client-user', content: 'Question', createdAt: 1000 },
        { type: 'user-delivered', id: 'client-user' },
      ],
      false
    )
    expect(messages.map(message => message.id)).toEqual(['client-user', assistant.id])
    expect(messages[0]).toMatchObject({ subtaskId: 'turn', runtimeItemId: 'native-input' })
    expect(messages[0].pendingDelivery).toBeUndefined()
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

  it('retains a generated file only for a thin snapshot of the same completed image', () => {
    const source = {
      type: 'workspace_file',
      deviceId: 'pc',
      workspacePath: '/repo',
      path: 'img.png',
    }
    const image = (payload: object, subtaskId = 'turn') => ({
      ...assistant,
      subtaskId,
      blocks: [
        {
          id: 'image',
          type: 'tool',
          toolName: 'image_generation',
          status: 'done',
          renderPayload: { kind: 'image_generation', ...payload },
        },
      ],
    })
    const initial = chatReducer([], { type: 'replace', messages: [image({ source })] })
    const update = (message: ReturnType<typeof image>) =>
      chatReducer(initial, { type: 'merge-latest', messages: [message] })[0]?.blocks?.[0]
    expect(update(image({}))).toMatchObject({ renderPayload: { source } })
    expect(update(image({}, 'other'))).not.toHaveProperty('renderPayload.source')
    expect(update(image({ source: null }))).toMatchObject({ renderPayload: { source: null } })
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
    const result = hydrateRuntimeTranscript(
      [],
      transcript,
      [{ type: 'optimistic-user', id: 'client-user', content: 'Question', createdAt: 1000 }, delta],
      false
    )
    expect(result.messages.map(message => message.role)).toEqual(['user', 'assistant'])
    expect(result.messages[1].content).toBe('Reply!')
    expect(result.messages[0]).toMatchObject({
      id: 'client-user',
      subtaskId: 'turn',
      turnId: 'turn',
    })
  })

  it.each([false, true])(
    'inserts a queued send before an early reply (start without client ID: %s)',
    missingId => {
      const created = missingId
        ? chatReducer([], {
            type: 'stream',
            event: { name: 'response.created', payload: { subtaskId: 'turn', data: {} } },
          })
        : []
      const live = chatReducer(created, delta)
      const accepted = chatReducer(live, {
        type: 'follow-up',
        message: {
          id: 'client-user',
          role: 'user',
          content: 'Question',
          status: 'completed',
          runtimeGuidance: false,
          createdAt: 1000,
        },
      })
      expect(accepted.map(message => message.content)).toEqual(['Question', '!'])
      expect(accepted[0]).toMatchObject({ subtaskId: 'turn', pendingDelivery: false })
    }
  )

  it.each(['client ID', 'turn ID'])(
    'orders the first reply from history by %s before any live text',
    identity => {
      const previous = chatReducer([], {
        type: 'replace',
        messages: [{ id: 'old', role: 'assistant', content: 'Done' }],
      })
      let live = chatReducer(previous, {
        type: 'optimistic-user',
        id: 'client-user',
        content: 'Question',
        createdAt: 1000,
      })
      if (identity === 'turn ID') {
        live = chatReducer(live, {
          type: 'stream',
          event: {
            name: 'response.output_item.added',
            payload: {
              subtaskId: 'turn',
              clientUserMessageId: 'client-user',
              data: { item: { type: 'message', id: 'text' } },
            },
          },
        })
        expect(live.map(message => message.content)).toEqual(['Done', 'Question'])
      }
      const { messages } = hydrateRuntimeTranscript(
        live,
        {
          taskId: 'task',
          workspacePath: '/work',
          runtime: 'codex',
          running: true,
          messages: [
            { id: 'old', role: 'assistant', content: 'Done' },
            identity === 'client ID'
              ? { ...assistant, runtimeClientUserMessageId: 'client-user' }
              : assistant,
          ],
        },
        [],
        true
      )
      expect(messages.map(message => message.content)).toEqual(['Done', 'Question', 'Reply'])
      expect(messages[1]).toMatchObject({ subtaskId: 'turn', pendingDelivery: true })
    }
  )

  it('does not attach an unrelated queued user to an autonomous reply', () => {
    const transcript: RuntimeTranscriptResponse = {
      taskId: 'task',
      workspacePath: '/work',
      runtime: 'codex',
      messages: [assistant],
    }
    const result = hydrateRuntimeTranscript(
      [],
      transcript,
      [
        {
          type: 'optimistic-user',
          id: 'different-user',
          content: 'Queued question',
          createdAt: 1000,
        },
        delta,
      ],
      false
    )
    expect(result.messages.find(message => message.id === 'different-user')).not.toHaveProperty(
      'turnId'
    )
    expect(result.messages.map(message => message.role)).toEqual(['assistant', 'user'])
  })
})

describe('command events and transcript ordering', () => {
  it.each(['done', 'error'] as const)(
    'keeps an observed command exit (%s) across stale refreshes and page overlaps',
    status => {
      const command = {
        id: 'command',
        type: 'tool',
        tool_name: 'bash',
        status: 'pending',
        render_payload: { kind: 'command_execution', status: 'inProgress', processId: '42' },
      }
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
      const partial = chatReducer([], {
        type: 'replace',
        messages: [{ ...stale, blocks: [{ ...command, render_payload: undefined }] }],
      })
      const paged = chatReducer(partial, {
        type: 'prepend',
        messages: [{ ...stale, blocks: [{ ...command, ...result }] }],
      })
      expect(paged).toMatchObject([{ blocks: [result] }])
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
