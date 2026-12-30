import { createConfigClient } from '../../../wework/src/providers/codex/configClient'
import { createCustomMcp } from '../../../wework/src/providers/codex/mcpService'
import type { CustomMcpConfig, CustomMcpEdit } from '../../../wework/src/providers/mcpContracts'
import {
  createMcpDraft,
  transportFields,
} from '../../../wework/dsh/ui-plugin-center/src/mcp/customMcpForm'
import type { LocalRuntime } from './localRuntime'

export type { CustomMcpConfig, CustomMcpEdit }
export function configClient(runtime: LocalRuntime) {
  const guard = runtime.createRequestGuard(runtime.status.deviceId!)
  return createConfigClient(
    (method, params) => {
      guard()
      return runtime.request(method, params)
    },
    async () => guard()
  )
}
export function phoneMcp(runtime: LocalRuntime) {
  const service = createCustomMcp(configClient(runtime))
  const run = async <T>(fn: () => Promise<T>) => {
    try {
      return await fn()
    } catch (error) {
      switch (service.errorCode(error)) {
        case 'duplicate':
          throw new Error('服务器已存在，请更换名称或编辑已有服务器。')
        case 'reserved':
          throw new Error('该名称由系统保留，请更换名称。')
        case 'conflict':
          throw new Error('配置已变化，请返回并重新打开。')
        default:
          throw error
      }
    }
  }
  return { service, run }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseServers(text: string) {
  let input: unknown
  try {
    input = JSON.parse(text)
  } catch {
    throw new Error('JSON 格式有误，请检查引号和逗号。')
  }
  if (!record(input)) throw new Error('请提供服务器配置对象。')
  const map = input.mcpServers ?? input.mcp_servers ?? input
  if (!record(map) || !Object.keys(map).length) throw new Error('请提供至少一个 MCP 服务器。')
  return Object.entries(map).map(([name, raw]) => {
    if (!name.trim() || name.trim() !== name || !record(raw))
      throw new Error('请检查服务器名称和配置。')
    const { type, headers, ...values } = raw
    const http = typeof values.url === 'string'
    if (
      type !== undefined &&
      !(http ? ['http', 'streamable-http'] : ['stdio']).includes(String(type))
    )
      throw new Error('仅支持 HTTP 和 stdio 传输。')
    if (headers !== undefined) {
      if (values.http_headers !== undefined) throw new Error('存在两组请求头，请合并后重试。')
      values.http_headers = headers
    }
    const transport = http ? 'http' : 'stdio'
    const allowed = new Set<string>([...transportFields[transport], 'description'])
    for (const [key, value] of Object.entries(values)) {
      if (!allowed.has(key)) throw new Error('包含当前连接不支持的字段，请检查传输方式与配置。')
      if (
        ['args', 'env_vars'].includes(key)
          ? !Array.isArray(value) || value.some(item => typeof item !== 'string')
          : ['http_headers', 'env_http_headers', 'env'].includes(key)
            ? !record(value) || Object.values(value).some(v => typeof v !== 'string')
            : typeof value !== 'string'
      )
        throw new Error('参数、请求头或变量格式有误。')
    }
    const config = values as CustomMcpConfig
    const draft = createMcpDraft(transport, config)
    if (http) draft.set('url', config.url!)
    else draft.set('command', config.command ?? '')
    if (config.bearer_token_env_var) draft.set('bearer_token_env_var', config.bearer_token_env_var)
    if (!draft.valid) throw new Error('请检查服务器地址、命令、变量和请求头。')
    return { name, config: { ...draft.config(), description: config.description } }
  })
}
