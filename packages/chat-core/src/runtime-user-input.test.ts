// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, test, vi } from 'vitest'
import type { RequestUserInputPayload, RequestUserInputResponse } from './runtime'
import type { WorkbenchMessage } from './workbench-message-reducer'
import { appendHistory, prependHistory, replaceHistoryRow } from './runtime-history-pages'
import { runtimeMessageToWorkbenchMessage } from './runtime-transcript'
import {
  asyncQuestionReplies,
  findRequestUserInputPayload,
  applyRequestUserInputResponseToBlock,
  isAsyncRequestUserInputPayload,
  isPendingRequestUserInputBlock,
  isSettledRequestUserInputBlock,
  preserveRequestUserInputResponse,
  requestUserInputPayloadKey,
  requestUserInputResponseKey,
  resolveAsyncRequestUserInputAnswers,
  resolveAsyncRequestUserInputReplies,
  type RequestUserInputBlock,
} from './runtime-user-input'

const ASYNC_PAYLOAD: RequestUserInputPayload = {
  kind: 'request_user_input',
  delivery: 'async',
  itemId: 'call-question',
  questions: [
    {
      id: 'question_1',
      question: 'Which state jitters?',
      options: [{ label: 'Following' }, { label: 'Reading' }],
    },
  ],
}

function assistantMessage(payload: RequestUserInputPayload): WorkbenchMessage {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    status: 'done',
    createdAt: '2026-09-29T03:01:37.000Z',
    blocks: [
      {
        id: 'request-user-input-call-question',
        subtaskId: 'subtask-1',
        type: 'tool',
        toolName: 'request_user_input',
        status: 'pending',
        createdAt: 1,
        renderPayload: payload,
      },
    ],
  }
}

function userMessage(content: string): WorkbenchMessage {
  return {
    id: 'user-1',
    role: 'user',
    content,
    status: 'done',
    createdAt: '2026-09-29T03:05:00.000Z',
  }
}

function linkedReply(answer: string, questionItemId = 'call-question'): WorkbenchMessage {
  return {
    ...userMessage(answer),
    questionReplies: [{ questionItemId, questionId: 'question_1', answer }],
  }
}

