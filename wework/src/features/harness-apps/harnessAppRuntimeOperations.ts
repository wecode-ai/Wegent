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

/** Reserve idle runtimes as a batch. A busy launch keeps its own queue and
 * cannot delay cleanup of an unrelated app or deadlock another window. */
export async function releaseUnusedRuntimes(
  ids: string[],
  release: (ids: string[]) => Promise<void>
) {
  if (ids.length === 1) return runHarnessAppRuntimeOperation(ids[0], () => release(ids))
  let finish!: () => void
  const done = new Promise<void>(resolve => {
    finish = resolve
  })
  const jobs: Promise<unknown>[] = []
  const available = ids.map(
    id =>
      new Promise<boolean>((resolve, reject) => {
        const hold = navigator.locks.request(lockName(id), { ifAvailable: true }, lock => {
          resolve(Boolean(lock))
          return lock ? done : undefined
        })
        jobs.push(hold.catch(reject))
      })
  )
  try {
    const acquired = await Promise.all(available)
    const idle = ids.filter((_, i) => acquired[i])
    const busy = ids.filter((_, i) => !acquired[i])
    const other = busy.map(id => runHarnessAppRuntimeOperation(id, () => release([id])))
    if (idle.length) other.push(release(idle).finally(finish))
    const results = await Promise.allSettled(other)
    const failure = results.find(item => item.status === 'rejected')
    if (failure) throw failure.reason
  } finally {
    finish()
    await Promise.all(jobs)
  }
}
