import { getRuntimeConfig } from '@/config/runtime'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'

export interface FeedbackSubmitResult {
  report_id: string
  project_id: string
  item_id: string
  duplicate: boolean
}

export interface FeedbackSubmitInput {
  stagingId: string
  title: string
  description: string
}

export function createFeedbackApi() {
  if (!getRuntimeConfig().feedbackUrl) return undefined
  return {
    async submit(input: FeedbackSubmitInput): Promise<FeedbackSubmitResult> {
      return invokeDesktopHost<FeedbackSubmitResult>('feedback.submitBundle', {
        request: input,
      })
    },
  }
}
