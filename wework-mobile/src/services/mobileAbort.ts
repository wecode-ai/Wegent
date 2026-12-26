/** Only local transport failures can keep an already scoped preview visible. */
export class MobileTransportError extends Error {}

/** The request failed preparation before entering the native or HTTP transport. */
export class MobileRequestNotSentError extends Error {}

export class RuntimeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly detail?: unknown
  ) {
    super(message)
    this.name = 'RuntimeApiError'
  }
}

export function isUndispatchedSend(error: unknown): boolean {
  if (error instanceof MobileRequestNotSentError) return true
  if (!(error instanceof RuntimeApiError) || error.status !== 404) return false
  // The send handler resolves message_target before dispatch_message. RPC errors
  // can carry the same text under 502, so check the original FastAPI envelope.
  const body = error.detail
  return (
    typeof body === 'object' &&
    body !== null &&
    'detail' in body &&
    body.detail === 'Device not found or access denied'
  )
}

/** React Native's AbortSignal supports aborted and events, not throwIfAborted or reason. */
export function mobileAbortError(): Error {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal?: Pick<AbortSignal, 'aborted'>): void {
  if (signal?.aborted) throw mobileAbortError()
}
