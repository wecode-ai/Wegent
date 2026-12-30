import type { List, ListItem, Paragraph, Root } from 'mdast'
import type { Plugin } from 'unified'

// This subset has no inline constructs, indentation, or container continuations.
const plainLine = /^[\p{L}\p{N}][\p{L}\p{N} ,!?。！？、]*$/u

// The initial letter or number has already been validated on an append.
export function isPlainContinuation(value: string) {
  return /^[\p{L}\p{N} ,!?。！？、]*$/u.test(value)
}

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value }] }
}

function isPlainListLine(line: string) {
  return !line || (line.startsWith('- ') && plainLine.test(line.slice(2)))
}

export function plainListContinuation(delta: string) {
  if (!delta.includes('\n') || delta.endsWith('\n')) return
  const lines = delta.split('\n')
  if (lines.every((line, i) => (i === 0 ? isPlainContinuation(line) : isPlainListLine(line))))
    return lines
}

function plainProseLines(source: string): string[] | undefined {
  const text = source.trimEnd()
  if (/[^ \n]/.test(source.slice(text.length))) return
  if (plainLine.test(text)) return [text]
  if (!text.startsWith('- ')) return

  const lines = text.split('\n')
  if (lines.every(isPlainListLine)) return lines
}

export function isPlainMarkdownProse(source: string): boolean {
  return plainProseLines(source) !== undefined
}

export function isPlainLine(value: string) {
  return plainLine.test(value)
}

function parsePlainProse(source: string): Root | undefined {
  const lines = plainProseLines(source)
  if (!lines) return undefined
  const marker = { hProperties: { dataPlainProseTail: true } }
  if (!lines[0].startsWith('- ')) {
    const text = paragraph(lines[0])
    text.data = marker
    return { type: 'root', children: [text] }
  }

  const items: ListItem[] = []
  let spread = false
  for (const line of lines) {
    if (line === '') {
      spread = true
      continue
    }
    items.push({
      type: 'listItem',
      spread: false,
      checked: null,
      children: [paragraph(line.slice(2).trimEnd())],
    })
  }
  // Tight lists render their text in the item itself, loose lists in a paragraph.
  const last = items.at(-1)!
  last.data = marker
  if (spread) last.children[0].data = marker
  const list: List = { type: 'list', ordered: false, start: null, spread, children: items }
  return { type: 'root', children: [list] }
}

/** Parse plain blocks without tokenizing Markdown syntax that they cannot contain. */
export const remarkPlainProse: Plugin<[], string, Root> = function () {
  const parseMarkdown = this.parser
  if (parseMarkdown) {
    this.parser = (source, file) => parsePlainProse(source) ?? (parseMarkdown(source, file) as Root)
  }
}
