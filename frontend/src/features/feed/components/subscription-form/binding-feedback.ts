// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { ApiError } from '@/apis/client'
import type {
  NotificationChannelBindingConfig,
  NotificationLevel,
  SubscriptionBindingUpdatePayload,
} from '@/types/subscription'

export interface NotificationSettingsSnapshotInput {
  notification_level?: NotificationLevel
  notification_channel_ids?: number[]
  channel_binding_configs?: NotificationChannelBindingConfig[]
  channel_binding_revision?: number
}

export interface NotificationSettingsSnapshot {
  notification_level: NotificationLevel
  notification_channel_ids: number[]
  channel_binding_configs: NotificationChannelBindingConfig[]
  channel_binding_revision: number
}

export interface LocalNotificationSettings {
  notification_level: NotificationLevel
  notification_channel_ids: number[]
  channel_binding_configs?: NotificationChannelBindingConfig[]
}

function equalNotificationChannelIds(left: number[], right: number[]): boolean {
  const leftSet = new Set(left)
  const rightSet = new Set(right)
  if (leftSet.size !== rightSet.size) return false
  for (const channelId of leftSet) {
    if (!rightSet.has(channelId)) return false
  }
  return true
}

export function selectLatestNotificationSettingsSnapshot(
  currentRevision: number | undefined,
  incoming: NotificationSettingsSnapshotInput
): NotificationSettingsSnapshot | null {
  if (
    !incoming.notification_level ||
    !Array.isArray(incoming.notification_channel_ids) ||
    !Array.isArray(incoming.channel_binding_configs) ||
    incoming.channel_binding_revision === undefined
  ) {
    return null
  }
  if (currentRevision !== undefined && incoming.channel_binding_revision < currentRevision) {
    return null
  }
  return {
    notification_level: incoming.notification_level,
    notification_channel_ids: [...incoming.notification_channel_ids],
    channel_binding_configs: [...incoming.channel_binding_configs],
    channel_binding_revision: incoming.channel_binding_revision,
  }
}

export type NotificationSettingsMergeResult =
  | { status: 'applied'; snapshot: NotificationSettingsSnapshot }
  | { status: 'conflict' }

export function mergeBindingNotificationSettingsSnapshot(options: {
  baseline: NotificationSettingsSnapshot | null
  local: LocalNotificationSettings
  incoming: NotificationSettingsSnapshot
}): NotificationSettingsMergeResult {
  if (!options.baseline) {
    return { status: 'applied', snapshot: options.incoming }
  }

  const localLevelChanged = options.local.notification_level !== options.baseline.notification_level
  const incomingLevelChanged =
    options.incoming.notification_level !== options.baseline.notification_level
  if (
    localLevelChanged &&
    incomingLevelChanged &&
    options.local.notification_level !== options.incoming.notification_level
  ) {
    return { status: 'conflict' }
  }

  const localChannelsChanged = !equalNotificationChannelIds(
    options.local.notification_channel_ids,
    options.baseline.notification_channel_ids
  )
  const incomingChannelsChanged = !equalNotificationChannelIds(
    options.incoming.notification_channel_ids,
    options.baseline.notification_channel_ids
  )
  if (
    localChannelsChanged &&
    incomingChannelsChanged &&
    !equalNotificationChannelIds(
      options.local.notification_channel_ids,
      options.incoming.notification_channel_ids
    )
  ) {
    return { status: 'conflict' }
  }

  const baselineBindings = new Map(
    (options.baseline.channel_binding_configs ?? []).map(config => [config.channel_id, config])
  )
  const localBindings = new Map(
    (options.local.channel_binding_configs ?? []).map(config => [config.channel_id, config])
  )
  const mergedBindings: NotificationChannelBindingConfig[] = []
  const incomingChannelIds = new Set<number>()

  for (const incomingBinding of options.incoming.channel_binding_configs) {
    const channelId = incomingBinding.channel_id
    incomingChannelIds.add(channelId)
    const baselineBinding = baselineBindings.get(channelId)
    const localBinding = localBindings.get(channelId)
    const baselinePrivate = baselineBinding?.bind_private ?? false
    const localPrivateChanged = Boolean(
      localBinding && localBinding.bind_private !== baselinePrivate
    )
    const incomingPrivateChanged = incomingBinding.bind_private !== baselinePrivate

    if (
      localPrivateChanged &&
      incomingPrivateChanged &&
      localBinding!.bind_private !== incomingBinding!.bind_private
    ) {
      return { status: 'conflict' }
    }
    mergedBindings.push({
      ...incomingBinding,
      bind_private: localPrivateChanged ? localBinding!.bind_private : incomingBinding.bind_private,
    })
  }

  for (const channelId of options.local.notification_channel_ids) {
    if (incomingChannelIds.has(channelId)) continue
    const localBinding = localBindings.get(channelId)
    if (!localBinding) continue

    const baselineBinding = baselineBindings.get(channelId)
    if (!baselineBinding) {
      mergedBindings.push(localBinding)
      continue
    }
    if (localBinding.bind_private !== baselineBinding.bind_private) {
      mergedBindings.push({
        channel_id: channelId,
        bind_private: localBinding.bind_private,
        bind_group: false,
      })
    }
  }

  return {
    status: 'applied',
    snapshot: {
      notification_level: localLevelChanged
        ? options.local.notification_level
        : options.incoming.notification_level,
      notification_channel_ids:
        localChannelsChanged && !incomingChannelsChanged
          ? [...options.local.notification_channel_ids]
          : [...options.incoming.notification_channel_ids],
      channel_binding_configs: mergedBindings,
      channel_binding_revision: options.incoming.channel_binding_revision,
    },
  }
}

