import type {
  ProcessingBlock,
  RuntimeConversationTurn,
  WorkbenchMessage,
} from '@wegent/chat-core/runtime-conversation'
import {
  projectRuntimeConversationTurns,
  reduceRuntimeConversationTurns,
} from '@wegent/chat-core/runtime-conversation-turns'
import {
  resolveAsyncRequestUserInputAnswers,
  resolveAsyncRequestUserInputReplies,
  type RequestUserInputBlock,
} from '@wegent/chat-core/runtime-user-input'
import { expect, test } from 'vitest'
import { questionPresentationOverrides } from './answeredQuestionPresentation'
import { splitProcessingBlocks } from './assistantMessagePresentation'
import { visibleMessageHistory } from './messageHistory'

function hideAnsweredQuestionSummaries(messages: WorkbenchMessage[]) {
  const overrides = questionPresentationOverrides(messages, messages, true)
  return messages.map((message, index) => overrides.get(index) ?? message)
}

function question(id: string, answered = true): RequestUserInputBlock {
  return {
    id,
    type: 'tool',
    subtaskId: 'turn',
    toolName: 'request_user_input',
    status: answered ? 'done' : 'pending',
    createdAt: 1,
    renderPayload: {
      kind: 'request_user_input',
      itemId: id,
      questions: [{ id: 'scope', question: 'Which project?' }],
      ...(answered ? { response: { itemId: id, answers: { scope: { answers: ['Local'] } } } } : {}),
    },
  }
}

test('keeps an answered question outside the collapsible tools that precede it', () => {
  const tool: ProcessingBlock = {
    id: 'command',
    type: 'tool',
    subtaskId: 'turn',
    toolName: 'bash',
    status: 'done',
    createdAt: 1,
  }
  const answered = question('answered')
  expect(splitProcessingBlocks([tool, answered])).toEqual([
    { kind: 'tool', blocks: [tool] },
    { kind: 'narrative', blocks: [answered] },
  ])
})

function assistant(
  id: string,
  content = '',
  blocks: ProcessingBlock[] = [],
  turnId = 'turn'
): WorkbenchMessage {
  return { id, role: 'assistant', status: 'done', createdAt: '', content, blocks, turnId }
}

test('hides only answered questions followed by a result in their own turn', () => {
  const answered = question('answered')
  const pending = question('pending', false)
  const approval = question('approval')
  approval.renderPayload.interactionKind = 'approval'
  const message = assistant('questions', '', [answered, pending, approval])
  const source = [assistant('ack', 'I will check'), message]
  expect(hideAnsweredQuestionSummaries(source)[1]).toBe(message)
  expect(
    hideAnsweredQuestionSummaries([
      ...source,
      assistant('unrelated', 'Other reply', [], 'other'),
    ])[1]
  ).toBe(message)

  const result = assistant('result', 'Here is the outcome')
  const visible = hideAnsweredQuestionSummaries([...source, result])
  expect(visible[1].blocks).toEqual([pending, approval])
  expect(visible[2]).toBe(result)
  expect(message.blocks).toEqual([answered, pending, approval])
})

test('ending an async form does not answer it or hide a blocking request in the same message', () => {
  const form = question('form', false)
  form.renderPayload.delivery = 'async'
  const approval = question('approval', false)
  const answered = question('answered')
  answered.renderPayload.delivery = 'async'
  const message = {
    ...assistant('mixed', '', [form, approval, answered]),
    runtimeDisplayItems: [form, approval, answered].map(({ id }) => ({
      type: 'block' as const,
      id,
    })),
  }

  const reply: WorkbenchMessage = {
    id: 'reply',
    role: 'user',
    status: 'done',
    content: 'Continue',
    createdAt: '',
  }
  const later = assistant('later', '', [form])
  const messages = [message, reply, later]
  const overrides = questionPresentationOverrides(messages, messages, false)
  expect(overrides.has(2)).toBe(false)
  const visible = overrides.get(0)!
  expect(visible.blocks).toEqual([approval, answered])
  expect(visible.runtimeDisplayItems).toEqual(message.runtimeDisplayItems.slice(1))
  expect(message.blocks).toEqual([form, approval, answered])
  expect(form.renderPayload.response).toBeUndefined()
  for (const other of [
    { ...reply, status: 'pending' as const },
    { ...reply, status: 'failed' as const },
    { ...reply, source: { source: 'connection_event' } },
  ]) {
    const history = [message, other]
    expect(questionPresentationOverrides(history, history, true).size).toBe(0)
  }
})

test('refreshes a linked answer alongside a superseded form after the user edits the reply', () => {
  const forms = [question('old', false), question('current', false)]
  for (const form of forms) form.renderPayload.delivery = 'async'
  const original = assistant('forms', '', forms)
  for (const answer of ['Local', 'Remote']) {
    const history: WorkbenchMessage[] = [
      original,
      {
        id: 'reply',
        role: 'user',
        status: 'done',
        content: answer,
        createdAt: '',
        questionReplies: [{ questionItemId: 'current', questionId: 'scope', answer }],
      },
    ]
    const resolved = resolveAsyncRequestUserInputAnswers(history)
    const visible = questionPresentationOverrides(history, resolved, false).get(0)
    expect(visible?.blocks).toMatchObject([
      {
        id: 'current',
        renderPayload: { response: { answers: { scope: { answers: [answer] } } } },
      },
    ])
  }
})

