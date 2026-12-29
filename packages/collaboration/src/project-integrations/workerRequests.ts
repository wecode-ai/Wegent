import { IntegrationError, type Failure } from './contract'
import type { Request } from './isolate'

type Message = { id: number; method: string; params: unknown }
type Reply = { id: number; error?: Failure; source?: string; value?: unknown }

// IDs are local to the worker. Never correlate a transport response with a
// guest-supplied identifier or assume that two independent reads finish in order.
export function workerRequests(send: (message: Message) => void) {
  let counter = 0
  const pending = new Map<number, (reply: Reply) => void>()
  const request: Request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++counter
      pending.set(id, ({ error, source, value }) => {
        if (error) reject(new IntegrationError(error, source))
        else resolve(value)
      })
      send({ id, method, params })
    })
  return {
    request,
    receive(reply: Reply) {
      const settle = pending.get(reply.id)
      pending.delete(reply.id)
      settle?.(reply)
    },
  }
}
