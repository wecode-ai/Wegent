// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'

import { ApiError } from '@/apis/client'
import { subscriptionApis } from '@/apis/subscription'
import { DeveloperNotificationSettingsDialog } from '@/features/feed/components/DeveloperNotificationSettingsDialog'
import type { DeveloperNotificationSettingsResponse } from '@/types/subscription'

jest.mock('@/hooks/useTranslation', () => {
  const translate = (key: string, fallback?: string | Record<string, unknown>) =>
    typeof fallback === 'string' ? fallback : key
  return { useTranslation: () => ({ t: translate }) }
})

jest.mock('sonner', () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}))

jest.mock('@/apis/subscription', () => ({
  subscriptionApis: {
    getDeveloperNotificationSettings: jest.fn(),
    updateDeveloperNotificationSettings: jest.fn(),
  },
}))

const initialSettings: DeveloperNotificationSettingsResponse = {
  notification_level: 'notify',
  notification_channel_ids: [410],
  available_channels: [
    { id: 410, name: 'Channel A', channel_type: 'dingtalk', is_bound: true },
    { id: 420, name: 'Channel Y', channel_type: 'dingtalk', is_bound: true },
  ],
  channel_binding_configs: [{ channel_id: 410, bind_private: true, bind_group: false }],
  channel_binding_revision: 4,
}

describe('DeveloperNotificationSettingsDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('adopts a 409 snapshot and retries with the newer channel and revision', async () => {
    const user = userEvent.setup()
    const onOpenChange = jest.fn()
    const conflictDetail = {
      message: 'Notification binding settings changed',
      notification_level: 'notify',
      notification_channel_ids: [410, 420],
      channel_binding_configs: [
        { channel_id: 410, bind_private: true, bind_group: false },
        { channel_id: 420, bind_private: true, bind_group: true, group_name: 'Group Y' },
      ],
      channel_binding_revision: 5,
    }
    const savedSettings = {
      ...initialSettings,
      notification_channel_ids: [410, 420],
      channel_binding_configs: conflictDetail.channel_binding_configs,
      channel_binding_revision: 6,
    }
    jest
      .mocked(subscriptionApis.getDeveloperNotificationSettings)
      .mockResolvedValue(initialSettings)
    jest
      .mocked(subscriptionApis.updateDeveloperNotificationSettings)
      .mockRejectedValueOnce(new ApiError('conflict', 409, undefined, conflictDetail))
      .mockResolvedValueOnce(savedSettings)

    render(
      <DeveloperNotificationSettingsDialog
        subscriptionId={17}
        subscriptionName="Subscription A"
        open
        onOpenChange={onOpenChange}
      />
    )

    const saveButton = await screen.findByRole('button', { name: 'common:actions.save' })
    await user.click(saveButton)

    await waitFor(() => {
      expect(subscriptionApis.updateDeveloperNotificationSettings).toHaveBeenCalledTimes(1)
    })
    expect(subscriptionApis.updateDeveloperNotificationSettings).toHaveBeenNthCalledWith(1, 17, {
      notification_level: 'notify',
      notification_channel_ids: [410],
      expected_channel_binding_revision: 4,
    })
    expect(toast.error).toHaveBeenCalledWith('notification_settings.save_failed')
    expect(onOpenChange).not.toHaveBeenCalled()

    await user.click(saveButton)
    await waitFor(() => {
      expect(subscriptionApis.updateDeveloperNotificationSettings).toHaveBeenCalledTimes(2)
    })
    expect(subscriptionApis.updateDeveloperNotificationSettings).toHaveBeenNthCalledWith(2, 17, {
      notification_level: 'notify',
      notification_channel_ids: [410, 420],
      expected_channel_binding_revision: 5,
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
