// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'

import { NotificationSection } from '@/features/feed/components/subscription-form/NotificationSection'
import { deferred } from '@/test/deferred'
import {
  mergeBindingNotificationSettingsSnapshot,
  type LocalNotificationSettings,
} from '@/features/feed/components/subscription-form/binding-feedback'
import type {
  NotificationChannelBindingConfig,
  NotificationChannelInfo,
  NotificationLevel,
  NotificationWebhook,
} from '@/types/subscription'

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}))

jest.mock('@/lib/runtime-config', () => ({
  DEFAULT_BIND_GROUP_STEPS: JSON.stringify({
    variables: {},
    steps: [{ title: 'Add bot' }, { title: 'Start binding' }, { title: '@ bot in group' }],
  }),
  fetchRuntimeConfig: jest.fn().mockResolvedValue({}),
}))

function dingtalkChannel(is_bound = true): NotificationChannelInfo {
  return { id: 410, name: '钉钉', channel_type: 'dingtalk', is_bound }
}

function groupBinding(
  overrides: Partial<NotificationChannelBindingConfig> = {}
): NotificationChannelBindingConfig {
  return {
    channel_id: 410,
    bind_private: true,
    bind_group: true,
    group_conversation_id: 'group-123',
    group_name: '测试机器人',
    ...overrides,
  }
}

interface HarnessProps {
  outputId?: string
  children?: (
    local: LocalNotificationSettings,
    setConfigs: React.Dispatch<React.SetStateAction<NotificationChannelBindingConfig[]>>
  ) => React.ReactNode
  availableChannels?: NotificationChannelInfo[]
  onStartBinding?: (channelId: number, bindPrivate: boolean, bindGroup: boolean) => Promise<void>
  onCancelBinding?: (channelId: number, clearGroupBinding?: boolean) => Promise<boolean>
  initialBindingConfigs?: NotificationChannelBindingConfig[]
}

function NotificationSectionHarness({
  outputId = 'binding-configs',
  children,
  availableChannels = [dingtalkChannel()],
  onStartBinding = jest.fn().mockResolvedValue(undefined),
  onCancelBinding = jest.fn().mockResolvedValue(undefined),
  initialBindingConfigs,
}: HarnessProps) {
  const [devNotificationLevel, setDevNotificationLevel] = useState<NotificationLevel>('notify')
  const [devNotificationChannels, setDevNotificationChannels] = useState<number[]>([410])
  const [notificationWebhooks, setNotificationWebhooks] = useState<NotificationWebhook[]>([])
  const [channelBindingConfigs, setChannelBindingConfigs] = useState<
    NotificationChannelBindingConfig[]
  >(
    initialBindingConfigs ?? [
      {
        channel_id: 410,
        bind_private: false,
        bind_group: false,
      },
    ]
  )

  return (
    <>
      <NotificationSection
        devNotificationLevel={devNotificationLevel}
        setDevNotificationLevel={setDevNotificationLevel}
        devNotificationChannels={devNotificationChannels}
        setDevNotificationChannels={setDevNotificationChannels}
        devAvailableChannels={availableChannels}
        devSettingsLoading={false}
        notificationWebhooks={notificationWebhooks}
        setNotificationWebhooks={setNotificationWebhooks}
        channelBindingConfigs={channelBindingConfigs}
        setChannelBindingConfigs={setChannelBindingConfigs}
        onStartBinding={onStartBinding}
        onCancelBinding={onCancelBinding}
        bindingWaitingState={{}}
      />
      {children?.(
        {
          notification_level: devNotificationLevel,
          notification_channel_ids: devNotificationChannels,
          channel_binding_configs: channelBindingConfigs,
        },
        setChannelBindingConfigs
      )}
      <output data-testid={outputId}>{JSON.stringify(channelBindingConfigs)}</output>
    </>
  )
}

