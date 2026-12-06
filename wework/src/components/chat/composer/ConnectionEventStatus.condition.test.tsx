import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { ConnectionEventStatus } from './ConnectionEventStatus'

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

const subscription = {
  subscription_key: 'document',
  source: { name: '发布文档' },
  status: 'armed',
  last_collected_at: Date.parse('2026-11-15T00:00:00Z'),
}

test('reveals both terminal outcomes and the commit scope on demand', () => {
  render(
    <ConnectionEventStatus
      subscriptions={[
        {
          ...subscription,
          match: {
            '/external/payload/headRefOid': 'commit-123',
            $any: [
              { '/external/payload/statusCheckRollup/state': 'SUCCESS' },
              { '/external/payload/statusCheckRollup/state': 'FAILURE' },
            ],
          },
        },
      ]}
    />
  )
  const toggle = screen.getByTestId('connection-event-condition-toggle')
  const condition = screen.getByTestId('connection-event-condition')
  expect(condition).not.toBeVisible()

  fireEvent.click(toggle)
  expect(condition).toBeVisible()
  expect(condition).toHaveTextContent('检查结果: 通过 或 检查结果: 失败')
  expect(condition).toHaveTextContent('提交: commit-123')

  fireEvent.click(toggle)
  expect(condition).not.toBeVisible()
})

test('only offers manual recovery when the runtime has no retry scheduled', async () => {
  const onRefresh = vi.fn().mockRejectedValueOnce(new Error('Device request failed'))
  const failed = { ...subscription, error_code: 'request_timeout' }
  const { rerender } = render(
    <ConnectionEventStatus
      subscriptions={[{ ...failed, retry_pending: true }]}
      onRefresh={onRefresh}
    />
  )
  expect(screen.getByText('workbench.connection_event_sync_retrying')).toBeVisible()
  expect(screen.queryByTestId('connection-event-refresh')).toBeNull()

  rerender(<ConnectionEventStatus subscriptions={[failed]} onRefresh={onRefresh} />)
  fireEvent.click(screen.getByTestId('connection-event-refresh'))
  expect(onRefresh).toHaveBeenCalledWith(subscription.subscription_key)
  expect(await screen.findByText('workbench.connection_event_refresh_failed')).toBeVisible()
})
