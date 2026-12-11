import {
  deliverRuntimeTransport,
  gateRuntimeRequest,
  gateRuntimeResponse,
} from '@/e2e/runtime-transport-gates'
import { createCloudRuntimeIpcClient as createSharedCloudRuntimeIpcClient } from '@wegent/chat-core'

export { RUNTIME_TRANSCRIPT_ACK_TIMEOUT_MS } from '@wegent/chat-core'
export type { CloudRuntimeIpcClient } from '@wegent/chat-core'

export function createCloudRuntimeIpcClient(options: {
  socketBaseUrl: string
  socketPath: string
  token: string
}) {
  const client = createSharedCloudRuntimeIpcClient({
    socketBaseUrl: options.socketBaseUrl,
    socketPath: options.socketPath,
    getToken: () => options.token,
  })
  if (import.meta.env.MODE !== 'e2e' && import.meta.env.VITE_WEWORK_E2E !== 'true') return client
  return {
    ...client,
    async request<T>(
      method: string,
      params: Record<string, unknown> = {},
      deviceId?: string,
      timeoutMs?: number,
      signal?: AbortSignal
    ): Promise<T> {
      signal?.throwIfAborted()
      await gateRuntimeRequest(method, params, deviceId)
      signal?.throwIfAborted()
      // Hold only the delivery to the renderer after the real cloud operation completes.
      const result = signal
        ? await client.request<T>(method, params, deviceId, timeoutMs, signal)
        : await client.request<T>(method, params, deviceId, timeoutMs)
      return gateRuntimeResponse(method, params, result, () => new Error(`${method} timed out`), {
        deviceId,
      })
    },
    subscribe(
      handler: Parameters<typeof client.subscribe>[0]
    ): ReturnType<typeof client.subscribe> {
      return client.subscribe(event =>
        deliverRuntimeTransport('event', event.event, event, () => handler(event))
      )
    },
  }
}
