// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { SubscriptionBindingUpdatePayload } from '@/types/subscription'

export function shouldShowPrivateBindingSuccessToast(
  payload: SubscriptionBindingUpdatePayload,
  wasWaiting: boolean
): boolean {
  return Boolean(wasWaiting && payload.completed && payload.private_bound && !payload.group_bound)
}

export function isSubscriptionEventForForm(
  eventSubscriptionId: number | null | undefined,
  formSubscriptionId: number | null | undefined
): boolean {
  return (eventSubscriptionId ?? undefined) === (formSubscriptionId ?? undefined)
}

export function bindingScopeForChannel(
  scopes: Map<number, number | null>,
  channelId: number,
  activeSubscriptionId?: number
): number | null | undefined {
  return scopes.has(channelId) ? scopes.get(channelId) : activeSubscriptionId
}

export type BindingEventDisposition = 'apply' | 'buffer' | 'reject'

export function bindingEventDisposition(
  eventSessionId: string | undefined,
  expectedSessionId: string | undefined,
  startPending: boolean
): BindingEventDisposition {
  if (expectedSessionId) {
    return eventSessionId === expectedSessionId ? 'apply' : 'reject'
  }
  if (startPending && eventSessionId) {
    return 'buffer'
  }
  return 'reject'
}

export function shouldApplyBindingCancellation(
  currentToken: symbol | undefined,
  operationToken: symbol | undefined,
  applied: boolean | undefined
): boolean {
  if (applied === false) return false
  if (operationToken === undefined) return currentToken === undefined
  return currentToken === operationToken
}

export async function waitForPendingBindingOperations(
  operations: Set<Promise<unknown>>
): Promise<boolean> {
  const results = await Promise.allSettled([...operations])
  return results.every(result => result.status === 'fulfilled')
}