describe('runtime input identity', () => {
  function form(scope: string): RequestUserInputBlock {
    return {
      id: 'request-user-input-0',
      subtaskId: scope,
      type: 'tool',
      toolName: 'request_user_input',
      status: 'pending',
      renderPayload: {
        kind: 'request_user_input',
        requestId: 0,
        itemId: 'mcp_server_elicitation',
        interactionScope: scope,
        interactionStatus: 'pending',
        questions: [{ id: 'action', question: 'Publish?' }],
      },
    }
  }

  function answer(scope: string): RequestUserInputResponse {
    return {
      requestId: 0,
      itemId: 'mcp_server_elicitation',
      interactionScope: scope,
      answers: { action: { answers: ['Publish'] } },
    }
  }

  test('keeps a reused request ID visible after an earlier turn was dismissed', () => {
    const previous = form('previous-turn')
    const current = form('current-turn')
    const dismissed = new Set([requestUserInputPayloadKey(previous.renderPayload)!])

    expect(isPendingRequestUserInputBlock(previous, dismissed)).toBe(false)
    expect(isPendingRequestUserInputBlock(current, dismissed)).toBe(true)
    expect(requestUserInputPayloadKey(current.renderPayload)).toBe(
      requestUserInputResponseKey(answer('current-turn'))
    )
  })

  test('does not apply an old response or history answer to a new turn', () => {
    const previous = form('previous-turn')
    const current = form('current-turn')
    const answeredPrevious = applyRequestUserInputResponseToBlock(previous, answer('previous-turn'))

    expect(answeredPrevious).toMatchObject({
      status: 'done',
      renderPayload: { response: answer('previous-turn') },
    })
    expect(applyRequestUserInputResponseToBlock(current, answer('previous-turn'))).toBe(current)
    expect(preserveRequestUserInputResponse(answeredPrevious, current)).toBe(current)
    expect(
      findRequestUserInputPayload(
        [assistantMessage(previous.renderPayload), assistantMessage(current.renderPayload)],
        requestUserInputResponseKey(answer('current-turn'))
      )
    ).toBe(current.renderPayload)
  })

  test('does not match scoped forms using an unscoped or unidentified response', () => {
    const current = form('current-turn')

    expect(
      applyRequestUserInputResponseToBlock(current, {
        requestId: 0,
        answers: {},
      })
    ).toBe(current)
    expect(applyRequestUserInputResponseToBlock(current, { answers: {} })).toBe(current)
    expect(requestUserInputPayloadKey({ requestId: 0 })).toBe('request:0')
  })

  test('scopes item identifiers when a request ID is absent', () => {
    const payload = {
      itemId: 'mcp_server_elicitation',
      interactionScope: 'previous-turn',
    }
    expect(requestUserInputPayloadKey(payload)).not.toBe(
      requestUserInputPayloadKey({
        ...payload,
        interactionScope: 'current-turn',
      })
    )
  })

  test.each(['cancelled', 'expired'] as const)(
    'does not reopen a settled %s form or apply a late response',
    interactionStatus => {
      const current = form('current-turn')
      current.renderPayload.interactionStatus = interactionStatus

      expect(isPendingRequestUserInputBlock(current)).toBe(false)
      expect(applyRequestUserInputResponseToBlock(current, answer('current-turn'))).toBe(current)
    }
  )

  test('records the answer when the settled event arrives before the submit acknowledgment', () => {
    const current = form('current-turn')
    current.renderPayload.interactionStatus = 'answered'

    expect(isPendingRequestUserInputBlock(current)).toBe(false)
    expect(applyRequestUserInputResponseToBlock(current, answer('current-turn'))).toMatchObject({
      renderPayload: {
        interactionStatus: 'answered',
        response: answer('current-turn'),
      },
    })
  })

  test('stops waiting at the deadline even when the runtime settlement event is missing', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000)
      const current = form('current-turn')
      current.renderPayload.expiresAtUnixMs = 2_000

      expect(isPendingRequestUserInputBlock(current)).toBe(true)
      vi.setSystemTime(2_000)
      expect(isPendingRequestUserInputBlock(current)).toBe(false)
      expect(isSettledRequestUserInputBlock(current)).toBe(true)
      expect(current.renderPayload).not.toHaveProperty('response')
      expect(current.renderPayload.interactionStatus).toBe('pending')
    } finally {
      vi.useRealTimers()
    }
  })

  test.each([undefined, Number.NaN, Number.POSITIVE_INFINITY])(
    'does not infer expiry from a missing or invalid deadline (%s)',
    expiresAtUnixMs => {
      const current = form('current-turn')
      current.renderPayload.expiresAtUnixMs = expiresAtUnixMs

      expect(isPendingRequestUserInputBlock(current)).toBe(true)
    }
  )
})

