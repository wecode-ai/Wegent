import { configStatus, ImageError } from '../mcp/config.mjs'
import { runImage } from '../mcp/engine.mjs'

const MAX_REQUEST_BYTES = 1024 * 1024
const FORBIDDEN_PARAMETERS = new Set([
  'identity',
  'user',
  'user_name',
  'username',
  'headers',
  'header_env',
  'model',
  'base_url',
  'baseurl',
  'api_key',
  'key',
  'authorization',
])
const controller = new AbortController()

function stop() {
  controller.abort()
  process.stdin.destroy()
}

async function readRequest() {
  if (process.stdin.isTTY)
    throw new ImageError('invalid_request', 'Provide one image request as JSON on standard input.')
  const chunks = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > MAX_REQUEST_BYTES)
      throw new ImageError('invalid_request', 'Image request exceeds the 1 MiB input limit.')
    chunks.push(chunk)
  }
  controller.signal.throwIfAborted()
  let request
  try {
    request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ImageError('invalid_request', 'Provide one valid JSON object on standard input.')
  }
  if (!request || typeof request !== 'object' || Array.isArray(request))
    throw new ImageError('invalid_request', 'Image request must be a JSON object.')
  if (
    Object.keys(request).some(key => FORBIDDEN_PARAMETERS.has(key.toLowerCase())) ||
    (request.options &&
      typeof request.options === 'object' &&
      Object.keys(request.options).some(key => FORBIDDEN_PARAMETERS.has(key.toLowerCase())))
  )
    throw new ImageError(
      'invalid_request',
      'Identity and connection settings must not be supplied as image request parameters.'
    )
  return request
}

async function main() {
  const [operation, ...extra] = process.argv.slice(2)
  if (extra.length || !['config', 'generate', 'edit'].includes(operation))
    throw new ImageError(
      'invalid_request',
      'Use image-generation.mjs config, generate or edit; image requests use standard input.'
    )
  if (operation === 'config') {
    const result = await configStatus({ requireExplicitFile: true })
    controller.signal.throwIfAborted()
    return result
  }
  return runImage(operation, await readRequest(), controller.signal)
}

process.on('SIGINT', stop)
process.on('SIGTERM', stop)
try {
  const result = await main()
  process.stdout.write(`${JSON.stringify(result)}\n`)
  if (result.status === 'failed' || result.status === 'partial') process.exitCode = 1
} catch (error) {
  process.stdout.write(
    `${JSON.stringify({
      status: 'failed',
      generation_state: 'not_started',
      images: [],
      error: {
        code: controller.signal.aborted
          ? 'cancelled'
          : error instanceof ImageError
            ? error.code
            : 'invalid_request',
        message: controller.signal.aborted
          ? 'Image operation cancelled before submission.'
          : error instanceof ImageError
            ? error.message
            : 'Cannot read the image request from standard input.',
      },
    })}\n`
  )
  process.exitCode = 1
} finally {
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
}
