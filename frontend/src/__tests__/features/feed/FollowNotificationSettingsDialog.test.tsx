// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { toast } from 'sonner'

import { ApiError } from '@/apis/client'
import { subscriptionApis } from '@/apis/subscription'
import { FollowNotificationSettingsDialog } from '@/features/feed/components/FollowNotificationSettingsDialog'
import type { FollowSettingsResponse } from '@/types/subscription'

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
    getFollowSettings: jest.fn(),
    updateFollowSettings: jest.fn(),
  },
}))

const initialSettings: FollowSettingsResponse = {
  notification_level: 'notify',
  notification_channel_ids: [410],
  notification_channels: [],
  available_channels: [
    { id: 410, name: 'Channel A', channel_type: 'dingtalk', is_bound: true },
    { id: 420, name: 'Channel Y', channel_type: 'dingtalk', is_bound: true },
  ],
  notification_settings_revision: 4,
}

describe('FollowNotificationSettingsDialog', () => {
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
      message: 'Notification settings changed',
      notification_level: 'notify',
      notification_channel_ids: [410, 420],
      notification_settings_revision: 5,
    }
    const savedSettings = {
      ...initialSettings,
      notification_channel_ids: [410, 420],
      notification_settings_revision: 6,
    }
    jest.mocked(subscriptionApis.getFollowSettings).mockResolvedValue(initialSettings)
    jest
      .mocked(subscriptionApis.updateFollowSettings)
      .mockRejectedValueOnce(new ApiError('conflict', 409, undefined, conflictDetail))
      .mockResolvedValueOnce(savedSettings)

    render(
      <FollowNotificationSettingsDialog
        subscriptionId={17}
        subscriptionName="Subscription A"
        open
        onOpenChange={onOpenChange}
      />
    )

    const saveButton = await screen.findByRole('button', { name: 'common:actions.save' })
    await user.click(saveButton)

    await waitFor(() => {
      expect(subscriptionApis.updateFollowSettings).toHaveBeenCalledTimes(1)
    })
    expect(subscriptionApis.updateFollowSettings).toHaveBeenNthCalledWith(1, 17, {
      notification_level: 'notify',
      notification_channel_ids: [410],
      expected_notification_settings_revision: 4,
    })
    expect(toast.error).toHaveBeenCalledWith('notification_settings.save_failed')
    expect(onOpenChange).not.toHaveBeenCalled()

    await user.click(saveButton)
    await waitFor(() => {
      expect(subscriptionApis.updateFollowSettings).toHaveBeenCalledTimes(2)
    })
    expect(subscriptionApis.updateFollowSettings).toHaveBeenNthCalledWith(2, 17, {
      notification_level: 'notify',
      notification_channel_ids: [410, 420],
      expected_notification_settings_revision: 5,
    })
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })
})
