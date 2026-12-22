import type { RuntimeTaskAddress } from '@/types/runtime'
import type { RuntimeStream } from './runtimeStream'

export async function requestReplyPrediction(
  transport: Pick<RuntimeStream, 'request'>,
  address: RuntimeTaskAddress,
  latestTurnId: string,
  modelConfig: Record<string, unknown> | undefined,
  requestId: string,
  signal: AbortSignal
): Promise<string | null> {
  if (signal.aborted) return null
  const { deviceId } = address
  const cancel = () => {
    void transport
      .request('runtime.text.cancel', { deviceId, taskId: requestId }, deviceId)
      .catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await transport.request<{ suggestion: string | null }>(
      'runtime.text.predict_reply',
      { ...address, latestTurnId, requestId, ...(modelConfig ? { modelConfig } : {}) },
      deviceId,
      30_000,
      { signal }
    )
    return signal.aborted ? null : result.suggestion?.trim() || null
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}
