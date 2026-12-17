// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  NotificationChannelBindingConfig,
  SubscriptionBindingUpdatePayload,
} from '@/types/subscription'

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

export async function waitForPendingBindingOperations(
  operations: Set<Promise<void>>
): Promise<boolean> {
  const results = await Promise.allSettled([...operations])
  return results.every(result => result.status === 'fulfilled')
}

export function clearGroupTarget(
  configs: NotificationChannelBindingConfig[],
  channelId: number,
  expectedGroupConversationId?: string,
  onlyIfMatches = false
): NotificationChannelBindingConfig[] {
  const existing = configs.find(config => config.channel_id === channelId)
  if (!existing) return configs
  if (onlyIfMatches && existing.group_conversation_id !== expectedGroupConversationId) {
    return configs
  }
  if (existing.group_conversation_id === undefined && existing.group_name === undefined) {
    return configs
  }

  return configs.map(config =>
    config.channel_id === channelId
      ? { ...config, group_conversation_id: undefined, group_name: undefined }
      : config
  )
}

export function disableGroupTarget(
  configs: NotificationChannelBindingConfig[],
  channelId: number
): NotificationChannelBindingConfig[] {
  const existing = configs.find(config => config.channel_id === channelId)
  if (
    existing &&
    !existing.bind_group &&
    existing.group_conversation_id === undefined &&
    existing.group_name === undefined
  ) {
    return configs
  }

  if (!existing) {
    return [...configs, { channel_id: channelId, bind_private: true, bind_group: false }]
  }

  return configs.map(config =>
    config.channel_id === channelId
      ? {
          ...config,
          bind_group: false,
          group_conversation_id: undefined,
          group_name: undefined,
        }
      : config
  )
}
