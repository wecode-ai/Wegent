import { randomUUID } from 'node:crypto'

type Data = Record<string, unknown>
interface Request {
  args: Data
  verify(): Promise<void>
  claim?: string
  finish(result?: Data): void
}
const pending = new Map<string, Request>()

// Only a wake-up ID crosses the event stream. Claim once and recheck the
// executor owner before dispatching a write from a retained desktop service.
export function requestWorkbenchService(
  args: Data,
  verify: Request['verify'],
  publish: (id: string) => void
) {
  if (
    pending.size >= 16 ||
    Array.from(pending.values()).some(item => item.args.scope === args.scope)
  )
    throw new Error('Workbench services busy')
  const id = randomUUID()
  return new Promise<Data>((resolve, reject) => {
    const finish = (result?: Data) => {
      clearTimeout(timer)
      pending.delete(id)
      if (result) resolve(result)
      else reject(new Error('Workbench service unavailable'))
    }
    const timer = setTimeout(() => finish(), 7500)
    pending.set(id, { args, verify, finish })
    try {
      publish(id)
    } catch {
      finish()
    }
  })
}

export async function handleWorkbenchService(params: Data) {
  const id = String(params.id)
  const request = pending.get(id)
  if (!request) return null
  if (params.action === 'claim') {
    if (request.claim) return null
    request.claim = randomUUID()
  } else if (!request.claim || request.claim !== params.claim) return null
  if (params.action === 'complete') {
    const result = params.result
    request.finish(
      result && typeof result === 'object' && !Array.isArray(result) ? (result as Data) : undefined
    )
    return true
  }
  if (params.action !== 'claim' && params.action !== 'verify') return null
  try {
    await request.verify()
  } catch {
    request.finish()
    return null
  }
  if (!pending.has(id)) return null
  return params.action === 'claim' ? { args: request.args, claim: request.claim } : true
}
