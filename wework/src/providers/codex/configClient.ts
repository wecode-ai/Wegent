export type CodexRequest = <T>(method: string, params: Record<string, unknown>) => Promise<T>

type ConfigWrite = { value: unknown } & (
  | {
      keyPath: string
      mergeStrategy: 'upsert' | 'replace'
      expectedVersion: string | null
      customMcp?: never
    }
  | { customMcp: { name: string; field?: 'enabled' }; expectedVersion: string }
)

export function isCodexConfigConflict(error: unknown) {
  return (
    error instanceof Error &&
    error.message === 'Configuration was modified since last read. Fetch latest version and retry.'
  )
}

export function createConfigClient(
  requestLocalExecutor: CodexRequest,
  ensureLocalExecutorStarted: () => Promise<unknown>
) {
  async function readCodexConfig<T>(
    customMcp?: { view: 'list' } | { view: 'detail' | 'exists'; name: string }
  ) {
    await ensureLocalExecutorStarted()
    return requestLocalExecutor<T>('codex.app_server_request', {
      method: 'config/read',
      params: { includeLayers: true, cwd: null },
      ...(customMcp && { customMcp }),
    })
  }

  async function writeCodexConfigValue({ customMcp, ...params }: ConfigWrite) {
    await requestLocalExecutor('codex.app_server_request', {
      method: 'config/value/write',
      params,
      ...(customMcp && { customMcp }),
    })
  }

  return { readCodexConfig, writeCodexConfigValue }
}
