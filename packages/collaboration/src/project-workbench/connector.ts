import type { WorkbenchParams } from './client'

export interface ConnectorReview {
  connection: string
  operation: string
  tool: string
  input: unknown
  risks: unknown
}

export type ConfirmConnector = (review: ConnectorReview, signal: AbortSignal) => Promise<boolean>

// A signed approval must never cross the app port, even as a returned result.
export async function invokeConnector(
  params: WorkbenchParams,
  request: (body: WorkbenchParams) => Promise<unknown>,
  confirm: ConfirmConnector | undefined,
  signal: AbortSignal,
  isActive: () => boolean,
) {
  if ('hostApproval' in params || 'hostRejection' in params) throw new Error('INVALID_REQUEST')
  const result = await request(params)
  if (!result || typeof result !== 'object' || !('approvalRequired' in result)) return result
  const review = result as Record<string, unknown>
  const { challenge, connection, operation, tool, input, risks } = review
  if (
    review.approvalRequired !== true ||
    typeof challenge !== 'string' ||
    !challenge ||
    typeof connection !== 'string' ||
    connection !== params.connection ||
    typeof operation !== 'string' ||
    operation !== params.operation ||
    typeof tool !== 'string' ||
    !tool ||
    !confirm ||
    signal.aborted ||
    !isActive()
  )
    throw new Error('INVALID_REVIEW')
  const approved = await confirm({ connection, operation, tool, input, risks }, signal)
  if (signal.aborted || !isActive()) throw new Error('SESSION_EXPIRED')
  const outcome = await request({
    ...params,
    [approved ? 'hostApproval' : 'hostRejection']: challenge,
  })
  if (
    !outcome ||
    typeof outcome !== 'object' ||
    'challenge' in outcome ||
    'approvalRequired' in outcome
  )
    throw new Error('INVALID_RESULT')
  return outcome
}
