// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import {
  collectMarkdownLinkUrls,
  collectMarkdownLiteralRanges,
} from '@wegent/collaboration/markdown/composerReferenceMarkdown'

export const CONNECTOR_AUTH_REQUIRED = 'connector_auth_required'

const AUTH_MARKER = /\bconnector_auth_required\b/
const FIELD = '`?(?:connectorSlug|pluginKey)`?\\s*[=:]\\s*`?[A-Za-z0-9_.:-]+`?'
const TOKEN = `(?:\`?connector_auth_required\`?|\`?need_login\`?|${FIELD})`
const PROTOCOL_LINE = new RegExp(`^[ \\t]*(?:[-*+>]\\s*)*${TOKEN}(?:[ \\t]+${TOKEN})*[ \\t]*$`)
const INLINE_MARKER = new RegExp(
  `\\bconnector_auth_required\\b(?:[ \\t]+need_login)?[ \\t]+${FIELD}(?:[ \\t]+(?:${FIELD}|need_login))*`,
  'g'
)
const SLUG = /connectorSlug`?\s*[=:]\s*`?([A-Za-z0-9_.:-]+)`?/
const CODE_ATOM = /^`[A-Za-z0-9_.:=-]+`$/
const CONNECTOR_OAUTH_URL = 'wegent://modal/connector-oauth'
const MARKDOWN_CLOSER_LINE = /^ {0,3}(?:`{3,}|~{3,}|-->)[ \t]*\r?\n/gm

interface MarkerLine {
  original: string
  visible: string
  protocol: boolean
}

/** Use the renderer's Markdown parser, including nested and incomplete code. */
function markerLines(text: string): MarkerLine[] {
  const literals = collectMarkdownLiteralRanges(text)
  let offset = 0
  let literalIndex = 0
  return text.split('\n').map(original => {
    const start = offset
    const end = start + original.length
    offset = end + 1
    while (literals[literalIndex]?.end <= start) literalIndex += 1
    let visible = original
    let wrappedAtoms = true
    for (let index = literalIndex; literals[index]?.start < end; index += 1) {
      const range = literals[index]
      const from = Math.max(range.start, start) - start
      const to = Math.min(range.end, end) - start
      visible = visible.slice(0, from) + ' '.repeat(to - from) + visible.slice(to)
      wrappedAtoms &&= CODE_ATOM.test(text.slice(range.start, range.end))
    }
    // Actual protocol output may wrap individual atoms in single backticks.
    // A complete code example or a fenced/indented block is never protocol.
    const protocol = wrappedAtoms && PROTOCOL_LINE.test(original)
    return { original, visible: protocol ? original : visible, protocol }
  })
}

/** Classify display removal and authorization links through the same context. */
function authorizationMarkers(text: string): { content: string; slugs: string[] } {
  if (!AUTH_MARKER.test(text)) return { content: text, slugs: [] }
  const lines = markerLines(text)
  const removed = new Set<number>()
  const replacements = new Map<number, string>()
  const slugs = new Set<string>()
  const captureSlug = (marker: string) => {
    const slug = marker.match(SLUG)?.[1]
    if (slug) slugs.add(slug)
  }
  for (const [index, line] of lines.entries()) {
    if (!AUTH_MARKER.test(line.visible)) continue
    if (line.protocol) {
      removed.add(index)
      captureSlug(line.visible)
    } else {
      let cleaned = line.original
      const matches = [...line.visible.matchAll(INLINE_MARKER)]
      if (!matches.length) continue
      matches.forEach(match => captureSlug(match[0]))
      for (const match of matches.reverse()) {
        const start = match.index ?? 0
        const left = cleaned.slice(0, start).trimEnd()
        const right = cleaned.slice(start + match[0].length).trimStart()
        cleaned = left + (left && right ? ' ' : '') + right
      }
      replacements.set(index, cleaned)
    }
    // Only adjacent standalone protocol fields belong to a preceding marker.
    // Unrelated prose, code examples and other paragraphs remain byte-exact.
    for (let next = index + 1; next < lines.length; next += 1) {
      const following = lines[next]
      if (!following.original.trim()) continue
      if (!following.protocol) break
      removed.add(next)
      captureSlug(following.visible)
    }
  }
  if (!removed.size && !replacements.size) return { content: text, slugs: [] }
  const kept = lines.flatMap((line, index) =>
    removed.has(index) ? [] : [replacements.get(index) ?? line.original]
  )
  if (removed.has(lines.length - 1)) {
    while (kept.at(-1)?.trim() === '') kept.pop()
  }
  return { content: kept.join('\n'), slugs: [...slugs] }
}

export function stripConnectorAuthMarkers(text: string): string {
  return authorizationMarkers(text).content
}

/** Return only a slug belonging to an actual authorization marker. */
export function connectorAuthSlug(text: string): string | null {
  return connectorAuthSlugs(text)[0] ?? null
}

export function connectorAuthSlugs(text: string): string[] {
  return authorizationMarkers(text).slugs
}

/** Ignore a closer written for the full answer when displaying a separate text block. */
export function standaloneConnectorAuthBlock(text: string, precedingBlocks: readonly string[]) {
  if (!precedingBlocks.length || !AUTH_MARKER.test(text)) return text
  const closer = [...text.matchAll(MARKDOWN_CLOSER_LINE)].at(-1)
  if (!closer) return text

  const before = text.slice(0, closer.index)
  const after = text.slice(closer.index + closer[0].length)
  if (!connectorAuthSlugs(after).length) return text

  const preceding = precedingBlocks.join('\n\n')
  const combined = `${preceding}\n\n${before}`
  if (
    !consumesAuthorizationSeparator(preceding) ||
    !consumesAuthorizationSeparator(combined) ||
    consumesAuthorizationSeparator(combined + closer[0]) ||
    consumesAuthorizationSeparator(before)
  ) {
    return text
  }
  return (before.trim() ? before : '') + after.trimStart()
}

function consumesAuthorizationSeparator(text: string): boolean {
  const probe = `${text}\n\nwegent-connector-authorization-probe`
  return collectMarkdownLiteralRanges(probe).some(
    range => range.start < text.length && range.end > text.length + 2
  )
}

export function connectorAuthLinkSlugs(content: string): string[] {
  const prefix = `${CONNECTOR_OAUTH_URL}?`
  if (!content.includes(prefix)) return []

  const linkedSlugs: string[] = []
  for (const href of collectMarkdownLinkUrls(content)) {
    if (!href.startsWith(prefix)) continue
    const slug = new URLSearchParams(href.slice(prefix.length)).get('slug')
    if (slug) linkedSlugs.push(slug)
  }
  return linkedSlugs
}

export function renderConnectorAuthLinks(
  text: string,
  authorizeLabel: string,
  linkedSlugs = new Set<string>()
): string {
  const { content, slugs } = authorizationMarkers(text)
  if (!slugs.length) return content
  for (const slug of connectorAuthLinkSlugs(content)) linkedSlugs.add(slug)

  const links = []
  for (const slug of slugs) {
    if (linkedSlugs.has(slug)) continue
    linkedSlugs.add(slug)
    links.push(`[${authorizeLabel}](${CONNECTOR_OAUTH_URL}?slug=${encodeURIComponent(slug)})`)
  }
  return links.length ? [content, ...links].filter(Boolean).join('\n\n') : content
}
