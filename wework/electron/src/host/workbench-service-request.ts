import { randomUUID } from 'node:crypto'

import { InvalidSettings } from './workbench-settings.js'

type Data = Record<string, unknown>
interface Request {
  args: Data
  expiresAt: number
  verify(): Promise<void>
  claim?: string
  finish(result?: Data, error?: Error): void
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
    const finish = (result?: Data, error?: Error) => {
      clearTimeout(timer)
      clearTimeout(claimTimer)
      pending.delete(id)
      if (result) resolve(result)
      else reject(error ?? new Error('Workbench service unavailable'))
    }
    const timeout =
      args.scope === 'supervisor_control' ||
      args.scope === 'project_management' ||
      args.scope === 'app_market' ||
      args.scope === 'app_lifecycle'
        ? 59000
        : 7500
    const timer = setTimeout(() => finish(), timeout)
    const claimTimer =
      timeout > 7500
        ? setTimeout(() => {
            if (!pending.get(id)?.claim) finish()
          }, 7500)
        : undefined
    pending.set(id, { args, verify, finish, expiresAt: Date.now() + timeout })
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
  if (params.action === 'invalid') {
    request.finish(undefined, new InvalidSettings())
    return true
  }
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
  return params.action === 'claim'
    ? { args: request.args, claim: request.claim, expiresAt: request.expiresAt }
    : true
}
