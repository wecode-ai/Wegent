import { afterEach, expect, test, vi } from 'vitest'
import { createFeedbackApi } from './feedbackApi'

afterEach(() => vi.unstubAllEnvs())

test('offers submission only when the feedback endpoint is configured', () => {
  vi.stubEnv('VITE_WEWORK_FEEDBACK_URL', '')
  expect(createFeedbackApi()).toBeUndefined()
  vi.stubEnv('VITE_WEWORK_FEEDBACK_URL', 'https://feedback.example.com/v1/reports')
  expect(createFeedbackApi()).toBeDefined()
})
