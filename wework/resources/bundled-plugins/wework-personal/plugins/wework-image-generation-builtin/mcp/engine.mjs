import { constants } from 'node:fs'
import { mkdir, open, readFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { ImageError, imageErrorDetails, loadConfig, resolveProvider, serviceUrl } from './config.mjs'
import { buildRequest, normalizeResponse } from './providers.mjs'
import { inspectTransparency } from './transparency.mjs'

export const discovery = JSON.parse(
  await readFile(new URL('./discovery.json', import.meta.url), 'utf8')
)
const schemas = new Map(discovery.tools.map(tool => [tool.name, tool.inputSchema]))
const MAX_IMAGE_BYTES = 50 * 1024 * 1024
const MAX_RESPONSE_BYTES = 256 * 1024 * 1024

function imageType(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return ['image/png', 'png']
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['image/jpeg', 'jpg']
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
    return ['image/webp', 'webp']
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return ['image/gif', 'gif']
  throw new ImageError(
    'invalid_image',
    'Expected a PNG, JPEG, WebP or GIF image; the returned data is not a supported raster image.'
  )
}

async function readInput(filename, signal) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename))
    throw new ImageError('invalid_request', 'Input images must use absolute local paths.')
  let file
  try {
    signal.throwIfAborted()
    // Validate the opened descriptor without waiting for a special-file writer.
    file = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    signal.throwIfAborted()
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES)
      throw new ImageError(
        'invalid_image',
        'Input image exceeds the 50 MiB limit or is not a regular file.'
      )
    const bytes = await collectBytes(
      file.createReadStream({ autoClose: false, end: MAX_IMAGE_BYTES, signal }),
      MAX_IMAGE_BYTES
    )
    const [mime] = imageType(bytes)
    return {
      bytes,
      mime,
      name: path.basename(filename),
      dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    }
  } catch (error) {
    if (error instanceof ImageError) throw error
    throw new ImageError('input_unavailable', 'Cannot read an input image.')
  } finally {
    await file?.close()
  }
}

async function collectBytes(body, limit) {
  if (!body) throw new ImageError('invalid_response', 'Image service returned no response body.')
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.length
    if (size > limit)
      throw new ImageError('response_too_large', 'Image data exceeds the local size limit.')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readBounded(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel()
    throw new ImageError('response_too_large', 'Image data exceeds the local size limit.')
  }
  return collectBytes(response.body, limit)
}

async function imageBytes(item, provider, signal) {
  if (item.error)
    throw new ImageError('image_result_error', 'The provider reported a failed image result.')
  if (item.b64) {
    if (
      typeof item.b64 !== 'string' ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(item.b64) ||
      item.b64.length % 4 === 1
    )
      throw new ImageError('invalid_image', 'Invalid image base64 data.')
    const bytes = Buffer.from(item.b64, 'base64')
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES)
      throw new ImageError('invalid_image', 'Image is empty or exceeds the 50 MiB limit.')
    return bytes
  }
  let url
  try {
    url = new URL(item.url)
  } catch {
    throw new ImageError('invalid_image', 'Invalid image download URL.')
  }
  const query = url.search
  url.search = ''
  serviceUrl(url.href)
  if (url.protocol === 'http:' && url.origin !== new URL(provider.base_url).origin)
    throw new ImageError(
      'invalid_image',
      'Plain HTTP image downloads must use the configured provider origin.'
    )
  url.search = query
  try {
    const response = await fetch(url, { signal, redirect: 'error' })
    if (!response.ok) {
      await response.body?.cancel()
      throw new ImageError('download_failed', `Image download failed (HTTP ${response.status}).`)
    }
    return await readBounded(response, MAX_IMAGE_BYTES)
  } catch (error) {
    if (error instanceof ImageError || signal.aborted) throw error
    throw new ImageError('download_failed', 'Image download failed before the file could be saved.')
  }
}

