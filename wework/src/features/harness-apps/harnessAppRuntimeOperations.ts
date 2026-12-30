const operations = new Map<string, Promise<void>>()

export function isHarnessAppRuntimeOperationPending(installationId: string): boolean {
  return operations.has(installationId)
}

/**
 * Launch, token handoff and stop are one installation-owned lifecycle.
 * A close must finish releasing the old routes before a reopen can store new ones.
 */
export function runHarnessAppRuntimeOperation<Result>(
  installationId: string,
  operation: () => Promise<Result>
): Promise<Result> {
  // The host and its model routes are shared by same-origin workbench windows.
  // Keep local pending state for synchronous reopen checks, and serialize the
  // entire handoff (not just the host's start/stop calls) across renderers.
  const result = navigator.locks.request(`wework.smart-app.runtime:${installationId}`, operation)
  const settled = result.then(
    () => undefined,
    () => undefined
  )
  operations.set(installationId, settled)
  void settled.then(() => {
    if (operations.get(installationId) === settled) operations.delete(installationId)
  })
  return result
}
