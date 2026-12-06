import { readFile } from 'node:fs/promises'
import { configStatus, SearchError } from './config.mjs'
import { runSearch, searchFailure } from '../search/engine.mjs'

const { serverInfo, protocolVersions, tools } = JSON.parse(
  await readFile(new URL('./discovery.json', import.meta.url), 'utf8')
)
const MAX_FRAME_BYTES = 1024 * 1024

const active = new Map()
const write = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })
const textResult = value => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  isError: value.status === 'failed' || Boolean(value.error),
})

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    return fail(message?.id ?? null, -32600, 'Invalid request')
  }
  if (message.method === 'notifications/cancelled') {
    active.get(message.params?.requestId)?.abort()
    return
  }
  if (message.id === undefined) return
  const id = message.id
  if (id !== null && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) {
    return fail(null, -32600, 'Invalid request ID')
  }
  if (active.has(id)) return fail(id, -32600, 'Request ID already active')
  if (message.method === 'initialize') {
    return write({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: protocolVersions.includes(message.params?.protocolVersion)
          ? message.params.protocolVersion
          : protocolVersions[0],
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
    let result
    if (name === 'get_search_configuration') {
      if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) {
        throw new SearchError(
          'invalid_request',
          'Configuration inspection does not accept arguments.'
        )
      }
      result = await configStatus()
    } else {
      result = await runSearch(args, controller.signal)
    }
    write({ jsonrpc: '2.0', id, result: textResult(result) })
  } catch (error) {
    write({ jsonrpc: '2.0', id, result: textResult(searchFailure(error)) })
  } finally {
    active.delete(id)
  }
}

function dispatch(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return fail(null, -32700, 'Parse error')
  }
  void handle(message).catch(() => fail(message?.id ?? null, -32603, 'Internal error'))
}

const frame = Buffer.alloc(MAX_FRAME_BYTES)
let frameBytes = 0
let dropping = false
function receive(chunk) {
  let start = 0
  while (start < chunk.length) {
    const end = chunk.indexOf(10, start)
    const boundary = end < 0 ? chunk.length : end
    const part = chunk.subarray(start, boundary)
    if (!dropping) {
      if (frameBytes + part.length > MAX_FRAME_BYTES) {
        dropping = true
        frameBytes = 0
        fail(null, -32600, 'Request exceeds 1 MiB')
      } else if (part.length) {
        part.copy(frame, frameBytes)
        frameBytes += part.length
      }
    }
    if (end < 0) break
    if (!dropping) dispatch(frame.toString('utf8', 0, frameBytes))
    frameBytes = 0
    dropping = false
    start = end + 1
  }
}
process.stdin.on('data', receive)
process.stdin.on('end', () => {
  if (!dropping && frameBytes) dispatch(frame.toString('utf8', 0, frameBytes))
  stop()
})

function stop() {
  for (const controller of active.values()) controller.abort()
  frameBytes = 0
  process.stdin.destroy()
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
