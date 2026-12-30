import type { CustomMcpConfig, CustomMcpList, CustomMcpService } from '../mcpContracts'
import { isCodexConfigConflict, type createConfigClient } from './configClient'

type NativeVariable = string | { name: string; source?: string }
type NativeServer = Omit<CustomMcpConfig, 'env_vars'> & {
  env_vars?: NativeVariable[]
  enabled?: boolean
  [field: string]: unknown
}

class CustomMcpError extends Error {
  readonly code: ReturnType<CustomMcpService['errorCode']>
  constructor(code: CustomMcpError['code']) {
    super(code)
    this.code = code
  }
}

export function createCustomMcp({
  readCodexConfig,
  writeCodexConfigValue,
}: ReturnType<typeof createConfigClient>): CustomMcpService {
  function write(name: string, value: NativeServer | boolean | null, expectedVersion: string) {
    if (!expectedVersion) throw new CustomMcpError('conflict')
    return writeCodexConfigValue({
      customMcp: typeof value === 'boolean' ? { name, field: 'enabled' } : { name },
      value,
      expectedVersion,
    })
  }

  const variableName = (variable: NativeVariable) =>
    typeof variable === 'string' ? variable : variable.name

  // Replace all editable connection fields at once, retaining native policies and metadata.
  function editServer(name: string, server: NativeServer, version: string) {
    const {
      command,
      args,
      cwd,
      env,
      env_vars,
      url,
      bearer_token_env_var,
      http_headers,
      env_http_headers,
      ...settings
    } = server
    const transport = command
      ? { command, args, cwd, env, env_vars: env_vars?.map(variableName) }
      : { url, bearer_token_env_var, http_headers, env_http_headers }
    return {
      name,
      config: Object.fromEntries(
        Object.entries({ ...transport, description: server.description }).filter(
          ([, value]) => value !== undefined
        )
      ),
      save(config: CustomMcpConfig) {
        const next: NativeServer = { ...settings, ...config }
        // Explicit transport tags take precedence over the new connection fields.
        if (Boolean(command) !== Boolean(config.command)) delete next.type
        if (config.command) {
          for (const key of ['auth', 'oauth', 'oauth_resource', 'scopes', 'http_headers_helper']) {
            delete next[key]
          }
        }
        if (env_vars && config.env_vars) {
          // The native source of an unchanged variable is significant for remote sessions.
          const variables = new Map(env_vars.map(item => [variableName(item), item]))
          next.env_vars = config.env_vars.map(key => variables.get(key) ?? key)
        }
        return write(name, next, version)
      },
    }
  }

  return {
    async list() {
      const list = await readCodexConfig<CustomMcpList>({ view: 'list' })
      if (!list.version) throw new CustomMcpError('unknown')
      return list
    },
    async read(name) {
      const { server, version } = await readCodexConfig<{
        server: NativeServer | null
        version: string
      }>({ view: 'detail', name })
      if (!server || !version) throw new CustomMcpError('conflict')
      return editServer(name, server, version)
    },
    async create(name, config) {
      const { exists, reserved, version } = await readCodexConfig<{
        exists: boolean
        reserved: boolean
        version: string
      }>({ view: 'exists', name })
      if (reserved) throw new CustomMcpError('reserved')
      if (exists) throw new CustomMcpError('duplicate')
      if (exists !== false) throw new CustomMcpError('unknown')
      await write(name, { ...config, enabled: true }, version)
    },
    setEnabled: (name, enabled, version) => write(name, enabled, version),
    remove: (name, version) => write(name, null, version),
    errorCode(error) {
      if (error instanceof CustomMcpError) return error.code
      return isCodexConfigConflict(error) ? 'conflict' : 'unknown'
    },
  }
}