describe('async request user input', () => {
  test.each(['pending', 'streaming', 'failed'] as const)(
    'does not settle a question from an undelivered %s message',
    status => {
      const messages = [assistantMessage(ASYNC_PAYLOAD), { ...linkedReply('Reading'), status }]
      expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
      expect(resolveAsyncRequestUserInputReplies(messages).size).toBe(0)
      const delivered = [messages[0], { ...messages[1], status: 'done' as const }]
      expect(resolveAsyncRequestUserInputReplies(delivered).size).toBe(1)
      expect(resolveAsyncRequestUserInputAnswers(delivered)).not.toBe(delivered)
    }
  )
  test('treats only async delivery payloads as non-blocking', () => {
    expect(isAsyncRequestUserInputPayload(ASYNC_PAYLOAD)).toBe(true)
    expect(isAsyncRequestUserInputPayload({ kind: 'request_user_input' })).toBe(false)
    expect(isAsyncRequestUserInputPayload(null)).toBe(false)
  })

  test('restores a submitted answer by its question ID', () => {
    const messages = [assistantMessage(ASYNC_PAYLOAD), linkedReply('Reading')]

    const resolved = resolveAsyncRequestUserInputAnswers(messages)
    const block = resolved[0].blocks?.[0]

    expect(resolved).not.toBe(messages)
    expect(block?.status).toBe('done')
    expect(block && 'renderPayload' in block && block.renderPayload).toMatchObject({
      response: {
        itemId: 'call-question',
        answers: { question_1: { answers: ['Reading'] } },
      },
    })
  })

  test('keeps plain messages independent after reload and matches only the next answered item', () => {
    const first = assistantMessage(ASYNC_PAYLOAD)
    const ordinary = runtimeMessageToWorkbenchMessage({
      id: 'ordinary',
      role: 'user',
      content: 'Reading',
      status: 'done',
    })
    const plain = [first, ordinary]
    expect(resolveAsyncRequestUserInputReplies(plain).size).toBe(0)
    expect(resolveAsyncRequestUserInputAnswers(plain)).toBe(plain)
    const next = assistantMessage({ ...ASYNC_PAYLOAD, itemId: 'next' })
    next.id = 'assistant-2'
    const restored = runtimeMessageToWorkbenchMessage({
      id: 'reply',
      role: 'user',
      content: 'Reading',
      status: 'done',
      questionReplies: asyncQuestionReplies({
        delivery: 'async',
        itemId: 'next',
        answers: { question_1: { answers: ['Reading'] } },
      }),
    })
    const messages = [first, next, restored]
    expect(resolveAsyncRequestUserInputReplies(messages).get('reply')).toEqual([
      { question: 'Which state jitters?', answer: 'Reading' },
    ])
    const resolved = resolveAsyncRequestUserInputAnswers(messages)
    expect(resolved[0]).toBe(first)
    expect(resolved[1].blocks?.[0].status).toBe('done')
  })

  test('projects a restored question across immutable pages and a replaced live tail', () => {
    const first = assistantMessage(ASYNC_PAYLOAD)
    let history = [userMessage('start')]
    for (let i = 0; i < 80; i++)
      history = appendHistory(history, [{ ...userMessage('text'), id: String(i) }])
    expect(resolveAsyncRequestUserInputReplies(history).size).toBe(0)
    const answered = replaceHistoryRow(history, history.length - 1, linkedReply('Reading'))
    const loaded = prependHistory([first], answered, 1)
    expect(resolveAsyncRequestUserInputReplies(loaded).get('user-1')).toEqual([
      { question: 'Which state jitters?', answer: 'Reading' },
    ])
    const reading = resolveAsyncRequestUserInputAnswers(loaded)
    expect(reading[0].blocks?.[0].status).toBe('done')
    const edited = replaceHistoryRow(loaded, loaded.length - 1, linkedReply('Following'))
    const following = resolveAsyncRequestUserInputAnswers(edited)
    for (const [rows, answer] of [
      [reading, 'Reading'],
      [following, 'Following'],
    ] as const) {
      expect(rows[0].blocks?.[0]).toMatchObject({
        renderPayload: { response: { answers: { question_1: { answers: [answer] } } } },
      })
      expect(rows.at(-1)?.content).toBe(answer)
    }
    expect(resolveAsyncRequestUserInputReplies(history).size).toBe(0)
  })

  test('leaves an unanswered async question open', () => {
    const messages = [assistantMessage(ASYNC_PAYLOAD)]

    const resolved = resolveAsyncRequestUserInputAnswers(messages)

    expect(resolved).toBe(messages)
    expect(resolved[0].blocks?.[0].status).toBe('pending')
  })

  test('keeps a question that already carries its own answer', () => {
    const answered: RequestUserInputPayload = {
      ...ASYNC_PAYLOAD,
      response: {
        itemId: 'call-question',
        answers: { question_1: { answers: ['Following'] } },
      },
    }
    const messages = [assistantMessage(answered), linkedReply('Reading')]

    const resolved = resolveAsyncRequestUserInputAnswers(messages)

    expect(resolved).toBe(messages)
    expect(resolveAsyncRequestUserInputReplies(messages).get('user-1')).toEqual([
      { question: 'Which state jitters?', answer: 'Reading' },
    ])
  })

  test('does not resolve blocking questions from later user messages', () => {
    const blocking: RequestUserInputPayload = {
      kind: 'request_user_input',
      requestId: 42,
    }
    const messages = [assistantMessage(blocking), linkedReply('Reading')]

    const resolved = resolveAsyncRequestUserInputAnswers(messages)

    expect(resolved).toBe(messages)
  })

  test('finds the payload behind a runtime answer key', () => {
    const messages = [assistantMessage(ASYNC_PAYLOAD)]

    expect(findRequestUserInputPayload(messages, 'item:call-question')).toBe(ASYNC_PAYLOAD)
    expect(findRequestUserInputPayload(messages, 'item:missing')).toBeNull()
    expect(findRequestUserInputPayload(messages, null)).toBeNull()
  })

  describe('replies attributed to the questions they answered', () => {
    test('shows the question above a single answer', () => {
      const messages = [assistantMessage(ASYNC_PAYLOAD), linkedReply('Reading')]

      const replies = resolveAsyncRequestUserInputReplies(messages)

      expect(replies.get('user-1')).toEqual([
        { question: 'Which state jitters?', answer: 'Reading' },
      ])
    })

    test('pairs multiline answers by question ID, independent of submission order', () => {
      const payload: RequestUserInputPayload = {
        ...ASYNC_PAYLOAD,
        questions: [
          { id: 'q1', question: '晴天还是雨天?' },
          { id: 'q2', question: '早上还是晚上?' },
          { id: 'q3', question: '猫还是狗?' },
        ],
      }
      const messages = [
        assistantMessage(payload),
        {
          ...userMessage('猫\n早上\n晴天\n多云'),
          questionReplies: asyncQuestionReplies({
            delivery: 'async',
            itemId: 'call-question',
            answers: {
              q3: { answers: ['猫'] },
              q2: { answers: ['早上'] },
              q1: { answers: ['晴天\n多云'] },
            },
          }),
        },
      ]

      const replies = resolveAsyncRequestUserInputReplies(messages)

      expect(replies.get('user-1')).toEqual([
        { question: '晴天还是雨天?', answer: '晴天\n多云' },
        { question: '早上还是晚上?', answer: '早上' },
        { question: '猫还是狗?', answer: '猫' },
      ])
    })

    test('leaves a reply whose lines do not match the questions unattributed', () => {
      const payload: RequestUserInputPayload = {
        ...ASYNC_PAYLOAD,
        questions: [
          { id: 'q1', question: '晴天还是雨天?' },
          { id: 'q2', question: '早上还是晚上?' },
        ],
      }
      const messages = [assistantMessage(payload), userMessage('晴天')]

      expect(resolveAsyncRequestUserInputReplies(messages).size).toBe(0)
      expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
    })

    test('ignores unanswered and blocking questions', () => {
      const blocking: RequestUserInputPayload = {
        kind: 'request_user_input',
        requestId: 42,
      }

      expect(resolveAsyncRequestUserInputReplies([assistantMessage(ASYNC_PAYLOAD)]).size).toBe(0)
      expect(
        resolveAsyncRequestUserInputReplies([assistantMessage(blocking), linkedReply('Reading')])
          .size
      ).toBe(0)
    })
  })
})

