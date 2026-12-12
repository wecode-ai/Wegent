export type ElectronRuntimeProviderId = 'codex' | 'claude_code' | 'acp'

export type ElectronExecutorReader = <Result>(
  method: string,
  params?: Record<string, unknown>
) => Promise<Result | null>

export interface ElectronTrayUsageDisplay {
  title: string
  compactTitle: string
  tooltip: string
}

export interface ElectronProviderTrayUsageService {
  readUsage(read: ElectronExecutorReader): Promise<unknown | null>
  formatUsage(raw: unknown, language: 'en' | 'zh-CN'): ElectronTrayUsageDisplay | null
}

export interface ElectronRuntimeProvider {
  readonly id: ElectronRuntimeProviderId
  readonly preservesImportedNativeSession: boolean
  readonly trayUsage?: ElectronProviderTrayUsageService
}
