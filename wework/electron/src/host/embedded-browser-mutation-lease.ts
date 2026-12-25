export type BrowserMutationLease =
  | {
      ok: true
      attach: <T>(operation: Promise<T>) => Promise<T>
      release: () => void
    }
  | {
      ok: false
      response: Record<string, unknown>
    }

function operationInFlightResult(action: string): Record<string, unknown> {
  return {
    ok: false,
    kind: 'browser.action',
    action,
    error: {
      code: 'operation_in_flight',
      message:
        'A previous mutating browser action is still settling on this tab. Inspect the page before retrying.',
      recoverable: true,
      suggestedNextAction: 'inspect',
    },
  }
}

export class BrowserMutationLeaseManager {
  private readonly inFlight = new Map<string, Promise<void>>()

  async acquire(
    label: string,
    action: string,
    timeoutMs: number,
    signal: AbortSignal,
    awaitWithTimeout: <T>(
      promise: Promise<T>,
      timeoutMs: number,
      message: string,
      signal?: AbortSignal
    ) => Promise<T>
  ): Promise<BrowserMutationLease> {
    const deadline = performance.now() + Math.min(timeoutMs, 250)
    while (true) {
      if (signal.aborted) throw new Error('Browser operation cancelled')
      const existing = this.inFlight.get(label)
      if (!existing) {
        let resolveLease!: () => void
        const lease = new Promise<void>(resolve => {
          resolveLease = resolve
        })
        let attached = 0
        let finished = false
        this.inFlight.set(label, lease)
        const release = () => {
          if (this.inFlight.get(label) === lease) {
            this.inFlight.delete(label)
          }
          resolveLease()
        }
        return {
          ok: true,
          attach: <T>(operation: Promise<T>): Promise<T> => {
            attached++
            void operation
              .then(
                () => undefined,
                () => undefined
              )
              .finally(() => {
                if (--attached === 0 && finished) release()
              })
            return operation
          },
          release: () => {
            finished = true
            if (!attached) release()
          },
        }
      }
      const remaining = Math.ceil(deadline - performance.now())
      if (remaining <= 0) {
        return { ok: false, response: operationInFlightResult(action) }
      }
      try {
        await awaitWithTimeout(
          existing,
          remaining,
          'Previous browser mutation still in flight',
          signal
        )
      } catch (error) {
        if (signal.aborted) throw error
        return { ok: false, response: operationInFlightResult(action) }
      }
    }
  }
}
