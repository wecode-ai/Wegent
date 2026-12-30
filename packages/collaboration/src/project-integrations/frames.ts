import { createFeedQueue } from '../project-workbench/feeds/feedQueue'
import { requireValue, type DeviceTransport, type State } from './contract'

// Even when all code units are JSON-escaped the packet stays below the 980 kB RPC budget.
export const pageSize = 120_000
const maxChars = 8 * 1024 * 1024
export function sliceFrame(text: string, offset: number) {
  let end = offset + pageSize
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  return text.slice(offset, end)
}

type Frame = { collectorPage: string; offset: number; text: string; more: boolean }
function frame(data: unknown): data is Frame {
  return typeof data === 'object' && data !== null && 'collectorPage' in data
}

async function read<T>(raw: DeviceTransport, response: unknown, signal: AbortSignal): Promise<T> {
  if (!frame(response)) return response as T
  const key = response.collectorPage
  const parts = []
  let offset = 0
  let page = response
  for (;;) {
    requireValue(
      page.collectorPage === key &&
        page.offset === offset &&
        typeof page.text === 'string' &&
        page.text.length &&
        page.text.length <= pageSize,
      'changed'
    )
    parts.push(page.text)
    offset += page.text.length
    requireValue(offset <= maxChars, 'limit')
    if (!page.more) return JSON.parse(parts.join('')).result as T
    signal.throwIfAborted()
    page = await raw.request<Frame>('chunk', { key, offset }, signal)
  }
}

export function programTransport(raw: DeviceTransport): DeviceTransport {
  const details = createFeedQueue()
  async function request<T>(op: string, body: State, signal: AbortSignal): Promise<T> {
    if (
      op === 'save' ||
      op === 'preview' ||
      op === 'start' ||
      op === 'authorizeMcp' ||
      op === 'approveMcp'
    ) {
      const payload = JSON.stringify(body)
      requireValue(payload.length <= maxChars, 'limit')
      if (payload.length > pageSize) {
        const key = crypto.randomUUID()
        let offset = 0
        while (offset < payload.length) {
          signal.throwIfAborted()
          const text = sliceFrame(payload, offset)
          await raw.request('upload', { key, op, text, offset }, signal)
          offset += text.length
        }
        body = { uploadKey: key, size: offset }
      }
    }
    signal.throwIfAborted()
    const response = await raw.request(op, body, signal)
    return read<T>(raw, response, signal)
  }
  return {
    subscribe: (subscription, wake) => raw.subscribe(subscription, wake),
    request<T>(op: string, body: State, signal: AbortSignal): Promise<T> {
      if (op === 'checkpoint' || op === 'get' || op === 'observe')
        return details(signal, () => request<T>(op, body, signal))
      return request<T>(op, body, signal)
    },
  }
}
