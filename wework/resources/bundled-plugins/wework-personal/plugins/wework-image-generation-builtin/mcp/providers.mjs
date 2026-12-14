import { Blob } from 'node:buffer'
import { imageAdapters, ImageError } from './config.mjs'
import { contextValue, templateReference } from './template-reference.mjs'

const JSON_HEADERS = { 'content-type': 'application/json' }

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function template(value, context) {
  if (typeof value === 'string') {
    const reference = templateReference(value)
    if (reference !== undefined) return contextValue(context, reference)
    if (value.includes('{{') || value.includes('}}')) {
      throw new ImageError(
        'invalid_config',
        'JSON adapter templates require whole-value references'
      )
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => template(item, context)).filter(item => item !== undefined)
  }
  if (record(value)) {
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) => {
        const resolved = template(item, context)
        return resolved === undefined ? [] : [[key, resolved]]
      })
    )
  }
  return value
}

function jsonRequest(path, body) {
  if (typeof path !== 'string' || !path.trim()) {
    throw new ImageError('invalid_config', 'Image adapter request path is missing')
  }
  if (!record(body))
    throw new ImageError('invalid_config', 'Image adapter JSON body must be an object')
  if (body.stream === true)
    throw new ImageError('unsupported_option', 'Streaming image generation is not supported')
  return { path, body: JSON.stringify(body), headers: { ...JSON_HEADERS } }
}

function multipartRequest(path, body, images, mask) {
  const form = new FormData()
  for (const [name, value] of Object.entries(body)) {
    if (value === undefined) continue
    form.append(name, typeof value === 'string' ? value : JSON.stringify(value))
  }
  for (const image of images) {
    form.append('image[]', new Blob([image.bytes], { type: image.mime }), image.name)
  }
  if (mask) form.append('mask', new Blob([mask.bytes], { type: mask.mime }), mask.name)
  return { path, body: form, headers: {} }
}

export function buildRequest(provider, input) {
  if (!['generate', 'edit'].includes(input.operation)) {
    throw new ImageError('invalid_request', 'Unknown image operation')
  }
  const options = input.options ?? {}
  if (!record(options)) throw new ImageError('invalid_request', 'Image options must be an object')
  if (options.stream === true)
    throw new ImageError('unsupported_option', 'Streaming image generation is not supported')
  const images = input.images ?? []
  const dataUrls = images.map(image => image.dataUrl)
  const body = { ...options, model: provider.model, prompt: input.prompt }
  const path =
    provider.paths?.[input.operation] ??
    (provider.adapter === 'seedream' || input.operation === 'generate'
      ? '/images/generations'
      : '/images/edits')

  if (provider.adapter === 'openai-images') {
    if (input.operation === 'generate') {
      if (images.length || input.mask) {
        throw new ImageError(
          'invalid_request',
          'OpenAI image generation does not accept edit inputs'
        )
      }
      return jsonRequest(path, body)
    }
    if (!images.length)
      throw new ImageError('invalid_request', 'Image editing requires an original image')
    if (provider.edit_encoding === 'json') {
      body.images = dataUrls.map(image_url => ({ image_url }))
      if (input.mask) body.mask = { image_url: input.mask.dataUrl }
      return jsonRequest(path, body)
    }
    if (provider.edit_encoding && provider.edit_encoding !== 'multipart') {
      throw new ImageError('invalid_config', 'Unknown OpenAI image edit encoding')
    }
    return multipartRequest(path, body, images, input.mask)
  }

  if (provider.adapter === 'seedream') {
    if (input.mask)
      throw new ImageError('unsupported_option', 'Seedream does not support mask editing')
    const { n } = options
    delete body.n
    if (n !== undefined && (!Number.isInteger(n) || n < 1)) {
      throw new ImageError('invalid_request', 'Seedream n must be a positive integer')
    }
    if (n > 1) {
      if (
        options.sequential_image_generation_options !== undefined &&
        !record(options.sequential_image_generation_options)
      ) {
        throw new ImageError(
          'invalid_request',
          'Seedream sequential image options must be an object'
        )
      }
      body.sequential_image_generation = 'auto'
      body.sequential_image_generation_options = {
        ...options.sequential_image_generation_options,
        max_images: n,
      }
    } else if (n === 1 && body.sequential_image_generation === 'auto') {
      body.sequential_image_generation = 'disabled'
      delete body.sequential_image_generation_options
    }
    if (dataUrls.length) body.image = dataUrls.length === 1 ? dataUrls[0] : dataUrls
    return jsonRequest(path, body)
  }

  if (provider.adapter === 'minimax-h3') {
    if (input.operation !== 'generate' || images.length || input.mask)
      throw new ImageError(
        'unsupported_operation',
        'MiniMax H3 supports text-to-image generation only'
      )
    if (options.n > 10)
      throw new ImageError('invalid_request', 'MiniMax H3 accepts up to 10 images per request')
    return jsonRequest(path, body)
  }

  if (provider.adapter === 'json') {
    const mapping = provider.mapping?.[input.operation]
    if (record(provider.mapping) && mapping === undefined)
      throw new ImageError(
        'unsupported_operation',
        'This provider does not support the requested image operation'
      )
    if (!record(mapping))
      throw new ImageError('invalid_config', 'JSON adapter request mapping is missing')
    const context = {
      ...options,
      prompt: input.prompt,
      model: provider.model,
      operation: input.operation,
      images: dataUrls,
      image: dataUrls[0],
      mask: input.mask?.dataUrl,
      options,
    }
    return jsonRequest(template(mapping.path, context), template(mapping.body, context))
  }
  throw new ImageError('invalid_config', 'Unknown image provider adapter')
}

export function normalizeResponse(provider, payload) {
  if (!imageAdapters.has(provider.adapter)) {
    throw new ImageError('invalid_config', 'Unknown image provider adapter')
  }
  const mapping = provider.adapter === 'json' ? provider.mapping?.response : undefined
  const items = contextValue(payload, mapping?.items ?? 'data')
  if (!Array.isArray(items) || !items.length) {
    throw new ImageError('invalid_response', 'Image response contains no image entries')
  }
  return items.map(item => {
    const b64 = contextValue(item, mapping?.b64 === undefined ? 'b64_json' : mapping.b64)
    const url = contextValue(item, mapping?.url === undefined ? 'url' : mapping.url)
    const revisedPrompt =
      mapping?.revised_prompt !== undefined
        ? contextValue(item, mapping.revised_prompt)
        : [contextValue(item, 'revised_prompt'), contextValue(item, 'revisedPrompt')].find(
            value => typeof value === 'string' && value.trim()
          )
    const image = {}
    if (typeof b64 === 'string' && b64.trim()) image.b64 = b64
    if (typeof url === 'string' && url.trim()) image.url = url
    if (typeof revisedPrompt === 'string' && revisedPrompt.trim())
      image.revisedPrompt = revisedPrompt
    if (record(item) && Object.hasOwn(item, 'error')) image.error = item.error
    if (!image.b64 && !image.url && !image.error) {
      image.error = 'Image response entry contains no image data or URL'
    }
    return image
  })
}
