import {
  CONNECTOR_AUTH_TEXT_LIMIT,
  connectorAuthText,
  resolveConnectorAuthTarget,
  type ConnectorAuthHint,
} from '@wegent/collaboration/connector-auth'
import type { WorkbenchMessage } from '@/types/workbench'

const authCode = /^(?:connector_auth_required|need_login)$/i

function structuredHint(value: unknown, depth = 0): ConnectorAuthHint | null {
  if (depth > 5 || value == null) return null
  if (typeof value === 'string') {
    const input = value.trim()
    if (
      (!input.startsWith('{') && !input.startsWith('[')) ||
      input.length > CONNECTOR_AUTH_TEXT_LIMIT
    )
      return null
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
    return resolveConnectorAuthTarget(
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
    (text === undefined
      ? null
      : (structuredHint(text) ?? connectorAuthText(source, text)?.hint ?? null))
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
      (text === undefined
        ? null
        : (structuredHint(text) ?? connectorAuthText(block, text)?.hint ?? null))
    )
  }
  return stringAuthHint(block, text, output)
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
      const hint = resolveConnectorAuthTarget(
        item.pluginKey,
        item.connectorSlug,
        undefined,
        item.marketplaceId
      )
      if (!hint) continue
      if (item.sdkRejection) hint.sdkRejection = item.sdkRejection
      hints.push(hint)
    }
    const [hint, ...alternatives] = hints
    return hint ? { message, hint, alternatives } : null
  }

  const error = message.error
  let hint = error
    ? (structuredHint(error) ?? connectorAuthText(message, error)?.hint ?? null)
    : null
  const blocks = message.blocks
  if (blocks) {
    for (let index = blocks.length - 1; index >= 0 && !hint; index--) {
      hint = blockAuthHint(blocks[index])
    }
  }
  hint ??= stringAuthHint(message, message.content)
  return hint ? { message, hint } : null
}