test('attributes a combined reply across consecutive async calls, including repeated question IDs', () => {
  const first = assistantMessage(ASYNC_PAYLOAD)
  const second = assistantMessage({
    ...ASYNC_PAYLOAD,
    itemId: 'second',
    questions: [{ id: 'question_1', question: 'Second question?' }],
  })
  second.id = 'assistant-2'
  const messages = [
    first,
    second,
    {
      ...userMessage('Reading\nSecond answer'),
      questionReplies: asyncQuestionReplies({
        delivery: 'async',
        itemId: 'call-question',
        questionTargets: {
          other: { questionItemId: 'second', questionId: 'question_1' },
        },
        answers: {
          question_1: { answers: ['Reading'] },
          other: { answers: ['Second answer'] },
        },
      }),
    },
  ]
  expect(resolveAsyncRequestUserInputReplies(messages).get('user-1')).toEqual([
    { question: 'Which state jitters?', answer: 'Reading' },
    { question: 'Second question?', answer: 'Second answer' },
  ])
  const resolved = resolveAsyncRequestUserInputAnswers(messages)
  expect(
    (resolved[0].blocks?.[0] as RequestUserInputBlock).renderPayload.response?.answers
  ).toEqual({ question_1: { answers: ['Reading'] } })
  expect(
    (resolved[1].blocks?.[0] as RequestUserInputBlock).renderPayload.response?.answers
  ).toEqual({ question_1: { answers: ['Second answer'] } })
  expect(resolveAsyncRequestUserInputReplies([first, second, userMessage('Ambiguous')]).size).toBe(
    0
  )
})

