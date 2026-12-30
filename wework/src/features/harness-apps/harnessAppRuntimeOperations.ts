const lockName = (installationId: string) => `wework.smart-app.runtime:${installationId}`

/**
 * Launch, token handoff and stop are one installation-owned lifecycle.
 * A close must finish releasing the old routes before a reopen can store new ones.
 */
export function runHarnessAppRuntimeOperation<Result>(
  installationId: string,
  operation: () => Promise<Result>
): Promise<Result> {
  // The host and its model routes are shared by same-origin workbench windows.
  return navigator.locks.request(lockName(installationId), operation)
}

/** Coalesce locks granted in the same turn. Each app keeps only its own lock
 * until the host confirms that its routes are no longer in use. */
export async function releaseUnusedRuntimes(
  ids: string[],
  release: (ids: string[], finish: (completed: string[]) => void) => Promise<void>
) {
  if (!ids.length) return
  if (ids.length === 1) return runHarnessAppRuntimeOperation(ids[0], () => release(ids, () => {}))
  const { port1, port2 } = new MessageChannel()
  let ready = new Map<string, { resolve: () => void; reject: (error: unknown) => void }>()
  port1.onmessage = async () => {
    const batch = ready
    ready = new Map()
    const finish = (completed: string[]) => {
      for (const id of completed) {
        batch.get(id)?.resolve()
        batch.delete(id)
      }
    }
    try {
      await release([...batch.keys()], finish)
      for (const lock of batch.values()) lock.resolve()
    } catch (error) {
      for (const lock of batch.values()) lock.reject(error)
    }
  }
  try {
    const jobs = Array.from(new Set(ids), id =>
      runHarnessAppRuntimeOperation(
        id,
        () =>
          new Promise<void>((resolve, reject) => {
            ready.set(id, { resolve, reject })
            if (ready.size === 1) port2.postMessage(null)
          })
      )
    )
    const results = await Promise.allSettled(jobs)
    const failure = results.find(item => item.status === 'rejected')
    if (failure) throw failure.reason
  } finally {
    port1.close()
    port2.close()
  }
}
