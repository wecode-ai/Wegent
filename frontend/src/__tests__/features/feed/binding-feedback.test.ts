// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  bindingScopeForChannel,
  clearGroupTarget,
  disableGroupTarget,
  isSubscriptionEventForForm,
  shouldShowPrivateBindingSuccessToast,
  waitForPendingBindingOperations,
} from '@/features/feed/components/subscription-form/binding-feedback'

describe('shouldShowPrivateBindingSuccessToast', () => {
  test('returns true when private binding completes while waiting', () => {
    expect(
      shouldShowPrivateBindingSuccessToast(
        {
          channel_id: 410,
          private_bound: true,
          group_bound: false,
          completed: true,
          status: 'success',
        },
        true
      )
    ).toBe(true)
  })

  test('returns false when the frontend was not waiting', () => {
    expect(
      shouldShowPrivateBindingSuccessToast(
        {
          channel_id: 410,
          private_bound: true,
          group_bound: false,
          completed: true,
          status: 'success',
        },
        false
      )
    ).toBe(false)
  })

  test('returns false for group-only completion', () => {
    expect(
      shouldShowPrivateBindingSuccessToast(
        {
          channel_id: 410,
          private_bound: false,
          group_bound: true,
          completed: true,
          status: 'success',
        },
        true
      )
    ).toBe(false)
  })
})

describe('isSubscriptionEventForForm', () => {
  test('matches only the exact subscription scope', () => {
    expect(isSubscriptionEventForForm(17, 17)).toBe(true)
    expect(isSubscriptionEventForForm(undefined, 17)).toBe(false)
    expect(isSubscriptionEventForForm(18, 17)).toBe(false)
    expect(isSubscriptionEventForForm(18, undefined)).toBe(false)
    expect(isSubscriptionEventForForm(undefined, undefined)).toBe(true)
    expect(isSubscriptionEventForForm(undefined, null)).toBe(true)
  })
})

describe('group target updates', () => {
  test('keeps a newly confirmed group when a rebind clears the previous target', () => {
    const confirmed = [
      {
        channel_id: 410,
        bind_private: true,
        bind_group: true,
        group_conversation_id: 'new-group',
        group_name: 'New Group',
      },
    ]

    expect(clearGroupTarget(confirmed, 410, 'old-group', true)).toBe(confirmed)
    expect(clearGroupTarget(confirmed, 410, 'new-group', true)[0]).toMatchObject({
      group_conversation_id: undefined,
      group_name: undefined,
    })
  })

  test('disables group delivery and clears its persisted target together', () => {
    const updated = disableGroupTarget(
      [
        {
          channel_id: 410,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'group-123',
          group_name: 'Group',
        },
      ],
      410
    )

    expect(updated[0]).toMatchObject({
      bind_private: true,
      bind_group: false,
      group_conversation_id: undefined,
      group_name: undefined,
    })
  })
})

describe('binding operation coordination', () => {
  test('waits for an in-flight binding operation before allowing save', async () => {
    let resolveOperation: (() => void) | undefined
    const operation = new Promise<void>(resolve => {
      resolveOperation = resolve
    })
    const operations = new Set([operation])
    let settled = false

    const waiting = waitForPendingBindingOperations(operations).then(succeeded => {
      settled = true
      return succeeded
    })

    expect(settled).toBe(false)
    resolveOperation?.()
    await expect(waiting).resolves.toBe(true)
  })

  test('reports a failed binding operation so save can abort', async () => {
    await expect(
      waitForPendingBindingOperations(new Set([Promise.reject(new Error('failed'))]))
    ).resolves.toBe(false)
  })

  test('preserves the event scope used before subscription creation', () => {
    const scopes = new Map<number, number | null>([[410, null]])

    expect(bindingScopeForChannel(scopes, 410, 9001)).toBeNull()
    expect(bindingScopeForChannel(new Map([[410, 9001]]), 410, undefined)).toBe(9001)
  })
})