describe('async reply ownership', () => {
  test('does not settle a question from the prompt that introduced its turn', () => {
    const question = { ...assistantMessage(ASYNC_PAYLOAD), turnId: 'turn-1' }
    const turnPrompt = { ...userMessage('Start the review'), turnId: 'turn-1' }
    const messages = [question, turnPrompt]

    expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
    expect(resolveAsyncRequestUserInputReplies(messages).size).toBe(0)
  })

  test('settles a question from same-turn guidance sent after it', () => {
    const question = { ...assistantMessage(ASYNC_PAYLOAD), turnId: 'turn-1' }
    const guidance = {
      ...linkedReply('Use the compatibility-safe path'),
      turnId: 'turn-1',
      runtimeGuidance: true,
    }
    const messages = [question, guidance]

    const resolved = resolveAsyncRequestUserInputAnswers(messages)
    const block = resolved[0].blocks?.[0]

    expect(block?.status).toBe('done')
    expect(block && 'renderPayload' in block && block.renderPayload).toMatchObject({
      response: {
        answers: {
          question_1: { answers: ['Use the compatibility-safe path'] },
        },
      },
    })
  })

  test('previews pending guidance without taking ownership from a delivered answer', () => {
    const question = assistantMessage(ASYNC_PAYLOAD)
    const pending = {
      ...linkedReply('Preview'),
      id: 'pending',
      status: 'pending' as const,
      runtimeGuidance: true,
    }
    const messages = [question, pending]
    expect(resolveAsyncRequestUserInputReplies(messages).has(pending.id)).toBe(true)
    expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)

    const delivered = linkedReply('Reading')
    expect([...resolveAsyncRequestUserInputReplies([...messages, delivered]).keys()]).toEqual([
      delivered.id,
    ])
  })

  test('settles a question from a later turn', () => {
    const question = { ...assistantMessage(ASYNC_PAYLOAD), turnId: 'turn-1' }
    const answer = { ...linkedReply('Reading'), turnId: 'turn-2' }

    const resolved = resolveAsyncRequestUserInputAnswers([question, answer])
    const block = resolved[0].blocks?.[0]

    expect(block?.status).toBe('done')
    expect(block && 'renderPayload' in block && block.renderPayload).toMatchObject({
      response: { answers: { question_1: { answers: ['Reading'] } } },
    })
  })

  test('matches a later turn restored at whole-second precision to a question in that second', () => {
    const base = assistantMessage(ASYNC_PAYLOAD)
    const question = {
      ...base,
      turnId: 'turn-1',
      blocks: base.blocks?.map(block => ({ ...block, createdAt: 1_151 })),
    }
    const reply = {
      ...linkedReply('Reading'),
      turnId: 'turn-2',
      createdAt: new Date(1_000).toISOString(),
    }
    const messages = [question, reply]

    expect(resolveAsyncRequestUserInputAnswers(messages)[0].blocks?.[0].status).toBe('done')
    expect(resolveAsyncRequestUserInputReplies(messages).get(reply.id)).toEqual([
      { question: 'Which state jitters?', answer: 'Reading' },
    ])
    for (const earlier of [
      { ...reply, createdAt: new Date(0).toISOString() },
      { ...reply, createdAt: new Date(1_150).toISOString() },
      { ...reply, turnId: undefined },
      { ...reply, turnId: question.turnId, runtimeGuidance: true },
    ]) {
      const unmatched = [question, earlier]
      expect(resolveAsyncRequestUserInputAnswers(unmatched)).toBe(unmatched)
    }
  })
})

test('matches the original scope even when a later question reuses the item ID', () => {
  const base = assistantMessage(ASYNC_PAYLOAD)
  const first = {
    ...base,
    id: 'assistant-first',
    turnId: 'turn-1',
    blocks: base.blocks?.map(block => ({ ...block, createdAt: 1_000 })),
  }
  const second = {
    ...base,
    id: 'assistant-second',
    turnId: 'turn-1',
    blocks: assistantMessage({ ...ASYNC_PAYLOAD, interactionScope: 'other' }).blocks,
  }
  const reply = {
    ...linkedReply('Reading'),
    createdAt: '1970-01-01T00:00:02.000Z',
    turnId: 'turn-1',
    runtimeGuidance: true,
  }
  const messages = [first, second, reply]

  const resolved = resolveAsyncRequestUserInputAnswers(messages)
  expect(resolved[0].blocks?.[0].status).toBe('done')
  expect(resolved[1].blocks?.[0].status).toBe('pending')
})