export function shouldBlockDeveloperSettingsSave(options: {
  notificationSettingsRequired: boolean
  hasPersistedSubscription: boolean
  snapshotLoaded: boolean
}): boolean {
  return (
    options.notificationSettingsRequired &&
    options.hasPersistedSubscription &&
    !options.snapshotLoaded
  )
}

export function getChannelBindingConflictSnapshot(
  error: unknown
): NotificationSettingsSnapshotInput | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const detail =
    error.detail && typeof error.detail === 'object'
      ? (error.detail as Record<string, unknown>)
      : undefined
  return {
    notification_level:
      detail?.notification_level === 'silent' ||
      detail?.notification_level === 'default' ||
      detail?.notification_level === 'notify'
        ? detail.notification_level
        : undefined,
    notification_channel_ids: Array.isArray(detail?.notification_channel_ids)
      ? detail.notification_channel_ids.filter(
          (channelId): channelId is number => typeof channelId === 'number'
        )
      : undefined,
    channel_binding_configs: Array.isArray(detail?.channel_binding_configs)
      ? (detail.channel_binding_configs as NotificationChannelBindingConfig[])
      : undefined,
    channel_binding_revision:
      typeof detail?.channel_binding_revision === 'number'
        ? detail.channel_binding_revision
        : undefined,
  }
}

export interface NotificationSettingsConflictSnapshot {
  notification_level: NotificationLevel
  notification_channel_ids: number[]
  notification_settings_revision: number
}

export function getNotificationSettingsConflictSnapshot(
  error: unknown
): NotificationSettingsConflictSnapshot | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const detail =
    error.detail && typeof error.detail === 'object'
      ? (error.detail as Record<string, unknown>)
      : undefined
  if (
    (detail?.notification_level !== 'silent' &&
      detail?.notification_level !== 'default' &&
      detail?.notification_level !== 'notify') ||
    !Array.isArray(detail?.notification_channel_ids) ||
    typeof detail?.notification_settings_revision !== 'number'
  ) {
    return null
  }
  return {
    notification_level: detail.notification_level,
    notification_channel_ids: detail.notification_channel_ids.filter(
      (channelId): channelId is number => typeof channelId === 'number'
    ),
    notification_settings_revision: detail.notification_settings_revision,
  }
}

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

export function isCurrentBindingOperation(
  currentToken: symbol | undefined,
  operationToken: symbol | undefined
): boolean {
  if (operationToken === undefined) return currentToken === undefined
  return currentToken === operationToken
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
  applied: boolean | undefined,
  clearGroupBinding = false,
  hasPersistedSubscription = true
): boolean {
  if (!isCurrentBindingOperation(currentToken, operationToken)) return false
  if (!clearGroupBinding) return applied !== false
  return !hasPersistedSubscription || applied !== false
}

export async function waitForPendingBindingOperations(
  operations: Set<Promise<unknown>>
): Promise<boolean> {
  const results = await Promise.allSettled([...operations])
  return results.every(result => result.status === 'fulfilled')
}
