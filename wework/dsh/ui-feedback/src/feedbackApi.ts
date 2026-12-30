import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import type {
  FeedbackDestination,
  FeedbackResult,
  FeedbackTarget,
} from '../../../electron/src/host/feedback-contract'

export type {
  FeedbackDestination,
  FeedbackResult,
  FeedbackReceipt,
} from '../../../electron/src/host/feedback-contract'

export const feedbackApi = {
  destination() {
    return invokeDesktopHost<FeedbackDestination>('feedback.destination')
  },
  lookup(target: FeedbackTarget, reportId: string) {
    return invokeDesktopHost<FeedbackResult>('feedback.lookup', {
      request: { ...target, reportId },
    })
  },
  submit(target: FeedbackTarget, stagingId: string, note: string) {
    const description = note.trim()
    const title = Array.from(description.split('\n', 1)[0]).slice(0, 255).join('')
    return invokeDesktopHost<FeedbackResult>('feedback.submitBundle', {
      request: { ...target, stagingId, title, description },
    })
  },
}
