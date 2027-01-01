import { readFile } from 'node:fs/promises'
import { loadConfig, resolveProvider, SearchError, searchErrorDetails } from '../mcp/config.mjs'
import { buildSearchUrl, normalizeSearchResults } from './providers.mjs'

export const discovery = JSON.parse(
  await readFile(new URL('../mcp/discovery.json', import.meta.url), 'utf8')
)
const { properties } = discovery.tools.find(tool => tool.name === 'web_search').inputSchema
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_QUERY_BYTES = 64 * 1024

function validateArguments(args) {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some(key => !Object.hasOwn(properties, key))
  ) {
    throw new SearchError(
      'invalid_request',
      `Use an object with only ${Object.keys(properties).join(', ')}. Keep connection settings in plugin configuration.`
    )
  }
  if (
    typeof args.query !== 'string' ||
    !args.query.trim() ||
    Buffer.byteLength(args.query, 'utf8') > MAX_QUERY_BYTES
  ) {
    throw new SearchError('invalid_request', 'query must be non-empty text of at most 64 KiB.')
  }
  if (
    args.max_results !== undefined &&
    (!Number.isSafeInteger(args.max_results) || args.max_results < properties.max_results.minimum)
  ) {
    throw new SearchError(
      'invalid_request',
      `max_results must be an integer of at least ${properties.max_results.minimum}. Omit it to use the provider limit.`
    )
  }
  if (args.provider !== undefined && (typeof args.provider !== 'string' || !args.provider.trim())) {
    throw new SearchError('invalid_request', 'provider must name a configured profile.')
  }
}

async function readResponse(response) {
  if (Number(response.headers.get('content-length')) > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw new SearchError('response_too_large', 'The search response exceeds the 8 MiB limit.')
  }
  if (!response.body) {
    throw new SearchError('invalid_response', 'The search service returned no response body.')
  }
  const chunks = []
  let length = 0
  for await (const chunk of response.body) {
    length += chunk.length
    if (length > MAX_RESPONSE_BYTES) {
      throw new SearchError('response_too_large', 'The search response exceeds the 8 MiB limit.')
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
  } catch {
    throw new SearchError('invalid_response', 'The search service did not return valid JSON.')
  }
}

async function executeSearch(provider, query, limit, signal) {
  const response = await fetch(buildSearchUrl(provider, query, limit), {
    method: 'GET',
    headers: provider.headers,
    redirect: 'manual',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status >= 300 && response.status < 400) {
      throw new SearchError('redirect_refused', 'The search service redirected the request.')
    }
    throw new SearchError('search_failed', `The search service returned HTTP ${response.status}.`)
  }
  return normalizeSearchResults(await readResponse(response), provider, limit)
}

export async function runSearch(args, signal, { configFile } = {}) {
  validateArguments(args)
  const controller = new AbortController()
  let timedOut = false
  let timer
  const cancel = () => controller.abort()
  const checkCancelled = () => {
    if (signal?.aborted) throw new SearchError('cancelled', 'The search request was cancelled.')
  }
  try {
    checkCancelled()
    const config = await loadConfig({ configFile })
    checkCancelled()
    const provider = await resolveProvider(config, args.provider)
    checkCancelled()
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, provider.timeoutSeconds * 1000)
    signal?.addEventListener('abort', cancel, { once: true })
    const limit = Math.min(args.max_results ?? provider.maxResults, provider.maxResults)
    const results = await executeSearch(provider, args.query, limit, controller.signal)
    return {
      provider: provider.id,
      query: args.query,
      effective_max_results: limit,
      retrieved_at: new Date().toISOString(),
      results,
    }
  } catch (error) {
    checkCancelled()
    if (timedOut)
      throw new SearchError('timeout', 'The search service did not finish before timeout.')
    if (error instanceof SearchError) throw error
    throw new SearchError('connection_failed', 'Cannot connect to the configured search service.')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', cancel)
  }
}

export function searchFailure(error) {
  return { status: 'failed', results: [], error: searchErrorDetails(error) }
}