function optionsFor(provider, args) {
  if (
    args.options !== undefined &&
    (!args.options || typeof args.options !== 'object' || Array.isArray(args.options))
  )
    throw new ImageError('invalid_request', 'options must be an object.')
  const options = { ...provider.defaults, ...args.options }
  const reserved = [
    'model',
    'prompt',
    'image',
    'images',
    'mask',
    'api_key',
    'base_url',
    'headers',
    'Authorization',
  ]
  if (reserved.some(key => Object.hasOwn(options, key)))
    throw new ImageError(
      'invalid_request',
      'Connection settings and input images do not belong in image options.'
    )
  if (options.n !== undefined && (!Number.isInteger(options.n) || options.n < 1))
    throw new ImageError('invalid_request', 'n must be a positive integer.')
  if (options.stream === true)
    throw new ImageError(
      'unsupported_option',
      'This plugin saves completed images; streaming output is not supported.'
    )
  if (
    provider.adapter !== 'json' &&
    typeof options.output_format === 'string' &&
    options.output_format.toLowerCase() === 'svg'
  )
    throw new ImageError(
      'unsupported_option',
      'This plugin saves raster images; SVG output is not supported.'
    )
  return options
}

function endpoint(provider, requestPath) {
  if (
    typeof requestPath !== 'string' ||
    !requestPath.startsWith('/') ||
    requestPath.startsWith('//') ||
    requestPath.includes('..') ||
    requestPath.includes('?') ||
    requestPath.includes('#')
  )
    throw new ImageError(
      'invalid_config',
      'Operation path must be an absolute API path without query, fragment or parent traversal.'
    )
  return new URL(`${provider.base_url.replace(/\/$/, '')}${requestPath}`)
}

async function saveImage(bytes, directory, signal) {
  const [, extension] = imageType(bytes)
  signal.throwIfAborted()
  const filename = path.join(directory, `${randomUUID()}.${extension}`)
  const file = await open(filename, 'wx', 0o600)
  try {
    await file.writeFile(bytes, { signal })
    signal.throwIfAborted()
  } catch (error) {
    await file.close()
    await unlink(filename).catch(() => {})
    throw error
  }
  await file.close()
  return { path: filename, mime_type: imageType(bytes)[0], bytes: bytes.length }
}

