import { invokeDesktopHost, subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { getDesktopWindowLabel, isElectronRuntime } from '@/lib/runtime-environment'

type Data = Record<string, unknown>
export interface ServiceRequest {
  approvedArchive?: {
    ticket: string
    cloudTasks: string[]
    name: string
    deviceId: string
    tasks: [string, string | null][]
  }
  tabPreferences?: Data
  target?: string
  offset?: number
  patch?: Data
}
export class InvalidServiceInput extends Error {}

type Handler = (
  args: ServiceRequest,
  verify: () => Promise<void>,
  expiresAt: number
) => Promise<{ settings: Data; schema: Data }>

// Deliver requests to the primary account service only, never to retained
// secondary windows. A replayed event cannot claim an expired request.
export function subscribeWorkbenchService(scope: string, handler: Handler) {
  if (!isElectronRuntime() || getDesktopWindowLabel() !== 'main') return
  let active = true
  async function dispatch(id: string) {
    const claimed = await invokeDesktopHost<{
      args: ServiceRequest
      claim: string
      expiresAt: number
    } | null>('workbench.service', { id, action: 'claim' })
    if (!claimed) return
    const { args, claim } = claimed
    const call = <T>(action: string, result?: unknown) =>
      invokeDesktopHost<T>('workbench.service', { id, action, claim, result })
    const verify = async () => {
      if (!active || !(await call<boolean>('verify')) || !active)
        throw new Error('Service request expired')
    }
    let result
    try {
      if (active) result = await handler(args, verify, claimed.expiresAt)
    } catch (cause) {
      if (cause instanceof InvalidServiceInput) {
        console.warn('[Wework] Rejected service input', scope, cause.message)
        await call('invalid')
        return
      }
      await call('complete')
      throw cause
    }
    await call('complete', active ? result : undefined)
  }
  const unsubscribe = subscribeDesktopHostEvents(event => {
    if (event.type !== 'workbench.service' || event.payload.scope !== scope) return
    const id = event.payload.id
    if (typeof id !== 'string') return
    void dispatch(id).catch(() => console.warn('[Wework] Desktop service request unavailable'))
  })
  return () => {
    active = false
    unsubscribe()
  }
}
