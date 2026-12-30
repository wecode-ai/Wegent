import { expect, it } from 'vitest'
import { projectRuntimeConversationTurns, mergeRuntimeConversationTurns } from './runtime-turns'
import type { NormalizedRuntimeMessage } from './runtime'
import {
  runtimeMessageToWorkbenchMessage,
  runtimeTranscriptTurnsToConversationTurns,
} from './runtime-transcript'

function snapshot(
  source?: NormalizedRuntimeMessage['source'],
): NormalizedRuntimeMessage {
  return {
    id: 'native-activity',
    role: 'user',
    status: 'done',
    content:
      '委派任务 internal-task-42 已结束(done)。Read the task and report its result.',
    createdAt: '2026-11-05T09:00:00Z',
    source,
  }
}

it.each(['im', 'stand_in_activity', 'connection_event', 'connection_work', 'wework_control', 'supervisor'])(
  'preserves explicit %s origin through both message and turn snapshot projection',
  (source) => {
    const original = snapshot({ source, taskId: 'internal-task-42' })
    const message = runtimeMessageToWorkbenchMessage(original)
    expect(message.source).toEqual(original.source)
    expect(message.content).toBe(original.content)
    const [turn] = runtimeTranscriptTurnsToConversationTurns([
      {
        id: 'native-turn',
        status: 'done',
        items: [{ id: original.id, type: 'user_message', message: original }],
      },
    ])
    expect(turn.items[0]).toMatchObject({
      type: 'user_message',
      message: { source: original.source, content: original.content },
    })
  },
)

it.each([
  undefined,
  { source: 'manual' },
  { source: 'stand_in_activity_extra' },
])(
  'does not infer host origin from message content or an unknown source: %j',
  (source) => {
    const original = snapshot(source)
    const projected = runtimeMessageToWorkbenchMessage(original)
    expect(projected.content).toBe(original.content)
    expect(projected.source).toBeUndefined()
  },
)

it('does not attach user activity metadata to an assistant result', () => {
  const projected = runtimeMessageToWorkbenchMessage({
    ...snapshot({ source: 'stand_in_activity' }),
    role: 'assistant',
    content: 'The actual business result',
  })
  expect(projected.role).toBe('assistant')
  expect(projected.content).toBe('The actual business result')
  expect(projected.source).toBeUndefined()
})

it('retains host event attribution when a later native snapshot omits it', () => {
  const original = snapshot({
    source: 'connection_event',
    sourceName: '发布文档',
  })
  const [host] = runtimeTranscriptTurnsToConversationTurns([
    {
      id: 'native-turn',
      status: 'done',
      items: [{ id: original.id, type: 'user_message', message: original }],
    },
  ])
  const [native] = runtimeTranscriptTurnsToConversationTurns([
    {
      id: 'native-turn',
      status: 'done',
      items: [
        {
          id: original.id,
          type: 'user_message',
          message: { ...original, source: undefined },
        },
      ],
    },
  ])
  const [merged] = mergeRuntimeConversationTurns([host], [native])
  expect(merged.items[0]).toMatchObject({
    type: 'user_message',
    message: { source: original.source },
  })
})

it('normalizes the executor’s numeric message timestamp for transcript consumers', () => {
  const original = { ...snapshot(), createdAt: Date.parse('2026-11-05T09:00:00Z') }
  const [turn] = runtimeTranscriptTurnsToConversationTurns([
    {
      id: 'native-turn',
      status: 'done',
      items: [{ id: original.id, type: 'user_message', message: original }],
    },
  ])
  expect(turn.items[0]).toMatchObject({
    type: 'user_message',
    message: { createdAt: '2026-11-05T09:00:00.000Z' },
  })
})

it('drops a suppressed guidance correction prompt while keeping the turn identity', () => {
  const [turn] = runtimeTranscriptTurnsToConversationTurns([
    {
      id: 'correction-turn',
      status: 'done',
      items: [
        {
          id: 'correction-user',
          type: 'user_message',
          message: {
            id: 'native-correction',
            clientUserMessageId: 'correction-message',
            role: 'user',
            content: 'Please apply this revised guidance',
            status: 'done',
            createdAt: '2026-11-25T09:00:00Z',
            suppressedUserMessage: true,
          },
        },
        {
          id: 'correction-assistant',
          type: 'assistant_text',
          content: 'Correction complete',
          createdAt: '2026-11-25T09:00:01Z',
        },
      ],
    },
  ])
  expect(turn.items.map(item => item.type)).toEqual(['assistant_text'])
  expect(turn.clientUserMessageId).toBe('correction-message')
  expect(runtimeMessageToWorkbenchMessage({
    id: 'native-correction',
    clientUserMessageId: 'correction-message',
    role: 'user',
    content: 'Please apply this revised guidance',
    status: 'done',
    createdAt: '2026-11-25T09:00:00Z',
    suppressedUserMessage: true,
  }).suppressedUserMessage).toBe(true)
})

it("retains assistant notification origin and original newlines through history projection", () => {
  const original = {
    ...snapshot({ source: "assistant_message", provider: "meeting" }),
    role: "assistant",
    content: "会议纪要\n负责人：小林\n[查看细节](https://example.com/minutes)",
  };
  expect(runtimeMessageToWorkbenchMessage(original).source).toEqual(
    original.source,
  );
  const turns = runtimeTranscriptTurnsToConversationTurns([
    {
      id: "notification-turn",
      source: original.source,
      status: "done",
      items: [
        { id: original.id, type: "assistant_text", content: original.content },
      ],
    },
  ]);
  const merged = mergeRuntimeConversationTurns(turns, [
    { ...turns[0], source: undefined },
  ]);
  expect(projectRuntimeConversationTurns(merged)[0]).toMatchObject({
    role: "assistant",
    source: original.source,
    content: original.content,
  });
});
