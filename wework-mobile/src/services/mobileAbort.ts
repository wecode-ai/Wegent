/** Only local transport failures can keep an already scoped preview visible. */
export class MobileTransportError extends Error {}

/** The request failed preparation before entering the native or HTTP transport. */
export class MobileRequestNotSentError extends Error {}

/** React Native's AbortSignal supports aborted and events, not throwIfAborted or reason. */
export function mobileAbortError(): Error {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

export function throwIfAborted(signal?: Pick<AbortSignal, 'aborted'>): void {
  if (signal?.aborted) throw mobileAbortError()
}
