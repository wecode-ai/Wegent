/** Only local transport failures can keep an already scoped preview visible. */
export class MobileTransportError extends Error {}

// React Native fetch rejects a disconnected request with TypeError.
export function isReceiptDisconnect(cause: unknown) {
  return cause instanceof TypeError || cause instanceof MobileTransportError
}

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

// POST /runtime-work/send authenticates, resolves the target and compiles the
// continuation before dispatch_message. RPC failures can echo any detail under 502.
const preDispatchStatus: Readonly<Record<string, number>> = {
  'Invalid model selection': 400,
  'Invalid runtime permission mode': 400,
  'Cloud model identity is incomplete': 400,
  'Cloud model protocol is invalid': 400,
  'Invalid model interface fields': 400,
  'Invalid model interface value': 400,
  'codex_request_mode must be auto, standard or passthrough': 400,
  'Codex passthrough requires an OpenAI Responses model': 400,
  'Conflicting ACP provider instance selections': 400,
  'ACP provider instance is required': 400,
  'ACP models must be selected from the target device instance': 400,
  'ACP model does not belong to the selected instance': 400,
  'Not authenticated': 401,
  'Could not validate credentials': 401,
  'User not activated': 401,
  'Invalid or expired API key': 401,
  'Device keys require an IM question answer': 403,
  'Remote control is disabled for this app device': 403,
  'Insufficient permission': 403,
  'Insufficient permission to execute in this project': 403,
  'Cloud model access denied': 403,
  'Device not found or access denied': 404,
  'Cloud project not found': 404,
  'Project task not found': 404,
  'TODO not found': 404,
  'Cloud model not found': 404,
  'Invalid direct runtime intent': 422,
  'Wegent Team is not accessible or active': 422,
  'Wegent Team is not runnable': 422,
  'Cloud model credentials are unavailable; check the encryption configuration': 503,
}

export function isUndispatchedSend(error: unknown): boolean {
  if (error instanceof MobileRequestNotSentError) return true
  if (!(error instanceof RuntimeApiError)) return false
  const body = error.detail
  if (!body || typeof body !== 'object' || !('detail' in body) || typeof body.detail !== 'string')
    return false
  if (error.status === 422 && body.detail === 'Request parameter validation failed')
    return (
      'error_code' in body &&
      body.error_code === 422 &&
      'errors' in body &&
      Array.isArray(body.errors) &&
      body.errors.length > 0
    )
  return preDispatchStatus[body.detail] === error.status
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
