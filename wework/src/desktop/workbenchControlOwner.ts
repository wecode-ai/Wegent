import { subscribeWorkbenchService, type ServiceRequest } from './workbenchService'

type Approval<Details> = Details & { settle(approved: boolean): void }

// Keep requests across committed snapshot changes, never across owner unmounts.
export function createWorkbenchControlOwner<
  Input extends object,
  Details extends object,
  Scope extends string,
>(
  scopes: readonly Scope[],
  handle: (
    scope: Scope,
    args: ServiceRequest,
    current: () => Input,
    verify: () => Promise<void>,
    confirm: (details: Details) => Promise<boolean>
  ) => Promise<{ schema: Record<string, unknown>; settings: Record<string, unknown> }>,
  sameOwner: (initial: Input, current: Input) => boolean
) {
  let input: Input | undefined
  let pending: Approval<Details> | null = null
  let notify: (() => void) | undefined
  let release: (() => void) | undefined
  function confirm(details: Details) {
    if (pending || !notify) throw new Error('Confirmation unavailable')
    return new Promise<boolean>(resolve => {
      const settle = (approved: boolean) => {
        if (pending?.settle !== settle) return
        clearTimeout(timer)
        pending = null
        notify?.()
        resolve(approved)
      }
      const timer = setTimeout(() => settle(false), 45000)
      pending = { ...details, settle }
      notify?.()
    })
  }
  return {
    snapshot: () => pending,
    subscribe(next: Input, listener: () => void) {
      input = next
      notify = listener
      if (!release) {
        const stops = scopes.map(scope =>
          subscribeWorkbenchService(scope, async (args, verify) => {
            const owner = input
            function current() {
              if (!owner || !input || !sameOwner(owner, input)) throw new Error('Account changed')
              return input
            }
            const result = await handle(
              scope,
              args,
              current,
              async () => {
                await verify()
                current()
              },
              confirm
            )
            current()
            return result
          })
        )
        release = () => stops.forEach(stop => stop?.())
      }
      return () => {
        input = undefined
        notify = undefined
        queueMicrotask(() => {
          if (input) return
          pending?.settle(false)
          release?.()
          release = undefined
        })
      }
    },
  }
}
