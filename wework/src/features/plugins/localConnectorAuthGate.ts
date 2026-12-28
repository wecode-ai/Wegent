import { collectMarkdownLiteralRanges } from '@wegent/collaboration/markdown/composerReferenceMarkdown'
import { isGitlabCliTarget } from '@/api/local/gitlabCli'
import type { WorkbenchMessage } from '@/types/workbench'

const TEXT_LIMIT = 64 * 1024
const authCode = /^(?:connector_auth_required|need_login)$/i
const marker = /^[ \t]*(?:[-*+] +)?`?(?:connector_auth_required|need_login)`?(?=[ \t\r\n]|$)/gim
const field =
  /^[ \t]*(?:[-*+] +)?`?(pluginKey|connectorSlug|instance)`?[ \t]*[:=][ \t]*`?([^\s`,"<>]+)`?(?=[ \t\r\n]|$)/i

export interface ConnectorAuthHint {
  pluginKey: string | null
  connectorSlug: string
  displayName: string
  marketplaceId?: string
  sdkRejection?: string
  instance?: string
}

function resolveTarget(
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
    if (!isGitlabCliTarget({ ...target, pluginKey })) return null
  }
  return target
}

function structuredHint(value: unknown, depth = 0): ConnectorAuthHint | null {
  if (depth > 5 || value == null) return null
  if (typeof value === 'string') {
    const input = value.trim()
    if ((!input.startsWith('{') && !input.startsWith('[')) || input.length > TEXT_LIMIT) return null
    try {
      return structuredHint(JSON.parse(input), depth + 1)
    } catch {
      return null
    }
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hint = structuredHint(entry, depth + 1)
      if (hint) return hint
    }
    return null
  }
  if (typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if ([record.error, record.code].some(code => typeof code === 'string' && authCode.test(code))) {
    const target =
      record.authTarget && typeof record.authTarget === 'object'
        ? (record.authTarget as Record<string, unknown>)
        : record
    return resolveTarget(
      target.pluginKey ?? target.plugin_key,
      target.connectorSlug ?? target.connector_slug,
      target.instance
    )
  }
  for (const key of [
    'error',
    'data',
    'result',
    'cause',
    'response',
    'content',
    'text',
    'output',
    'stderr',
  ]) {
    const hint = structuredHint(record[key], depth + 1)
    if (hint) return hint
  }
  return null
}

function textHint(text: string): ConnectorAuthHint | null {
  // Ordinary stream updates have no protocol record. Avoid materializing matches.
  if (text.length > TEXT_LIMIT || text.search(marker) < 0) return null
  const literals = collectMarkdownLiteralRanges(text)
  for (const match of text.matchAll(marker)) {
    const start = match.index
    const end = start + match[0].length
    // Individually backticked protocol atoms are allowed, but code blocks and
    // inline examples containing a whole record are not.
    if (literals.some(range => range.start <= start && range.end > end)) continue
    let cursor = end
    const fields = new Map<string, string>()
    while (cursor < text.length) {
      const next = cursor + (text.slice(cursor).match(/^\s*/)?.[0].length ?? 0)
      const entry = text.slice(next).match(field)
      if (!entry) break
      cursor = next + entry[0].length
      if (literals.some(range => range.start <= next && range.end > cursor)) break
      const key = entry[1].toLowerCase()
      if (fields.has(key)) return null
      fields.set(key, entry[2])
    }
    const hint = resolveTarget(
      fields.get('pluginkey'),
      fields.get('connectorslug'),
      fields.get('instance')
    )
    if (hint) return hint
  }
  return null
}

type MessageBlock = NonNullable<WorkbenchMessage['blocks']>[number]
const stringHints = new WeakMap<
  MessageBlock | WorkbenchMessage,
  {
    toolOutput: string | null | undefined
    text: string | undefined
    hint: ConnectorAuthHint | null
  }
>()

// Adjacent transcript updates inspect the same message as both the new and
// previous tail. Reuse the result only while its inspected strings still match.
function stringAuthHint(
  source: MessageBlock | WorkbenchMessage,
  text: string | undefined,
  toolOutput?: string | null
): ConnectorAuthHint | null {
  const cached = stringHints.get(source)
  if (cached && cached.toolOutput === toolOutput && cached.text === text) return cached.hint
  const hint =
    structuredHint(toolOutput) ??
    (text === undefined ? null : (structuredHint(text) ?? textHint(text)))
  stringHints.set(source, { toolOutput, text, hint })
  return hint
}

function blockAuthHint(block: MessageBlock): ConnectorAuthHint | null {
  const output = 'toolOutput' in block ? block.toolOutput : undefined
  const text = block.type === 'text' ? block.content : undefined
  if (output == null && text === undefined) return null
  // Structured outputs can be supplied by connectors as objects. Only reuse a
  // result when both inspected inputs are immutable strings or absent.
  if (output != null && typeof output !== 'string') {
    return (
      structuredHint(output) ??
      (text === undefined ? null : (structuredHint(text) ?? textHint(text)))
    )
  }
  return stringAuthHint(block, text, output)
}

function nativeCacheSegment(value: unknown): value is string {
  return typeof value === 'string' && value !== '.' && value !== '..' && /^[\w.+-]+$/.test(value)
}

export function latestConnectorAuthMessage(messages: WorkbenchMessage[]): {
  message: WorkbenchMessage
  hint: ConnectorAuthHint
  alternatives?: ConnectorAuthHint[]
} | null {
  const message = messages.at(-1)
  if (!message || (message.role !== 'assistant' && message.role !== 'system')) return null

  const native = message.connectorAuth
  if (native) {
    const hints: ConnectorAuthHint[] = []
    const additional = Array.isArray(native.alternatives) ? native.alternatives.slice(0, 7) : []
    for (const item of [native, ...additional]) {
      if (item?.code !== 'connector_auth_required' || typeof item.marketplaceId !== 'string')
        continue
      const hint = resolveTarget(item.pluginKey, item.connectorSlug, undefined, item.marketplaceId)
      if (!hint) continue
      if (item.sdkRejection) hint.sdkRejection = item.sdkRejection
      hints.push(hint)
    }
    const [hint, ...alternatives] = hints
    return hint ? { message, hint, alternatives } : null
  }

  const error = message.error
  let hint = error ? (structuredHint(error) ?? textHint(error)) : null
  const blocks = message.blocks
  if (blocks) {
    for (let index = blocks.length - 1; index >= 0 && !hint; index--) {
      hint = blockAuthHint(blocks[index])
    }
  }
  hint ??= stringAuthHint(message, message.content)
  return hint ? { message, hint } : null
}
