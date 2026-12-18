// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  getChannelBindingConflictSnapshot,
  bindingEventDisposition,
  bindingScopeForChannel,
  isCurrentBindingOperation,
  isSubscriptionEventForForm,
  mergeBindingNotificationSettingsSnapshot,
  selectLatestNotificationSettingsSnapshot,
  shouldApplyBindingCancellation,
  shouldBlockDeveloperSettingsSave,
  shouldShowPrivateBindingSuccessToast,
  waitForPendingBindingOperations,
} from '@/features/feed/components/subscription-form/binding-feedback'
import { ApiError } from '@/apis/client'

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
    expect(shouldApplyBindingCancellation(operationToken, operationToken, false, true, true)).toBe(
      false
    )
  })

  test('ignores a stale operation response before adopting its snapshot', () => {
    const currentToken = Symbol('current')
    const staleToken = Symbol('stale')

    expect(isCurrentBindingOperation(currentToken, currentToken)).toBe(true)
    expect(isCurrentBindingOperation(currentToken, staleToken)).toBe(false)
    expect(isCurrentBindingOperation(undefined, staleToken)).toBe(false)
  })

  test('allows local cleanup for a new unsaved subscription', () => {
    const operationToken = Symbol('operation')
    const replacementToken = Symbol('replacement')

    expect(shouldApplyBindingCancellation(operationToken, operationToken, false, true, false)).toBe(
      true
    )
    expect(
      shouldApplyBindingCancellation(replacementToken, operationToken, true, true, false)
    ).toBe(false)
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

describe('getChannelBindingConflictSnapshot', () => {
  test('extracts the latest binding state from a 409 conflict', () => {
    const detail = {
      message: 'Notification binding settings changed',
      notification_level: 'default',
      notification_channel_ids: [410, 420],
      channel_binding_revision: 7,
      channel_binding_configs: [
        {
          channel_id: 410,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'latest-group',
          group_name: 'Latest Group',
        },
      ],
    }

    expect(
      getChannelBindingConflictSnapshot(new ApiError('conflict', 409, undefined, detail))
    ).toEqual({
      notification_level: 'default',
      notification_channel_ids: [410, 420],
      channel_binding_configs: detail.channel_binding_configs,
      channel_binding_revision: 7,
    })
  })

  test('ignores non-conflict errors', () => {
    expect(getChannelBindingConflictSnapshot(new ApiError('failed', 500))).toBeNull()
  })
})

describe('atomic notification settings snapshots', () => {
  const baseline = {
    notification_level: 'notify' as const,
    notification_channel_ids: [410],
    channel_binding_configs: [{ channel_id: 410, bind_private: true, bind_group: false }],
    channel_binding_revision: 4,
  }

  test('applies level, channels, configs, and revision as one snapshot', () => {
    const incoming = {
      notification_level: 'default' as const,
      notification_channel_ids: [410, 420],
      channel_binding_configs: [
        { channel_id: 410, bind_private: true, bind_group: true, group_name: 'Group A' },
        { channel_id: 420, bind_private: false, bind_group: true, group_name: 'Group Y' },
      ],
      channel_binding_revision: 5,
    }

    expect(selectLatestNotificationSettingsSnapshot(4, incoming)).toEqual(incoming)
    expect(
      selectLatestNotificationSettingsSnapshot(4, {
        ...incoming,
        notification_channel_ids: undefined,
      })
    ).toBeNull()
  })

  test('ignores an older revision instead of partially replacing the full snapshot', () => {
    expect(selectLatestNotificationSettingsSnapshot(7, baseline)).toBeNull()
  })

  test('adopts Y after A gets a 409 so its retry cannot restore the old channel list', () => {
    const serverAfterB = {
      ...baseline,
      notification_channel_ids: [410, 420],
      channel_binding_revision: 5,
    }
    const conflict = getChannelBindingConflictSnapshot(
      new ApiError('conflict', 409, undefined, serverAfterB)
    )
    const adopted = selectLatestNotificationSettingsSnapshot(4, conflict ?? {})
    const retry = selectLatestNotificationSettingsSnapshot(5, adopted ?? {})

    expect(adopted?.notification_channel_ids).toEqual([410, 420])
    expect(retry?.notification_channel_ids).toEqual([410, 420])
    expect(retry?.channel_binding_revision).toBe(5)
  })

  test('binding events adopt incoming values when local settings are unchanged', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      notification_level: 'default',
      notification_channel_ids: [410, 430],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: { notification_level: 'notify', notification_channel_ids: [410] },
      incoming: incoming!,
    })

    expect(merged).toEqual({ status: 'applied', snapshot: incoming })
  })

  test('binding events preserve local edits when the incoming field is unchanged', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      notification_level: 'notify',
      notification_channel_ids: [410, 430],
      channel_binding_configs: baseline.channel_binding_configs,
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: { notification_level: 'silent', notification_channel_ids: [410] },
      incoming: incoming!,
    })

    expect(merged).toEqual({
      status: 'applied',
      snapshot: {
        notification_level: 'silent',
        notification_channel_ids: [410, 430],
        channel_binding_configs: baseline.channel_binding_configs,
        channel_binding_revision: 5,
      },
    })
  })

  test('binding events accept matching concurrent changes', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      notification_level: 'default',
      notification_channel_ids: [410, 420],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: { notification_level: 'default', notification_channel_ids: [420, 410] },
      incoming: incoming!,
    })

    expect(merged).toEqual({ status: 'applied', snapshot: incoming })
  })

  test('binding events reject conflicting changes to the same level', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      notification_level: 'default',
      channel_binding_revision: 5,
    })

    expect(
      mergeBindingNotificationSettingsSnapshot({
        baseline,
        local: { notification_level: 'silent', notification_channel_ids: [410] },
        incoming: incoming!,
      })
    ).toEqual({ status: 'conflict' })
  })

  test('binding events reject conflicting changes to the same channel set', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      notification_channel_ids: [410, 430],
      channel_binding_revision: 5,
    })

    expect(
      mergeBindingNotificationSettingsSnapshot({
        baseline,
        local: { notification_level: 'notify', notification_channel_ids: [410, 420] },
        incoming: incoming!,
      })
    ).toEqual({ status: 'conflict' })
  })

  test('binding events preserve a local bind_private change and adopt new group metadata', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      channel_binding_configs: [
        {
          channel_id: 410,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'new-group',
          group_name: 'New Group',
        },
      ],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [410],
        channel_binding_configs: [
          {
            channel_id: 410,
            bind_private: false,
            bind_group: false,
          },
        ],
      },
      incoming: incoming!,
    })

    expect(merged).toMatchObject({
      status: 'applied',
      snapshot: {
        channel_binding_configs: [
          {
            channel_id: 410,
            bind_private: false,
            bind_group: true,
            group_conversation_id: 'new-group',
            group_name: 'New Group',
          },
        ],
        channel_binding_revision: 5,
      },
    })
  })

  test('binding events accept concurrent bind_private changes with the same result', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      channel_binding_configs: [
        { channel_id: 410, bind_private: false, bind_group: true, group_name: 'New Group' },
      ],
      channel_binding_revision: 5,
    })

    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [410],
        channel_binding_configs: [{ channel_id: 410, bind_private: false, bind_group: false }],
      },
      incoming: incoming!,
    })

    expect(merged).toMatchObject({
      status: 'applied',
      snapshot: {
        channel_binding_configs: [
          {
            channel_id: 410,
            bind_private: false,
            bind_group: true,
            group_name: 'New Group',
          },
        ],
        channel_binding_revision: 5,
      },
    })
  })

  test('binding configs keep incoming order and append local-only selected channels in local order', () => {
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...baseline,
      channel_binding_configs: [
        { channel_id: 420, bind_private: true, bind_group: true, group_name: 'Incoming First' },
        { channel_id: 410, bind_private: true, bind_group: false },
      ],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [520, 510],
        channel_binding_configs: [
          { channel_id: 510, bind_private: false, bind_group: false },
          { channel_id: 520, bind_private: false, bind_group: false },
        ],
      },
      incoming: incoming!,
    })

    expect(merged).toMatchObject({
      status: 'applied',
      snapshot: {
        notification_channel_ids: [520, 510],
        channel_binding_configs: [
          { channel_id: 420, group_name: 'Incoming First' },
          { channel_id: 410 },
          { channel_id: 520, bind_private: false },
          { channel_id: 510, bind_private: false },
        ],
      },
    })
  })

  test('does not restore a removed baseline group after another client rebinds B', () => {
    const twoChannelBaseline = {
      ...baseline,
      notification_channel_ids: [410, 420],
      channel_binding_configs: [
        {
          channel_id: 410,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'old-a-group',
          group_name: 'Old A Group',
        },
        {
          channel_id: 420,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'old-b-group',
          group_name: 'Old B Group',
        },
      ],
    }
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...twoChannelBaseline,
      channel_binding_configs: [
        {
          channel_id: 420,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'new-b-group',
          group_name: 'New B Group',
        },
      ],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline: twoChannelBaseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [410, 420],
        channel_binding_configs: twoChannelBaseline.channel_binding_configs,
      },
      incoming: incoming!,
    })

    expect(merged.status).toBe('applied')
    if (merged.status === 'applied') {
      expect(merged.snapshot.channel_binding_configs).toEqual([
        {
          channel_id: 420,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'new-b-group',
          group_name: 'New B Group',
        },
      ])
    }
  })

  test('preserves only a local private preference for a removed baseline group', () => {
    const twoChannelBaseline = {
      ...baseline,
      notification_channel_ids: [410, 420],
      channel_binding_configs: [
        {
          channel_id: 410,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'old-a-group',
          group_name: 'Old A Group',
        },
        { channel_id: 420, bind_private: true, bind_group: false },
      ],
    }
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...twoChannelBaseline,
      channel_binding_configs: [
        {
          channel_id: 420,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'new-b-group',
          group_name: 'New B Group',
        },
      ],
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline: twoChannelBaseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [410, 420],
        channel_binding_configs: [
          {
            channel_id: 410,
            bind_private: false,
            bind_group: true,
            group_conversation_id: 'old-a-group',
            group_name: 'Old A Group',
          },
          { channel_id: 420, bind_private: true, bind_group: false },
        ],
      },
      incoming: incoming!,
    })

    expect(merged.status).toBe('applied')
    if (merged.status === 'applied') {
      expect(merged.snapshot.channel_binding_configs).toEqual([
        {
          channel_id: 420,
          bind_private: true,
          bind_group: true,
          group_conversation_id: 'new-b-group',
          group_name: 'New B Group',
        },
        {
          channel_id: 410,
          bind_private: false,
          bind_group: false,
        },
      ])
    }
  })

  test('binding configs drop baseline channels absent from incoming and local selection', () => {
    const changedBaseline = {
      ...baseline,
      notification_channel_ids: [410, 430],
      channel_binding_configs: [
        ...baseline.channel_binding_configs,
        { channel_id: 430, bind_private: true, bind_group: false },
      ],
    }
    const incoming = selectLatestNotificationSettingsSnapshot(4, {
      ...changedBaseline,
      notification_channel_ids: [410],
      channel_binding_configs: changedBaseline.channel_binding_configs.filter(
        config => config.channel_id === 410
      ),
      channel_binding_revision: 5,
    })
    const merged = mergeBindingNotificationSettingsSnapshot({
      baseline: changedBaseline,
      local: {
        notification_level: 'notify',
        notification_channel_ids: [410],
        channel_binding_configs: changedBaseline.channel_binding_configs,
      },
      incoming: incoming!,
    })

    expect(merged.status).toBe('applied')
    if (merged.status === 'applied') {
      expect(merged.snapshot.channel_binding_configs.map(config => config.channel_id)).toEqual([
        410,
      ])
    }
  })

  test('adopts a rejected stale-session snapshot without clearing its latest group', () => {
    const operationToken = Symbol('operation')

    expect(
      selectLatestNotificationSettingsSnapshot(4, {
        ...baseline,
        channel_binding_revision: 5,
      })
    ).not.toBeNull()
    expect(shouldApplyBindingCancellation(operationToken, operationToken, false, true, true)).toBe(
      false
    )
  })

  test('blocks an existing form save when notification settings failed to load', () => {
    expect(
      shouldBlockDeveloperSettingsSave({
        notificationSettingsRequired: true,
        hasPersistedSubscription: true,
        snapshotLoaded: false,
      })
    ).toBe(true)
    expect(
      shouldBlockDeveloperSettingsSave({
        notificationSettingsRequired: true,
        hasPersistedSubscription: false,
        snapshotLoaded: true,
      })
    ).toBe(false)
    expect(
      shouldBlockDeveloperSettingsSave({
        notificationSettingsRequired: false,
        hasPersistedSubscription: true,
        snapshotLoaded: false,
      })
    ).toBe(false)
  })
})
