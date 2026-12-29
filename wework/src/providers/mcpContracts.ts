export interface CustomMcpConfig {
  description?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  env_vars?: string[]
  cwd?: string
  url?: string
  bearer_token_env_var?: string
  http_headers?: Record<string, string>
  env_http_headers?: Record<string, string>
}

export interface CustomMcpList {
  version: string
  items: Array<{ name: string; enabled: boolean; transport: 'stdio' | 'http' }>
}

export interface CustomMcpEdit {
  name: string
  config: CustomMcpConfig
  save(config: CustomMcpConfig): Promise<void>
}

export interface CustomMcpService {
  list(): Promise<CustomMcpList>
  read(name: string): Promise<CustomMcpEdit>
  create(name: string, config: CustomMcpConfig): Promise<void>
  setEnabled(name: string, enabled: boolean, version: string): Promise<void>
  remove(name: string, version: string): Promise<void>
  errorCode(error: unknown): 'duplicate' | 'reserved' | 'conflict' | 'unknown'
}