function imagePresentation(image, result, requestedPrompt) {
  const revised = result.revisedPrompt
  const hasRevisedPrompt = typeof revised === 'string' && revised.trim().length > 0
  const prompt = hasRevisedPrompt ? revised : requestedPrompt
  const titleEntities = {
    '&': '&amp;',
    '"': '&quot;',
    '<': '&lt;',
    '>': '&gt;',
    '\\': '&#92;',
    '\r': '&#13;',
    '\n': '&#10;',
    '\t': '&#9;',
  }
  const title = prompt.replace(/[&"<>\\\r\n\t]/g, character => titleEntities[character])
  const destination = pathToFileURL(image.path).href
  return {
    ...image,
    prompt,
    prompt_source: hasRevisedPrompt ? 'provider_revised' : 'request',
    markdown: `![Generated image](<${destination}> "${title}")`,
  }
}

export async function runImage(operation, args, cancellation) {
  const images = []
  let generationState = 'not_started'
  let timer
  let signal = cancellation
  let abort
  try {
    const schema = typeof operation === 'string' && schemas.get(`${operation}_image`)
    if (!schema) throw new ImageError('invalid_request', 'Unknown image operation.')
    if (
      !args ||
      typeof args !== 'object' ||
      Array.isArray(args) ||
      typeof args.prompt !== 'string' ||
      !args.prompt.trim()
    )
      throw new ImageError('invalid_request', 'A non-empty image prompt is required.')
    if (Object.keys(args).some(key => !Object.hasOwn(schema.properties, key)))
      throw new ImageError(
        'invalid_request',
        `Allowed top-level fields are ${Object.keys(schema.properties).join(', ')}. Put image parameters under options, e.g. {"options":{"size":"1024x1024"}}. Keep connection settings in plugin configuration.`
      )
    if (
      args.output_directory !== undefined &&
      (typeof args.output_directory !== 'string' || !path.isAbsolute(args.output_directory))
    )
      throw new ImageError('invalid_request', 'output_directory must be an absolute path.')
    if (args.mask !== undefined && (typeof args.mask !== 'string' || !args.mask))
      throw new ImageError('invalid_request', 'mask must be an absolute local image path.')
    const config = await loadConfig({ requireExplicitFile: true })
    const provider = await resolveProvider(config, args.provider)
    const controller = new AbortController()
    abort = () => controller.abort()
    cancellation?.addEventListener('abort', abort, { once: true })
    if (cancellation?.aborted) controller.abort()
    timer = setTimeout(abort, provider.timeout_seconds * 1000)
    signal = controller.signal
    const inputs = []
    if (operation === 'edit') {
      if (!Array.isArray(args.images) || !args.images.length)
        throw new ImageError('invalid_request', 'Editing requires at least one local input image.')
      for (const filename of args.images) inputs.push(await readInput(filename, signal))
    }
    const mask = args.mask ? await readInput(args.mask, signal) : undefined
    const options = optionsFor(provider, args)
    const request = buildRequest(provider, {
      operation,
      prompt: args.prompt,
      options,
      images: inputs,
      mask,
    })
    const url = endpoint(provider, request.path)
    const directory =
      args.output_directory || config.output_directory || path.join(homedir(), 'Pictures', 'WeWork')
    if (!path.isAbsolute(directory))
      throw new ImageError('invalid_request', 'output_directory must be an absolute path.')
    await mkdir(directory, { recursive: true })
    signal.throwIfAborted()
    const headers = new Headers(provider.headers)
    for (const [name, value] of Object.entries(request.headers)) headers.set(name, value)
    if (request.body instanceof FormData) headers.delete('content-type')
    generationState = 'unknown'
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: request.body,
      signal,
      redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new ImageError(
        'generation_http_error',
        `Image service rejected the request (HTTP ${response.status}). Check provider configuration and parameters locally.`
      )
    }
    const bytes = await readBounded(response, MAX_RESPONSE_BYTES)
    let payload
    try {
      payload = JSON.parse(bytes.toString('utf8'))
    } catch {
      throw new ImageError('invalid_response', 'Image service did not return JSON.')
    }
    generationState = 'completed'
    const results = normalizeResponse(provider, payload)
    let failed = 0
    let firstFailure
    let transparencyUnconfirmed = 0
    for (const [index, item] of results.entries()) {
      try {
        const bytes = await imageBytes(item, provider, signal)
        const image = imagePresentation(
          await saveImage(bytes, directory, signal),
          item,
          args.prompt
        )
        if (options.background === 'transparent') {
          image.transparency = inspectTransparency(bytes, image.mime_type)
          if (image.transparency.status !== 'present') transparencyUnconfirmed += 1
        }
        images.push(image)
      } catch (error) {
        if (signal.aborted) throw error
        failed += 1
        firstFailure ??= {
          index: index + 1,
          code: error instanceof ImageError ? error.code : 'filesystem_error',
        }
      }
    }
    if (failed)
      throw new ImageError(
        'image_save_failed',
        `${failed} image result(s) could not be saved. First failure: result ${firstFailure.index}, category ${firstFailure.code}. Keep the saved images; do not automatically regenerate.`
      )
    if (transparencyUnconfirmed)
      throw new ImageError(
        'transparency_not_confirmed',
        `${transparencyUnconfirmed} saved image result(s) did not have confirmed transparent pixels. Inspect each image's transparency metadata. Keep the saved images; do not automatically regenerate.`
      )
    return { status: 'completed', generation_state: generationState, provider: provider.id, images }
  } catch (error) {
    return {
      status: images.length ? 'partial' : 'failed',
      generation_state: generationState,
      images,
      error: signal?.aborted
        ? {
            code: cancellation?.aborted ? 'cancelled' : 'timeout',
            message:
              'Image operation stopped. The provider may have accepted it; do not automatically regenerate.',
          }
        : imageErrorDetails(error, {
            code: 'image_request_failed',
            message:
              'Image operation failed. Inspect local configuration; do not automatically regenerate after an uncertain result.',
          }),
    }
  } finally {
    clearTimeout(timer)
    if (abort) cancellation?.removeEventListener('abort', abort)
  }
}
