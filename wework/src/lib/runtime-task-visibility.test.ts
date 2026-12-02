import { describe, expect, test } from 'vitest'
import {
  isPersonalStandInConversation,
  isStandInConversationInstance,
  isStandInConversationTaskId,
  isStandInMemoryReviewTask,
} from './runtime-task-visibility'

describe('memory review task visibility', () => {
  test('identifies scheduled memory maintenance by its stored origin', () => {
    expect(
      isStandInMemoryReviewTask({
        runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: true } },
      })
    ).toBe(true)
  })

  test.each([
    {},
    { runtimeHandle: { origin: null } },
    { runtimeHandle: { origin: [] } },
    { runtimeHandle: { origin: { type: 'stand_in_schedule', weeklyReview: true } } },
    { runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: false } } },
    { runtimeHandle: { origin: { type: 'stand_in_schedule', memoryReview: 'true' } } },
    { runtimeHandle: { origin: { type: 'stand_in_task', memoryReview: true } } },
  ])('keeps unrelated or incomplete origins visible: %j', task => {
    expect(isStandInMemoryReviewTask(task)).toBe(false)
  })
})

describe('personal stand-in conversation visibility', () => {
  const primary = {
    taskId: 'stand-in-chat-7-primary',
    runtimeHandle: {
      origin: { type: 'stand_in_identity', userId: 7, standInId: null },
    },
  }

  test('identifies the canonical primary conversation from its saved identity', () => {
    expect(isPersonalStandInConversation(primary)).toBe(true)
    expect(
      isPersonalStandInConversation({
        taskId: 'stand-in-chat-0-primary',
        runtimeHandle: { origin: { type: 'stand_in_identity', userId: 0 } },
      })
    ).toBe(true)
  })

  test('identifies a direct conversation with a named assistant', () => {
    expect(
      isPersonalStandInConversation({
        taskId: 'stand-in-chat-7-role-review',
        runtimeHandle: { origin: { type: 'stand_in_identity', userId: 7, standInId: 'review' } },
      })
    ).toBe(true)
  })

  test('keeps the homepage context out of ordinary task navigation without hiding unrelated work', () => {
    const home = {
      taskId: 'stand-in-chat-7-primary-collaboration',
      runtimeHandle: {
        origin: { type: 'stand_in_identity', userId: 7, conversationScope: 'collaboration' },
      },
    }
    expect(isPersonalStandInConversation(home)).toBe(true)
    expect(isPersonalStandInConversation({ ...home, runtimeHandle: primary.runtimeHandle })).toBe(
      false
    )
    expect(isPersonalStandInConversation({ ...primary, runtimeHandle: home.runtimeHandle })).toBe(
      false
    )
    expect(
      isPersonalStandInConversation({
        ...home,
        runtimeHandle: { origin: { ...home.runtimeHandle.origin, userId: 8 } },
      })
    ).toBe(false)
  })

  test.each([
    { taskId: 'stand-in-chat-7-primary' },
    { ...primary, taskId: 'different-conversation' },
    { ...primary, runtimeHandle: { origin: { type: 'stand_in_task', userId: 7 } } },
    {
      ...primary,
      runtimeHandle: {
        origin: { type: 'stand_in_identity', userId: 7, standInId: 'default' },
      },
    },
    { ...primary, runtimeHandle: { origin: { type: 'stand_in_identity', userId: 8 } } },
    { ...primary, runtimeHandle: { origin: { type: 'stand_in_identity', userId: '7' } } },
  ])('keeps unrelated and incomplete task identities visible: %j', task => {
    expect(isPersonalStandInConversation(task)).toBe(false)
  })

  test('recognizes rotated stand-in sessions and keeps historical restored sessions visible', () => {
    const rotatedId = `stand-in-chat-7-primary-session-${'a'.repeat(64)}`
    const rotated = {
      taskId: rotatedId,
      runtimeHandle: {
        origin: {
          type: 'stand_in_identity',
          userId: 7,
          standInId: null,
          runtimeTaskId: rotatedId,
          conversationIdentityTaskId: 'stand-in-chat-7-primary',
        },
      },
    }
    expect(isStandInConversationTaskId(rotatedId, 'stand-in-chat-7-primary')).toBe(true)
    expect(
      isStandInConversationTaskId(
        'stand-in-chat-7-primary-session-short',
        'stand-in-chat-7-primary'
      )
    ).toBe(false)
    expect(isStandInConversationInstance(rotated, 'stand-in-chat-7-primary')).toBe(true)
    expect(isPersonalStandInConversation(rotated)).toBe(true)
    expect(
      isPersonalStandInConversation({
        ...primary,
        runtimeHandle: { ...primary.runtimeHandle, standInIdentityHistorical: true },
      })
    ).toBe(false)
  })
})
