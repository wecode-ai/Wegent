import { readFile } from 'node:fs/promises'
import readline from 'node:readline'
import { configStatus, ImageError } from './config.mjs'
import { runImage } from './engine.mjs'

const { serverInfo, tools } = JSON.parse(
  await readFile(new URL('./discovery.json', import.meta.url), 'utf8')
)

const active = new Map()
function write(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}
function fail(id, code, message) {
  write({ jsonrpc: '2.0', id, error: { code, message } })
}
function textResult(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    isError: value.status === 'failed' || value.status === 'partial',
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    return fail(message?.id ?? null, -32600, 'Invalid request')
  if (message.method === 'notifications/cancelled') {
    active.get(message.params?.requestId)?.abort()
    return
  }
  if (message.id === undefined) return
  const id = message.id
  if (id !== null && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id)))
    return fail(null, -32600, 'Invalid request ID')
  if (active.has(id)) return fail(id, -32600, 'Request ID already active')
  if (message.method === 'initialize') {
    return write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: message.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo,
      },
    })
  }
  if (message.method === 'ping') return write({ jsonrpc: '2.0', id, result: {} })
  if (message.method === 'tools/list') return write({ jsonrpc: '2.0', id, result: { tools } })
  if (message.method !== 'tools/call') return fail(id, -32601, 'Method not found')
  const name = message.params?.name
  if (!tools.some(tool => tool.name === name)) return fail(id, -32602, 'Unknown tool')
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const args = message.params?.arguments ?? {}
    if (
      name === 'image_generation_config' &&
      (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length)
    ) {
      throw new ImageError('invalid_request', 'Configuration inspection does not accept arguments.')
    }
    const result =
      name === 'image_generation_config'
        ? await configStatus({ requireExplicitFile: true })
        : await runImage(name === 'edit_image' ? 'edit' : 'generate', args, controller.signal)
    write({ jsonrpc: '2.0', id, result: textResult(result) })
  } catch (error) {
    write({
      jsonrpc: '2.0',
      id,
      result: textResult({
        status: 'failed',
        images: [],
        error: {
          code: error instanceof ImageError ? error.code : 'configuration_error',
          message:
            error instanceof ImageError ? error.message : 'Cannot inspect image configuration.',
        },
      }),
    })
  } finally {
    active.delete(id)
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
input.on('line', line => {
  if (Buffer.byteLength(line, 'utf8') > 1024 * 1024)
    return fail(null, -32600, 'Request exceeds 1 MiB')
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  void handle(message).catch(() => fail(message?.id ?? null, -32603, 'Internal error'))
})
function stop() {
  for (const controller of active.values()) controller.abort()
  input.close()
}
input.on('close', stop)
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
