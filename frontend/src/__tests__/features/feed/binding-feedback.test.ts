// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  bindingEventDisposition,
  bindingScopeForChannel,
  isSubscriptionEventForForm,
  shouldApplyBindingCancellation,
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

describe('binding event generation routing', () => {
  test('buffers a confirmation while start is pending and rejects an older attempt', () => {
    expect(bindingEventDisposition('attempt-a', undefined, true)).toBe('buffer')
    expect(bindingEventDisposition('attempt-a', 'attempt-b', false)).toBe('reject')
    expect(bindingEventDisposition('attempt-b', 'attempt-b', false)).toBe('apply')
    expect(bindingEventDisposition(undefined, 'attempt-b', false)).toBe('reject')
  })

  test('does not apply a superseded or rejected cancellation', () => {
    const operationToken = Symbol('operation')
    const replacementToken = Symbol('replacement')

    expect(shouldApplyBindingCancellation(operationToken, operationToken, true)).toBe(true)
    expect(shouldApplyBindingCancellation(replacementToken, operationToken, true)).toBe(false)
    expect(shouldApplyBindingCancellation(operationToken, operationToken, false)).toBe(false)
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
