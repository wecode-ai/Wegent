import {
  deliverRuntimeTransport,
  gateRuntimeRequest,
  gateRuntimeResponse,
} from '@/e2e/runtime-transport-gates'
import { recordNetworkDiagnostic } from '@/lib/feedbackDiagnostics'
import {
  createCloudRuntimeIpcClient as createSharedCloudRuntimeIpcClient,
  type RuntimeIpcClientOptions,
} from '@wegent/chat-core'

export { RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS } from '@wegent/chat-core'
export type { CloudRuntimeIpcClient } from '@wegent/chat-core'

export function createCloudRuntimeIpcClient(options: RuntimeIpcClientOptions) {
  const client = createSharedCloudRuntimeIpcClient(options)
  const isE2E = import.meta.env.MODE === 'e2e' || import.meta.env.VITE_WEWORK_E2E === 'true'
  return {
    ...client,
    async request<T>(
      method: string,
      params: Record<string, unknown> = {},
      deviceId?: string,
      timeoutMs?: number,
      signal?: AbortSignal
    ): Promise<T> {
      const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now()
      try {
        if (isE2E) {
          await gateRuntimeRequest(method, params, deviceId)
        }
        // Hold only the delivery to the renderer after the real cloud operation completes.
        const result = signal
          ? await client.request<T>(method, params, deviceId, timeoutMs, signal)
          : await client.request<T>(method, params, deviceId, timeoutMs)
        return isE2E
          ? gateRuntimeResponse(method, params, result, () => new Error(`${method} timed out`), {
              deviceId,
            })
          : result
      } catch (error) {
        if (signal?.aborted && error === signal.reason) throw error
        if (method !== 'runtime.diagnostics.tail_logs') {
          const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
          recordNetworkDiagnostic({
            kind: 'rpc_error',
            method: 'RPC',
            path: `/${method}`,
            elapsedMs: now - startedAt,
            message: error instanceof Error ? error.message : String(error),
          })
        }
        throw error
      }
    },
    ...(isE2E
      ? {
          subscribe(
            handler: Parameters<typeof client.subscribe>[0]
          ): ReturnType<typeof client.subscribe> {
            return client.subscribe(event =>
              deliverRuntimeTransport('event', event.event, event, () => handler(event))
            )
          },
        }
      : {}),
  }
}