test('honors the order of text and questions in a single assistant message', () => {
  const answered = question('answered')
  const text = { type: 'assistant_text' as const, id: 'text', content: 'A reply' }
  const block = { type: 'block' as const, id: answered.id }
  const message = {
    ...assistant('mixed', text.content, [answered]),
    runtimeDisplayItems: [text, block],
  }
  expect(hideAnsweredQuestionSummaries([message])[0]).toBe(message)
  expect(
    hideAnsweredQuestionSummaries([{ ...message, runtimeDisplayItems: [block, text] }])[0]
  ).toMatchObject({ blocks: [], runtimeDisplayItems: [text], content: text.content })
})

test('preserves the async answer pairing while hiding the redundant summary after a later turn', () => {
  const asyncQuestion = question('async', false)
  asyncQuestion.renderPayload.delivery = 'async'
  const response: WorkbenchMessage & { role: 'user' } = {
    id: 'answer',
    questionReplies: [{ questionItemId: 'async', questionId: 'scope', answer: 'Local' }],
    role: 'user',
    content: 'Local',
    createdAt: '',
    status: 'done',
    turnId: 'next',
  }
  const commentary = assistant('commentary', 'I will wait for your answer')
  const beforeResult = [assistant('question', '', [asyncQuestion]), commentary, response]
  const resolved = resolveAsyncRequestUserInputAnswers(beforeResult)
  expect(resolved[0].blocks?.[0]).toMatchObject({ status: 'done' })
  expect(hideAnsweredQuestionSummaries(resolved)[0]).toBe(resolved[0])
  expect(hideAnsweredQuestionSummaries([resolved[0], commentary])[0]).toBe(resolved[0])
  const unrelated = resolveAsyncRequestUserInputAnswers([
    ...beforeResult,
    assistant('other', 'Unrelated result', [], 'other'),
  ])
  expect(hideAnsweredQuestionSummaries(unrelated)[0]).toBe(unrelated[0])
  const source = [...beforeResult, assistant('result', 'Finished', [], 'next')]
  const visible = hideAnsweredQuestionSummaries(resolveAsyncRequestUserInputAnswers(source))
  expect(visible[0].blocks).toEqual([])
  expect(visible[2]).toBe(response)
  expect(resolveAsyncRequestUserInputReplies(source).get(response.id)).toEqual([
    { question: 'Which project?', answer: 'Local' },
  ])

  // A partial answer may be discarded after the summary has already disappeared.
  let turns: RuntimeConversationTurn[] = [
    { id: 'turn', status: 'done', items: [{ id: 'async', type: 'block', block: asyncQuestion }] },
    {
      id: 'next',
      status: 'streaming',
      items: [{ id: response.id, type: 'user_message', message: response }],
    },
  ]
  const visibleRoles = () => {
    const rows = projectRuntimeConversationTurns(turns)
    const resolved = resolveAsyncRequestUserInputAnswers(rows)
    return visibleMessageHistory(
      rows,
      resolved,
      { rows: [], get: () => undefined },
      true
    ).visibleMessages.map(row => row.role)
  }
  expect(visibleRoles()).toEqual(['assistant', 'user', 'assistant'])
  turns = reduceRuntimeConversationTurns(turns, {
    type: 'assistant_chunk',
    subtaskId: 'next',
    itemId: 'partial',
    content: 'Draft',
  })
  expect(visibleRoles()).toEqual(['user', 'assistant'])
  turns = reduceRuntimeConversationTurns(turns, {
    type: 'assistant_items_discarded',
    subtaskId: 'next',
    itemIds: ['partial'],
  })
  expect(visibleRoles()).toEqual(['assistant', 'user', 'assistant'])
})

test('recognizes completed image-only results in their original order', () => {
  const answered = question('answered')
  const image: ProcessingBlock = {
    id: 'image',
    type: 'tool',
    subtaskId: 'turn',
    toolName: 'image_generation',
    status: 'done',
    createdAt: 1,
    renderPayload: {
      kind: 'image_generation',
      source: {
        type: 'workspace_file',
        deviceId: 'device',
        workspacePath: 'workspace',
        path: 'image.png',
      },
    },
  }
  const questionMessage = assistant('question', '', [answered])
  expect(
    hideAnsweredQuestionSummaries([questionMessage, assistant('result', '', [image])])[0].blocks
  ).toEqual([])
  const beforeQuestion = assistant('mixed', '', [image, answered])
  expect(hideAnsweredQuestionSummaries([beforeQuestion])[0]).toBe(beforeQuestion)
  expect(
    hideAnsweredQuestionSummaries([assistant('mixed', '', [answered, image])])[0].blocks
  ).toEqual([image])
})
