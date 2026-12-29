import { abortableRuntimeRead } from '../../../wework/src/features/workbench/runtimeConversationReadCancellation'

export interface RequestTimeout {
  ms: number
  message: string
}

async function readStreamingText(
  response: Response,
  signal: AbortSignal,
  onProgress: () => void
): Promise<string> {
  if (!response.body) return abortableRuntimeRead(response.text(), signal)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parts: string[] = []
  try {
    for (;;) {
      const { done, value } = await abortableRuntimeRead(reader.read(), signal)
      if (done) break
      if (!value.byteLength) continue
      onProgress()
      parts.push(decoder.decode(value, { stream: true }))
    }
    parts.push(decoder.decode())
    return parts.join('')
  } finally {
    reader.releaseLock()
  }
}

export function watchRequestIdleTime(controller: AbortController, timeout: RequestTimeout) {
  let deadline = Date.now() + timeout.ms
  let expired = false
  function check() {
    if (controller.signal.aborted) return
    const remaining = deadline - Date.now()
    if (remaining > 0) {
      timer = setTimeout(check, remaining)
      return
    }
    expired = true
    controller.abort()
  }
  let timer = setTimeout(check, timeout.ms)
  return {
    headers: (pending: Promise<Response>) => abortableRuntimeRead(pending, controller.signal),
    text: (response: Response) =>
      readStreamingText(response, controller.signal, () => {
        deadline = Date.now() + timeout.ms
      }),
    get expired() {
      return expired
    },
    dispose: () => clearTimeout(timer),
  }
}
