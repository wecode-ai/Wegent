export interface FeedbackTarget {
  projectId: string
  destinationId: string
}

export type FeedbackFailure = {
  state: 'failed'
  reason:
    | 'login'
    | 'forbidden'
    | 'changed'
    | 'too_large'
    | 'invalid'
    | 'limited'
    | 'unavailable'
    | 'expired'
    | 'busy'
}

export type FeedbackDestination =
  | { state: 'unconfigured' }
  | FeedbackFailure
  | {
      state: 'configured'
      project_id: string
      destination_id: string
      host: string
      accepts_bundle: boolean
    }

export type FeedbackReceipt = {
  report_id: string
  project_id: string
  item_id: string
  duplicate: boolean
} & (
  | { state: 'submitted' }
  | { state: 'partial'; attachment_error: 'failed' | 'too_large' | 'unsupported' }
)

export type FeedbackResult =
  | FeedbackFailure
  | FeedbackReceipt
  | { state: 'unknown'; report_id: string }
