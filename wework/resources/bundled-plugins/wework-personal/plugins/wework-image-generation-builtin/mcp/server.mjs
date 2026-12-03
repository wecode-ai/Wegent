import readline from 'node:readline'
import { configStatus, ImageError } from './config.mjs'
import { runImage } from './engine.mjs'

const properties = {
  prompt: { type: 'string', description: 'Describe the image or requested edit.' },
  provider: {
    type: 'string',
    description: 'Optional configured provider profile; omit to use the default.',
  },
  output_directory: {
    type: 'string',
    description:
      'Absolute output directory. Prefer a generated-images folder in the active task workspace; otherwise uses the configured folder or ~/Pictures/WeWork.',
  },
  options: {
    type: 'object',
    description:
      'Per-request provider image parameters such as size, n, quality, background, output_format or watermark. Supplied values override the same configured defaults; omitted values retain defaults. Translate explicit user requirements into these options, not just the prompt. For supported transparent output set background=transparent and output_format=png (or requested webp), overriding opaque/JPEG defaults for this call only. Connection settings are managed in plugin settings.',
  },
}

const tools = [
  {
    name: 'image_generation_config',
    description:
      'Inspect available plugin image provider profiles and credential readiness. Prefer an available native image tool unless the user explicitly selects this plugin or a configured provider; native generation does not require this configuration check. Never read or return credentials. Configure image services through Plugin configuration → Default configuration in plugin details.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'generate_image',
    description:
      'Generate and save images using a configured provider when no native image generation tool is available in the current task, or the user explicitly selects this plugin or a configured provider. Prefer an available native tool by default. Returns local image paths, not inline images. Display each saved image once in the final Markdown response. When transparent output is requested, inspect each image transparency result; a partial result preserves saved images but does not confirm the requirement. Transparent pixels alone do not prove background removal quality. This operation can incur provider charges. Never automatically retry or switch routes after errors, quota exhaustion, timeouts, cancellation, partial results or unknown outcomes.',
    inputSchema: { type: 'object', properties, required: ['prompt'], additionalProperties: false },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: 'edit_image',
    description:
      'Edit existing local images when no native tool supports the requested edit in the current task, or the user explicitly selects this plugin or a configured provider. Prefer an available native editing tool by default. Preserves originals and saves new files. Use source images from the user or prior results, rather than generating a replacement from scratch. When transparent output is requested, inspect each image transparency result; a partial result preserves saved images but does not confirm the requirement. Transparent pixels alone do not prove background removal quality. Display each result once; never automatically retry or switch routes after errors, quota exhaustion, timeouts, cancellation, partial results or unknown outcomes.',
    inputSchema: {
      type: 'object',
      properties: {
        ...properties,
        images: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Absolute local source image paths, in reference order.',
        },
        mask: {
          type: 'string',
          description:
            'Optional absolute local mask path for an adapter/model supporting masked edits.',
        },
      },
      required: ['prompt', 'images'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
]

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
        serverInfo: { name: 'wework-image-generation-builtin', version: '0.2.0' },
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
