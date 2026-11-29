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
  context: Record<string, unknown>
}

export function createFeedbackApi() {
  return {
    async submit(input: FeedbackSubmitInput): Promise<FeedbackSubmitResult> {
      return invokeDesktopHost<FeedbackSubmitResult>('feedback.submitBundle', {
        request: input,
      })
    },
  }
}
