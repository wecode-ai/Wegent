import type { List, ListItem, Paragraph, Root } from 'mdast'
import type { Plugin } from 'unified'

// This subset has no inline constructs, indentation, or container continuations.
const plainLine = /^[\p{L}\p{N}][\p{L}\p{N} ,!?。！？、]*$/u

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value }] }
}

function plainProseLines(source: string): string[] | undefined {
  const text = source.trimEnd()
  if (/[^ \n]/.test(source.slice(text.length))) return
  if (plainLine.test(text)) return [text]
  if (!text.startsWith('- ')) return

  const lines = text.split('\n')
  if (lines.every(line => line === '' || (line.startsWith('- ') && plainLine.test(line.slice(2)))))
    return lines
}

export function isPlainMarkdownProse(source: string): boolean {
  return plainProseLines(source) !== undefined
}

function parsePlainProse(source: string): Root | undefined {
  const lines = plainProseLines(source)
  if (!lines) return undefined
  if (!lines[0].startsWith('- ')) return { type: 'root', children: [paragraph(lines[0])] }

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
