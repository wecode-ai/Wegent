import type { Link, Nodes, PhrasingContent, Root, Text } from 'mdast'

export interface CommentMentionTarget {
  type?: 'user' | 'agent'
  id?: string
  label: string
}

interface CompiledMentions {
  byLabel: Map<string, CommentMentionTarget>
  pattern: RegExp
}

const skipParentTypes = new Set([
  'link',
  'linkReference',
  'definition',
  'image',
  'imageReference',
  'code',
  'inlineCode',
  'html',
  'math',
  'inlineMath',
])
const bareUrlPattern = /(?:https?:\/\/|www\.)[^\s<>()[\]]+/gi
const precedingBlockedPattern = /[A-Za-z0-9_.-]/
const followingBlockedPattern = /[A-Za-z0-9_-]/
const asciiCharPattern = /[A-Za-z0-9]/
const asciiLetterPattern = /[A-Za-z]/

const compiledCache = new WeakMap<readonly CommentMentionTarget[], CompiledMentions | null>()

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function encodeMentionIdentifier(value: string): string {
  return encodeURIComponent(value).replace(/\(/g, '%28').replace(/\)/g, '%29')
}

function compileMentions(mentions?: readonly CommentMentionTarget[]): CompiledMentions | null {
  if (!mentions?.length) return null
  if (compiledCache.has(mentions)) return compiledCache.get(mentions) ?? null
  const byLabel = new Map<string, CommentMentionTarget>()
  for (const mention of mentions) {
    const label = mention?.label?.replace(/[\r\n]+/g, ' ').trim()
    if (!label || byLabel.has(label)) continue
    byLabel.set(label, {
      type: mention.type === 'agent' ? 'agent' : 'user',
      id: mention.id,
      label,
    })
  }
  if (!byLabel.size) {
    compiledCache.set(mentions, null)
    return null
  }
  const sorted = [...byLabel.keys()].sort((left, right) => right.length - left.length)
  const compiled: CompiledMentions = {
    byLabel,
    pattern: new RegExp(`@(${sorted.map(escapeRegex).join('|')})`, 'g'),
  }
  compiledCache.set(mentions, compiled)
  return compiled
}

/** Check whether a shared mention list already indexes every label/type/id in `extra` without reallocating. */
export function mentionsCoverTargets(
  base: readonly CommentMentionTarget[],
  extra: readonly CommentMentionTarget[]
): boolean {
  const compiled = compileMentions(base)
  if (!compiled) return extra.length === 0
  for (const target of extra) {
    const label = target?.label?.replace(/[\r\n]+/g, ' ').trim()
    if (!label) continue
    const existing = compiled.byLabel.get(label)
    const targetType = target.type === 'agent' ? 'agent' : 'user'
    if (!existing || existing.type !== targetType || (target.id && existing.id !== target.id)) {
      return false
    }
  }
  return true
}

function isValidMentionBoundary(
  source: string,
  start: number,
  end: number,
  label: string
): boolean {
  if (start > 0 && precedingBlockedPattern.test(source[start - 1])) {
    return false
  }
  if (end < source.length) {
    const nextChar = source[end]
    if (followingBlockedPattern.test(nextChar)) return false
    if (
      nextChar === '.' &&
      asciiCharPattern.test(label[label.length - 1]) &&
      end + 1 < source.length &&
      asciiLetterPattern.test(source[end + 1])
    ) {
      return false
    }
  }
  return true
}

function splitTextNode(value: string, compiled: CompiledMentions): PhrasingContent[] | null {
  if (!value.includes('@')) return null
  const parts = splitPlainTextMentionsWithCompiled(value, compiled)
  if (!parts.some(part => part.mention)) return null
  return parts.map((part): PhrasingContent => {
    if (!part.mention) {
      return { type: 'text', value: part.text } satisfies Text
    }
    const scheme = part.mention.type === 'agent' ? 'wework-agent' : 'wework-member'
    const identifier = encodeMentionIdentifier(part.mention.id || part.mention.label)
    return {
      type: 'link',
      url: `${scheme}://${identifier}`,
      children: [{ type: 'text', value: part.text }],
    } satisfies Link
  })
}

/**
 * Remark plugin that upgrades verified `@label` text nodes into `wework-member://`
 * or `wework-agent://` link AST nodes after GFM and math plugins have already
 * parsed code, HTML, autolinks, tables, and formulas.
 */
export function createRemarkCommentMentions(mentions?: readonly CommentMentionTarget[]) {
  const compiled = compileMentions(mentions)
  return function remarkCommentMentions() {
    if (!compiled) return
    return (tree: Root) => {
      const visit = (node: Nodes) => {
        if (skipParentTypes.has(node.type) || !('children' in node) || !Array.isArray(node.children)) {
          return
        }
        const children = node.children as Nodes[]
        let nextChildren: Nodes[] | null = null
        for (let index = 0; index < children.length; index += 1) {
          const child = children[index]
          if (child.type === 'text') {
            const replacement = splitTextNode(child.value, compiled)
            if (replacement) {
              if (!nextChildren) nextChildren = children.slice(0, index)
              nextChildren.push(...replacement)
              continue
            }
          } else {
            visit(child)
          }
          if (nextChildren) nextChildren.push(child)
        }
        if (nextChildren) {
          ;(node as { children: Nodes[] }).children = nextChildren
        }
      }
      visit(tree)
    }
  }
}

export interface PlainTextMentionPart {
  text: string
  mention?: CommentMentionTarget
}

function collectBareUrlRanges(source: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = []
  if (!source.includes('http') && !source.includes('www.') && !source.includes('WWW.')) {
    return ranges
  }
  bareUrlPattern.lastIndex = 0
  for (const match of source.matchAll(bareUrlPattern)) {
    const start = match.index
    if (start !== undefined) {
      ranges.push({ start, end: start + match[0].length })
    }
  }
  return ranges
}

function splitPlainTextMentionsWithCompiled(
  content: string,
  compiled: CompiledMentions
): PlainTextMentionPart[] {
  const skipped = collectBareUrlRanges(content)
  const parts: PlainTextMentionPart[] = []
  const pattern = new RegExp(compiled.pattern.source, 'g')
  let cursor = 0
  let skipIndex = 0

  for (const match of content.matchAll(pattern)) {
    const start = match.index ?? 0
    const end = start + match[0].length
    while (skipIndex < skipped.length && skipped[skipIndex].end <= start) {
      skipIndex += 1
    }
    const blockingUrl = skipped[skipIndex]
    if (blockingUrl && blockingUrl.start <= start && start < blockingUrl.end) {
      continue
    }
    const label = match[1]
    if (!isValidMentionBoundary(content, start, end, label)) continue
    const target = compiled.byLabel.get(label)
    if (!target) continue
    if (start > cursor) {
      parts.push({ text: content.slice(cursor, start) })
    }
    parts.push({ text: match[0], mention: target })
    cursor = end
  }
  if (cursor < content.length) {
    parts.push({ text: content.slice(cursor) })
  }
  return parts.length ? parts : [{ text: content }]
}

/** Splits plain text into regular spans and verified `@label` mention chips, skipping bare URLs. */
export function splitPlainTextMentions(
  content: string,
  mentions?: readonly CommentMentionTarget[]
): PlainTextMentionPart[] {
  if (!content || !content.includes('@') || !mentions?.length) {
    return content ? [{ text: content }] : []
  }
  const compiled = compileMentions(mentions)
  if (!compiled) return [{ text: content }]
  return splitPlainTextMentionsWithCompiled(content, compiled)
}