describe('NotificationSection private binding dialog', () => {
  test('shows level helper text and switches it when notification level changes', async () => {
    const user = userEvent.setup()

    render(<NotificationSectionHarness />)

    expect(screen.getByText('通过 Messager 渠道发送通知')).toBeInTheDocument()

    await user.click(screen.getByRole('radio', { name: '默认' }))

    expect(screen.getByText('在动态时间线中显示')).toBeInTheDocument()
  })

  test('renders dingtalk channel configuration as a visible panel instead of hidden options', () => {
    render(<NotificationSectionHarness />)

    expect(screen.getByText('钉钉通知配置')).toBeInTheDocument()
    expect(screen.queryByText('隐藏选项')).not.toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '未启用私聊' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '未启用群聊' })).toBeInTheDocument()
    expect(screen.getByText('已绑定至：当前私聊会话')).toBeInTheDocument()
  })

  test('updates delivery titles dynamically and keeps title stronger than binding status', async () => {
    const user = userEvent.setup()

    render(<NotificationSectionHarness />)

    const privateTitle = screen.getByTestId('private-delivery-title-410')
    const privateStatus = screen.getByTestId('private-delivery-status-410')

    expect(privateTitle).toHaveTextContent('未启用私聊')
    expect(privateTitle.className).toContain('text-base')
    expect(privateStatus.className).toContain('text-sm')

    await user.click(screen.getByRole('switch', { name: '未启用私聊' }))

    expect(screen.getByTestId('private-delivery-title-410')).toHaveTextContent('已启用私聊')
  })

  test('shows real-time private binding success after the channel becomes bound', async () => {
    const user = userEvent.setup()
    const onStartBinding = jest.fn().mockResolvedValue(undefined)
    const onCancelBinding = jest.fn().mockResolvedValue(undefined)
    const initialChannels: NotificationChannelInfo[] = [dingtalkChannel(false)]

    const { rerender } = render(
      <NotificationSectionHarness
        availableChannels={initialChannels}
        onStartBinding={onStartBinding}
        onCancelBinding={onCancelBinding}
      />
    )

    await user.click(screen.getByRole('switch', { name: '未启用私聊' }))
    await user.click(screen.getByTestId('private-binding-start-button'))

    await waitFor(() => {
      expect(onStartBinding).toHaveBeenCalledWith(410, true, false)
    })
    expect(screen.getByText('正在等待绑定...')).toBeInTheDocument()

    rerender(
      <NotificationSectionHarness
        availableChannels={[
          {
            ...initialChannels[0],
            is_bound: true,
          },
        ]}
        onStartBinding={onStartBinding}
        onCancelBinding={onCancelBinding}
      />
    )

    expect(await screen.findByText('绑定成功')).toBeInTheDocument()
  })

  test('keeps an existing group binding when rebinding private chat', async () => {
    const user = userEvent.setup()
    const onStartBinding = jest.fn().mockResolvedValue(undefined)

    render(
      <NotificationSectionHarness
        availableChannels={[dingtalkChannel(false)]}
        onStartBinding={onStartBinding}
        initialBindingConfigs={[groupBinding({ bind_private: false })]}
      />
    )

    await user.click(screen.getByRole('switch', { name: '未启用私聊' }))
    await user.click(screen.getByTestId('private-binding-start-button'))

    await waitFor(() => {
      expect(onStartBinding).toHaveBeenCalledWith(410, true, false)
    })
  })

  test('stops waiting and allows retry when starting the binding fails', async () => {
    const user = userEvent.setup()
    const onStartBinding = jest.fn().mockRejectedValue(new Error('binding start failed'))
    const onCancelBinding = jest.fn().mockResolvedValue(undefined)

    jest.spyOn(console, 'error').mockImplementation(() => undefined)

    render(
      <NotificationSectionHarness
        availableChannels={[dingtalkChannel(false)]}
        onStartBinding={onStartBinding}
        onCancelBinding={onCancelBinding}
      />
    )

    await user.click(screen.getByRole('switch', { name: '未启用私聊' }))
    await user.click(screen.getByTestId('private-binding-start-button'))

    await waitFor(() => {
      expect(onStartBinding).toHaveBeenCalledWith(410, true, false)
    })
    expect(screen.queryByText('正在等待绑定...')).not.toBeInTheDocument()
    expect(screen.getByTestId('private-binding-start-button')).toBeEnabled()
  })

  test('reuses existing group binding without opening the group binding dialog', async () => {
    const user = userEvent.setup()
    const onStartBinding = jest.fn().mockResolvedValue(undefined)
    const onCancelBinding = jest.fn().mockResolvedValue(undefined)

    render(
      <NotificationSectionHarness
        onStartBinding={onStartBinding}
        onCancelBinding={onCancelBinding}
        initialBindingConfigs={[groupBinding({ bind_group: false })]}
      />
    )

    await user.click(screen.getByRole('switch', { name: '未启用群聊' }))

    expect(screen.queryByTestId('group-binding-start-button')).not.toBeInTheDocument()
    expect(screen.getByText('已绑定至：测试机器人')).toBeInTheDocument()
    expect(screen.getByTestId('group-delivery-title-410')).toHaveTextContent('已启用群聊')
  })

  test('shows existing group binding even when group sending is disabled', () => {
    render(
      <NotificationSectionHarness initialBindingConfigs={[groupBinding({ bind_group: false })]} />
    )

    expect(screen.getByText('已绑定至：测试机器人')).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: '未启用群聊' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByTestId('group-delivery-title-410')).toHaveTextContent('未启用群聊')
  })

  test('shows group control instructions without a static mention list', () => {
    render(<NotificationSectionHarness initialBindingConfigs={[groupBinding()]} />)

    const help = screen.getByTestId('group-control-help-410')
    expect(help).toHaveTextContent('群聊通知控制')
    expect(help).toHaveTextContent('【静默】')
    expect(help).toHaveTextContent('@指定用户')
    expect(help).toHaveTextContent('【@列表:1234,1235】')
    expect(help).toHaveTextContent('发送前会自动清理')
    expect(screen.queryByTestId('group-mention-users-410')).not.toBeInTheDocument()
  })

  test('preserves the persisted group when cancelling a waiting group dialog', async () => {
    const user = userEvent.setup()
    const onCancelBinding = jest.fn().mockResolvedValue(undefined)

    render(<NotificationSectionHarness onCancelBinding={onCancelBinding} />)

    await user.click(screen.getByRole('switch', { name: '未启用群聊' }))
    await user.click(screen.getByTestId('group-binding-start-button'))
    expect(screen.getByText('正在等待群聊消息...')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'common:actions.cancel' }))

    await waitFor(() => {
      expect(onCancelBinding).toHaveBeenCalledWith(410, false)
    })
  })

  test('clears group binding when group delivery is disabled', async () => {
    const user = userEvent.setup()
    const onCancelBinding = jest.fn().mockResolvedValue(undefined)

    render(
      <NotificationSectionHarness
        onCancelBinding={onCancelBinding}
        initialBindingConfigs={[groupBinding()]}
      />
    )

    await user.click(screen.getByRole('switch', { name: '已启用群聊' }))
    await waitFor(() => {
      expect(onCancelBinding).toHaveBeenCalledWith(410, true)
    })

    const configs = JSON.parse(screen.getByTestId('binding-configs').textContent || '[]')
    expect(configs[0]).toMatchObject({ bind_group: false })
    expect(configs[0].group_conversation_id).toBeUndefined()
    expect(configs[0]).not.toHaveProperty('group_mention_user_ids')
  })

  test('preserves a new confirmation that arrives while rebind start is pending', async () => {
    const user = userEvent.setup()
    const start = deferred<void>()
    const onStartBinding = jest.fn(() => start.promise)
    render(
      <NotificationSectionHarness
        onStartBinding={onStartBinding}
        outputId="race-binding-configs"
        initialBindingConfigs={[
          groupBinding({ group_conversation_id: 'old-group', group_name: 'Old Group' }),
        ]}
      >
        {(_, setChannelBindingConfigs) => (
          <button
            type="button"
            onClick={() =>
              setChannelBindingConfigs(current =>
                current.map(config =>
                  config.channel_id === 410
                    ? {
                        ...config,
                        group_conversation_id: 'new-group',
                        group_name: 'New Group',
                      }
                    : config
                )
              )
            }
          >
            confirm-new-group
          </button>
        )}
      </NotificationSectionHarness>
    )
    await user.click(screen.getByRole('button', { name: '重新绑定' }))
    await waitFor(() => expect(onStartBinding).toHaveBeenCalled())

    await user.click(screen.getByRole('button', { name: 'confirm-new-group' }))
    await act(async () => start.resolve())

    expect(screen.getByText('已绑定至：New Group')).toBeInTheDocument()
    const configs = JSON.parse(screen.getByTestId('race-binding-configs').textContent || '[]')
    expect(configs[0]).toMatchObject({
      group_conversation_id: 'new-group',
      group_name: 'New Group',
    })
  })

  test('keeps local private delivery disabled after a group rebind snapshot', async () => {
    const user = userEvent.setup()
    const baseline = {
      notification_level: 'notify' as const,
      notification_channel_ids: [410],
      channel_binding_configs: [
        groupBinding({ group_conversation_id: 'old-group', group_name: 'Old Group' }),
      ],
      channel_binding_revision: 1,
    }
    const incoming = {
      ...baseline,
      channel_binding_configs: [
        groupBinding({ group_conversation_id: 'new-group', group_name: 'New Group' }),
      ],
      channel_binding_revision: 2,
    }

    render(
      <NotificationSectionHarness
        outputId="merged-binding-configs"
        initialBindingConfigs={baseline.channel_binding_configs}
      >
        {(local, setChannelBindingConfigs) => (
          <button
            type="button"
            onClick={() => {
              const merged = mergeBindingNotificationSettingsSnapshot({
                baseline,
                local,
                incoming,
              })
              if (merged.status === 'applied') {
                setChannelBindingConfigs(merged.snapshot.channel_binding_configs)
              }
            }}
          >
            apply-group-rebind
          </button>
        )}
      </NotificationSectionHarness>
    )
    await user.click(screen.getByRole('switch', { name: '已启用私聊' }))
    await user.click(screen.getByRole('button', { name: 'apply-group-rebind' }))

    const configs = JSON.parse(screen.getByTestId('merged-binding-configs').textContent || '[]')
    expect(configs[0]).toMatchObject({
      bind_private: false,
      bind_group: true,
      group_conversation_id: 'new-group',
      group_name: 'New Group',
    })
  })
})
