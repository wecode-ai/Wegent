export interface TemporaryConnectionApproval {
  approvalId: string
  name: string
  version: string
  sha256: string
  scope: string
}

export interface TemporaryConnectionApprovalApi {
  list(deviceId: string, taskId: string): Promise<TemporaryConnectionApproval[]>
  resolve(
    deviceId: string,
    taskId: string,
    approval: TemporaryConnectionApproval,
    approved: boolean
  ): Promise<unknown>
}

export function createTemporaryConnectionApprovalSource(
  api: TemporaryConnectionApprovalApi,
  deviceId: string,
  taskId: string,
  enabled: boolean
) {
  let snapshot = {
    requests: [] as TemporaryConnectionApproval[],
    failed: false,
    loading: false,
  }
  const listeners = new Set<() => void>()
  let revision = 0
  const publish = (next: typeof snapshot) => {
    snapshot = next
    listeners.forEach(listener => listener())
  }
  const refresh = async () => {
    if (!enabled || listeners.size === 0) return
    const current = ++revision
    publish({ ...snapshot, loading: true })
    try {
      const next = await api.list(deviceId, taskId)
      if (revision !== current || listeners.size === 0) return
      publish({ requests: next, failed: false, loading: false })
    } catch (error) {
      if (revision !== current || listeners.size === 0) return
      // Older executors have no temporary connection approval endpoint.
      const unsupported =
        error instanceof Error && 'code' in error && error.code === 'unsupported_method'
      publish({
        requests: unsupported ? [] : snapshot.requests,
        failed: !unsupported,
        loading: false,
      })
    }
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      if (listeners.size === 1) void refresh()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) revision += 1
      }
    },
    refresh,
  }
}
