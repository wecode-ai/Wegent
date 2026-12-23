export interface TemporaryConnectionDeclaredCapabilities {
  dependencies?: Array<
    | string
    | {
        alias?: string
        marketplaceId?: string
        pluginId?: string
      }
  >
  cliReadTools?: Array<
    | string
    | {
        providerId?: string
        alias?: string
        operations?: string[]
        tool?: string
        toolId?: string
        connectorSlug?: string
        tools?: string[]
      }
  >
  cliActionTools?: Array<
    | string
    | {
        providerId?: string
        alias?: string
        actionId?: string
        tool?: string
        toolId?: string
        connectorSlug?: string
        actions?: Record<string, string[]> | string[]
      }
  >
  actions?: Array<
    | string
    | {
        providerId?: string
        id?: string
        resourceKinds?: string[]
      }
  >
}

export interface TemporaryConnectionApproval {
  approvalId: string
  name: string
  version: string
  sha256: string
  scope: string
  declaredCapabilities?: TemporaryConnectionDeclaredCapabilities
}

export interface TemporaryConnectionApprovalApi {
  supportsDevice?(deviceId: string): boolean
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
  taskId: string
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
    if (listeners.size === 0) return
    const current = ++revision
    publish({ ...snapshot, loading: true })
    try {
      const next = await api.list(deviceId, taskId)
      if (revision !== current) return
      publish({ requests: next, failed: false, loading: false })
    } catch (error) {
      if (revision !== current) return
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
    subscribe(listener: () => void, refreshOnSubscribe: boolean) {
      listeners.add(listener)
      if (revision === 0 || refreshOnSubscribe) void refresh()
      return () => {
        listeners.delete(listener)
      }
    },
    refresh,
  }
}
