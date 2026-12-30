import { vi } from 'vitest'
import type { ChatStreamHandlers } from '@/stream/chatStream'

export function captureStream(accept: (handlers: ChatStreamHandlers) => boolean = () => true) {
  let handlers: ChatStreamHandlers = {}
  return {
    get handlers() {
      return handlers
    },
    subscribe: vi.fn((next: ChatStreamHandlers) => {
      if (accept(next)) handlers = next
      return vi.fn()
    }),
  }
}
