import { SearchError } from '../mcp/config.mjs'

export function buildSearchUrl(provider, query, limit) {
  const url = new URL(provider.url)
  for (const [key, value] of Object.entries(provider.request.extra_params)) {
    url.searchParams.set(key, String(value))
  }
  if (provider.adapter === 'searxng') url.searchParams.set('format', 'json')
  url.searchParams.set(provider.request.query_param, query)
  if (provider.request.limit_param)
    url.searchParams.set(provider.request.limit_param, String(limit))
  return url
}

function valueAt(value, path) {
  if (!path) return value
  let current = value
  for (const key of path.split('.')) {
    if (current === null || typeof current !== 'object' || !Object.hasOwn(current, key)) {
      return undefined
    }
    current = current[key]
  }
  return current
}

function textField(item, path) {
  const value = valueAt(item, path)
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new SearchError('invalid_response', 'A mapped search result field is not text.')
  }
  return value.trim()
}

function searchResult(item, fields) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new SearchError('invalid_response', 'The search service returned an invalid result item.')
  }
  const result = {
    title: textField(item, fields.title),
    url: textField(item, fields.url),
    snippet: textField(item, fields.snippet),
  }
  let url
  try {
    url = new URL(result.url)
  } catch {
    throw new SearchError(
      'invalid_response',
      'A search result does not contain a valid source URL.'
    )
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new SearchError('invalid_response', 'A search result contains an unsupported source URL.')
  }
  for (const name of ['content', 'published_at']) {
    if (!fields[name]) continue
    const value = textField(item, fields[name])
    if (value) result[name] = value
  }
  return result
}

export function normalizeSearchResults(data, provider, limit) {
  const items = valueAt(data, provider.response.items_path)
  if (!Array.isArray(items)) {
    throw new SearchError(
      'invalid_response',
      'The search response does not contain the configured results array.'
    )
  }
  const results = []
  for (let index = 0; index < Math.min(limit, items.length); index += 1) {
    results.push(searchResult(items[index], provider.response.fields))
  }
  return results
}
