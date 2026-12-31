import { collectMarkdownLiteralRanges } from '../markdown/composerReferenceMarkdown'
import { isGitlabCliTarget } from '@wegent/chat-core/git-access'

export const CONNECTOR_AUTH_TEXT_LIMIT = 64 * 1024
export const CONNECTOR_AUTH_CONTINUATION_PREFIX = 'runtime-retry-continuation-auth-'

export function isConnectorAuthContinuation(message: { role: string; id: string }): boolean {
  return message.role === 'user' && message.id.startsWith(CONNECTOR_AUTH_CONTINUATION_PREFIX)
}

const authCode = /connector_auth_required|need_login/i
const marker = new RegExp(
  String.raw`^[ \t]*(?:[-*+] +)?\x60?(?:${authCode.source})\x60?(?=[ \t\r\n]|$)`,
  'gim'
)
const field =
  /^[ \t]*(?:[-*+] +)?`?(pluginKey|connectorSlug|instance)`?[ \t]*[:=][ \t]*`?([^\s`,"<>]+)`?(?=[ \t\r\n]|$)/i

function nativeCacheSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && /^[\w.+-]+$/.test(value)
}

export interface ConnectorAuthHint {
  pluginKey: string | null
  connectorSlug: string
  displayName: string
  marketplaceId?: string
  sdkRejection?: string
  instance?: string
}

export function resolveConnectorAuthTarget(
  plugin: unknown,
  connector: unknown,
  instance: unknown,
  marketplaceId?: string
): ConnectorAuthHint | null {
  if (typeof connector !== 'string' || !/^[\w.:-]+$/.test(connector)) return null
  if (marketplaceId !== undefined) {
    if (
      !nativeCacheSegment(marketplaceId) ||
      !nativeCacheSegment(plugin) ||
      !/^[a-z0-9_-]{1,100}$/.test(connector)
    )
      return null
  } else if (plugin != null && (typeof plugin !== 'string' || !/^[\w.:@-]+$/.test(plugin)))
    return null
  const pluginKey = typeof plugin === 'string' ? plugin : null
  const target = {
    pluginKey,
    connectorSlug: connector,
    displayName: pluginKey ?? connector,
    ...(marketplaceId ? { marketplaceId } : {}),
    ...(typeof instance === 'string' ? { instance } : {}),
  }
  if (pluginKey === 'gitlab' && connector.startsWith('wework-gitlab-cli-')) {
    if (!isGitlabCliTarget(target)) return null
  }
  return target
}

interface AuthRecord {
  start: number
  end: number
  hint: ConnectorAuthHint | null
}

function unfinishedField(tail: string) {
  const fragment = tail.trimStart().match(/^(?:[-*+] +)?`?([a-z]*)`?(?:[ \t]*[:=][ \t]*`?)?$/i)
  return (
    fragment &&
    ['pluginkey', 'connectorslug', 'instance'].some(name =>
      name.startsWith(fragment[1].toLowerCase())
    )
  )
}

function parseRecords(text: string, streaming: boolean): AuthRecord[] {
  const records: AuthRecord[] = []
  const literals = collectMarkdownLiteralRanges(text)
  let literalIndex = 0
  const inLiteral = (start: number, end: number) => {
    while (literals[literalIndex]?.end <= start) literalIndex++
    const range = literals[literalIndex]
    return range && range.start <= start && range.end > end
  }
  for (const match of text.matchAll(marker)) {
    const start = match.index
    const end = start + match[0].length
    // Individually backticked protocol atoms are allowed, but code blocks and
    // inline examples containing a whole record are not.
    if (inLiteral(start, end)) continue
    let cursor = end
    const fields = new Map<string, string>()
    while (cursor < text.length) {
      const next = cursor + (text.slice(cursor).match(/^\s*/)?.[0].length ?? 0)
      const entry = text.slice(next).match(field)
      if (!entry) break
      if (inLiteral(next, next + entry[0].length)) break
      cursor = next + entry[0].length
      const key = entry[1].toLowerCase()
      if (fields.has(key)) return records
      fields.set(key, entry[2])
    }
    const hint = resolveConnectorAuthTarget(
      fields.get('pluginkey'),
      fields.get('connectorslug'),
      fields.get('instance')
    )
    // Hold only the unfinished protocol tail. Settlement restores incomplete
    // text, and an incomplete target can never initiate authorization.
    if (streaming && unfinishedField(text.slice(cursor))) {
      records.push({ start, end: text.length, hint })
      break
    }
    if (!hint) continue
    const separator = text
      .slice(cursor)
      .match(start === 0 ? /^(?:[ \t]*\r?\n)+|^[ \t]*/ : /^[ \t]*(?:\r?\n)?/)
    records.push({ start, end: cursor + (separator?.[0].length ?? 0), hint })
  }
  return records
}

export interface AuthText {
  hint: ConnectorAuthHint | null
  content: string
  records: AuthRecord[]
}

export function omitAuthRecords(text: string, records: { start: number; end: number }[]) {
  let content = ''
  let cursor = 0
  for (const record of records) {
    content += text.slice(cursor, record.start)
    cursor = record.end
  }
  return (content + text.slice(cursor)).trimEnd()
}

const projections = new WeakMap<
  object,
  { text: string; streaming: boolean; result: AuthText | null }
>()

/** Recovery and presentation share the record boundaries, never the mutable login state. */
export function connectorAuthText(source: { status?: string }, text: string): AuthText | null {
  const streaming = source.status === 'streaming'
  if (text.length > CONNECTOR_AUTH_TEXT_LIMIT) return null
  const cached = projections.get(source)
  if (cached?.text === text && cached.streaming === streaming) return cached.result
  // Recovery and rendering also share misses on ordinary replies.
  let result: AuthText | null = null
  if (text.includes('_') && authCode.test(text) && text.search(marker) >= 0) {
    const records = parseRecords(text, streaming)
    if (records.length) {
      result = { hint: records[0].hint, content: omitAuthRecords(text, records), records }
    }
  }
  projections.set(source, { text, streaming, result })
  return result
}
