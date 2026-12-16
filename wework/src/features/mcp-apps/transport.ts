import { subscribeFrameMessages } from '@/lib/frameMessages'
import type { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge'

type Transport = Parameters<AppBridge['connect']>[0]

/** URL.origin reports null for custom schemes outside Electron's registered renderer. */
export function appDocumentOrigin(url: string): string {
  const parsed = new URL(url)
  return parsed.protocol === 'codex-sandbox:' ? `${parsed.protocol}//${parsed.host}` : parsed.origin
}

/** Bind both directions to one document's origin, including after navigation. */
export function appDocumentTransport(target: Window, origin: string): Transport {
  let unsubscribe: (() => void) | undefined
  const transport: Transport = {
    async start() {
      unsubscribe = subscribeFrameMessages(target, event => {
        if (event.origin === origin && event.data?.jsonrpc === '2.0') {
          transport.onmessage?.(event.data)
        }
      })
    },
    async send(message) {
      target.postMessage(message, origin)
    },
    async close() {
      unsubscribe?.()
      unsubscribe = undefined
      transport.onclose?.()
    },
  }
  return transport
}