test('attributes a combined reply across turns with block timing', () => {
  const firstPayload: RequestUserInputPayload = {
    ...ASYNC_PAYLOAD,
    questions: [{ id: 'q1', question: 'Audience?' }],
  }
  const secondPayload: RequestUserInputPayload = {
    ...ASYNC_PAYLOAD,
    itemId: 'second',
    questions: [
      { id: 'q2', question: 'Format?' },
      { id: 'q3', question: 'Delivery?' },
    ],
  }
  const first = {
    ...assistantMessage(firstPayload),
    turnId: 'turn-1',
    blocks: assistantMessage(firstPayload).blocks?.map(block => ({
      ...block,
      createdAt: 1_000,
    })),
  }
  const second = {
    ...assistantMessage(secondPayload),
    id: 'assistant-2',
    turnId: 'turn-2',
    blocks: assistantMessage(secondPayload).blocks?.map(block => ({
      ...block,
      id: 'second-block',
      createdAt: 2_000,
    })),
  }
  const reply = {
    ...userMessage('STAFF\nPDF\nTomorrow'),
    questionReplies: asyncQuestionReplies({
      delivery: 'async',
      itemId: 'call-question',
      questionTargets: {
        q2: { questionItemId: 'second', questionId: 'q2' },
        q3: { questionItemId: 'second', questionId: 'q3' },
      },
      answers: {
        q1: { answers: ['STAFF'] },
        q2: { answers: ['PDF'] },
        q3: { answers: ['Tomorrow'] },
      },
    }),
    createdAt: '1970-01-01T00:00:03.000Z',
    turnId: 'turn-3',
  }

  expect(resolveAsyncRequestUserInputReplies([first, second, reply]).get(reply.id)).toEqual([
    { question: 'Audience?', answer: 'STAFF' },
    { question: 'Format?', answer: 'PDF' },
    { question: 'Delivery?', answer: 'Tomorrow' },
  ])
})

describe('async reply client identity', () => {
  test('rejects the optimistic turn prompt without a turn id', () => {
    const question = {
      ...assistantMessage(ASYNC_PAYLOAD),
      turnId: 'turn-1',
      runtimeClientUserMessageId: 'queued-prompt',
    }
    const prompt = { ...userMessage('Start the review'), id: 'queued-prompt' }
    const messages = [question, prompt]

    expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
    expect(resolveAsyncRequestUserInputReplies(messages).size).toBe(0)
  })

  test('rejects same-turn guidance that predates the question', () => {
    const baseQuestion = assistantMessage(ASYNC_PAYLOAD)
    const question = {
      ...baseQuestion,
      createdAt: '2026-09-29T03:05:02.000Z',
      turnId: 'turn-1',
      blocks: baseQuestion.blocks?.map(block => ({
        ...block,
        createdAt: Date.parse('2026-09-29T03:05:02.000Z'),
      })),
    }
    const guidance = {
      ...userMessage('Start this turn'),
      createdAt: '2026-09-29T03:05:01.000Z',
      turnId: 'turn-1',
      runtimeGuidance: true,
    }
    const messages = [question, guidance]

    expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
  })

  test('settles a linked reply without turn identity', () => {
    const question = {
      ...assistantMessage(ASYNC_PAYLOAD),
      turnId: 'turn-1',
      runtimeClientUserMessageId: 'queued-prompt',
    }
    const reply = linkedReply('Reading')
    const resolved = resolveAsyncRequestUserInputAnswers([question, reply])
    const block = resolved[0].blocks?.[0]

    expect(block?.status).toBe('done')
    expect(block && 'renderPayload' in block && block.renderPayload).toMatchObject({
      response: { answers: { question_1: { answers: ['Reading'] } } },
    })
  })

  test.each([
    'connection_work',
    'connection_event',
    'stand_in_activity',
    'wework_control',
    'supervisor',
  ] as const)(
    'does not treat automated %s messages as human replies to async questions',
    source => {
      const question = {
        ...assistantMessage(ASYNC_PAYLOAD),
        turnId: 'turn-1',
      }
      const automatedFollowUp = {
        ...linkedReply('Unrelated incoming source event'),
        id: `auto-${source}`,
        turnId: 'turn-1',
        runtimeGuidance: true,
        source: { source },
      }
      const messages = [question, automatedFollowUp]

      expect(resolveAsyncRequestUserInputAnswers(messages)).toBe(messages)
      expect(resolveAsyncRequestUserInputReplies(messages).size).toBe(0)

      const humanReply = {
        ...linkedReply('Proceed with option A'),
        id: 'human-reply',
        turnId: 'turn-2',
      }
      const resolved = resolveAsyncRequestUserInputAnswers([...messages, humanReply])
      const block = resolved[0].blocks?.[0]
      expect(block?.status).toBe('done')
      expect(block && 'renderPayload' in block && block.renderPayload).toMatchObject({
        response: {
          answers: { question_1: { answers: ['Proceed with option A'] } },
        },
      })
    }
  )
})
