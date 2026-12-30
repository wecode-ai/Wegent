import { requireValue, type Definition, type Source } from './contract'
import { checkPost } from './browserPost'

const reserved = new Set(['__proto__', 'prototype', 'constructor'])
export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function label(value: unknown, size = 100): asserts value is string {
  requireValue(
    typeof value === 'string' &&
      value.trim() === value &&
      value.length > 0 &&
      value.length <= size &&
      !/[\u0000-\u001f\u007f]/.test(value)
  )
}
function name(value: unknown): asserts value is string {
  label(value, 64)
  requireValue(/^[a-zA-Z][\w-]*$/.test(value) && !reserved.has(value))
}
function checkParameter(_: string, key: string) {
  requireValue(
    !/password|secret|authorization|credential|cookie|api[_.-]?key|token/i.test(key),
    'invalidURL'
  )
}
function endpoint(value: unknown, kind: 'read' | 'browser' | 'write') {
  label(value, 2048)
  requireValue(URL.canParse(value), 'invalidURL')
  const url = new URL(value)
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  requireValue(
    (url.protocol === 'https:' || (url.protocol === 'http:' && (kind === 'read' || local))) &&
      !url.username &&
      !url.password &&
      (!url.hash || (kind === 'browser' && /^#!?\//.test(url.hash))),
    'invalidURL'
  )
  url.searchParams.forEach(checkParameter)
  if (url.hash) {
    // A single-page app can route through its fragment. Inspect the route query as well.
    const route = url.hash.slice(1)
    const query = route.indexOf('?')
    if (query !== -1) new URLSearchParams(route.slice(query + 1)).forEach(checkParameter)
  }
}
function names(list: unknown) {
  requireValue(Array.isArray(list) && new Set(list).size === list.length)
  for (const key of list) label(key, 160)
}
export function checkSource(row: unknown): asserts row is Source {
  requireValue(record(row))
  name(row.id)
  if (row.kind === 'mcp' || row.kind === 'connector') label(row.tool, 256)
  if (row.auth !== undefined) requireValue(row.kind === 'mcp' && row.auth === 'device')
  if (row.kind === 'mcp') {
    const fields = new Set(['id', 'kind', 'url', 'tool', 'auth'])
    requireValue(Object.keys(row).every(key => fields.has(key)))
  }
  if (row.kind === 'connector') return label(row.connector, 256)
  const browser = row.kind === 'browser' || row.kind === 'table'
  requireValue(row.kind === 'mcp' || row.kind === 'http' || browser)
  endpoint(row.url, browser ? 'browser' : row.auth === 'device' ? 'write' : 'read')
  if (row.format !== undefined)
    requireValue(
      row.kind === 'http' &&
        ['json', 'text', 'response'].includes(String(row.format)) &&
        typeof row.format === 'string'
    )
  if (row.query !== undefined) {
    requireValue(row.kind === 'http' && Array.isArray(row.query))
    names(row.query)
    const fixed = new Set(new URL(row.url as string).searchParams.keys())
    for (const key of row.query) {
      checkParameter('', key)
      requireValue(!fixed.has(key), 'invalidURL')
    }
  }
  if (row.kind === 'browser')
    requireValue(
      row.access === undefined ||
        row.access === 'page' ||
        row.access === 'site' ||
        row.access === 'interact'
    )
  if (row.kind === 'table') {
    if (row.table !== undefined)
      requireValue(
        typeof row.table === 'number' && Number.isSafeInteger(row.table) && row.table >= 0
      )
    if (row.columns !== undefined) names(row.columns)
  }
}
/** Prepare immutable HTTP grants once for the run. Never forward the allowlist with requests. */
export function sourceGrant(source: Source) {
  if (source.kind !== 'http') return source
  const { id, kind, url } = source
  return {
    id,
    kind,
    url,
    format: source.format,
    allowed: new Set(source.query),
    fixed: new Set(new URL(url).searchParams.keys()),
  }
}

/** Only declared values can vary. The origin, path and fixed parameters stay unchanged. */
export function httpRequest(
  source: Extract<ReturnType<typeof sourceGrant>, { kind: 'http' }>,
  args: Record<string, unknown>
) {
  const entries = Object.entries(args)
  const { id, kind, allowed, fixed, format } = source
  const settings = format ? { format } : {}
  if (!entries.length) return { id, kind, url: source.url, ...settings }
  const url = new URL(source.url)
  const query = new URLSearchParams()
  for (const [key, value] of entries) {
    requireValue(allowed.has(key) && !fixed.has(key), 'arguments', source.id)
    requireValue(
      typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value),
      'arguments',
      source.id
    )
    query.append(key, String(value))
  }
  url.search = (url.search ? url.search + '&' : '') + query.toString()
  return { id, kind, url: url.href, ...settings }
}

function unique(list: unknown, check: (value: unknown) => void) {
  if (list === undefined) return
  requireValue(Array.isArray(list))
  const ids = new Set<string>()
  for (const entry of list) {
    check(entry)
    requireValue(!ids.has(entry.id))
    ids.add(entry.id)
  }
}
export function definition(value: unknown): Definition {
  requireValue(record(value) && value.version === 1)
  name(value.id)
  label(value.name)
  if (typeof value.program === 'string')
    requireValue(value.program.trim() && value.program.length <= 256 * 1024)
  else {
    requireValue(record(value.program))
    endpoint(value.program.url, 'read')
  }
  unique(value.sources, checkSource)
  let sources: Map<string, Source> | undefined
  unique(value.actions, row => {
    requireValue(record(row))
    name(row.id)
    if (row.kind === 'browserPost') {
      requireValue(typeof value.program === 'string')
      sources ??= new Map(
        (value.sources as Source[] | undefined)?.map(source => [source.id, source])
      )
      checkPost(row, sources)
    } else {
      requireValue(row.kind === undefined)
      endpoint(row.url, 'write')
    }
    requireValue(row.review === undefined || row.review === 'required')
  })
  if (value.collections !== undefined) names(value.collections)
  if (value.sdk) requireValue(typeof value.program === 'string')
  for (const flag of [value.model, value.issues, value.sdk])
    requireValue(flag === undefined || typeof flag === 'boolean')
  return value as unknown as Definition
}
export function requireCloudSources(def: Definition) {
  requireValue(
    !def.sources?.some(source => source.kind === 'table' || source.kind === 'browser'),
    'deviceCapability'
  )
}

export function parseDefinition(text: string) {
  requireValue(text.length <= 512 * 1024)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    requireValue(false)
  }
  return definition(raw)
}
