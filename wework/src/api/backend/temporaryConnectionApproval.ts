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
  let requests: TemporaryConnectionApproval[] = []
  const listeners = new Set<() => void>()
  let revision = 0
  const refresh = async () => {
    if (!enabled || listeners.size === 0) return
    const current = ++revision
    try {
      const next = await api.list(deviceId, taskId)
      if (revision !== current || listeners.size === 0) return
      requests = next
      listeners.forEach(listener => listener())
    } catch {
      // Older executors have no temporary connection approval endpoint.
    }
  }
  return {
    getSnapshot: () => requests,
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
