import { sanitizeAnalyticsProperties } from './client'
import type { AnalyticsEventMap } from './events'

const attemptId = 'e777d8ca-a262-4ef6-b5ca-5bbc641c60bf'
const deliveryProperties = { asset_count: '1', includes_chat: true } as const
const failureProperties = { operation: 'delivery', failure_stage: 'finalize' } as const

test('delivery attempts retain the same random key on submission and either terminal event', () => {
  const attempt = { ...deliveryProperties, delivery_attempt_id: attemptId }
  const failed = { ...failureProperties, delivery_attempt_id: attemptId }

  expect(sanitizeAnalyticsProperties('delivery_submit_requested', attempt)).toEqual(attempt)
  expect(sanitizeAnalyticsProperties('delivery_completed', attempt)).toEqual(attempt)
  expect(sanitizeAnalyticsProperties('operation_failed', failed)).toEqual(failed)
})

test('delivery attempt keys reject malformed values at the collection boundary', () => {
  for (const invalidId of ['delivery-42', 42, { path: '/private' }]) {
    const attempt = {
      ...deliveryProperties,
      delivery_attempt_id: invalidId,
    } as unknown as AnalyticsEventMap['delivery_submit_requested']
    const failed = {
      ...failureProperties,
      delivery_attempt_id: invalidId,
    } as unknown as AnalyticsEventMap['operation_failed']

    expect(sanitizeAnalyticsProperties('delivery_submit_requested', attempt)).toEqual(
      deliveryProperties
    )
    expect(sanitizeAnalyticsProperties('delivery_completed', attempt)).toEqual(deliveryProperties)
    expect(sanitizeAnalyticsProperties('operation_failed', failed)).toEqual(failureProperties)
  }
})
