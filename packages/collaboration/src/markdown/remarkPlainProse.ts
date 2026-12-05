import type { List, ListItem, Paragraph, Root } from 'mdast'
import type { Plugin } from 'unified'

// This subset has no inline constructs, indentation, or container continuations.
const plainLine = /^[\p{L}\p{N}][\p{L}\p{N} ,!?。！？、]*$/u

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value }] }
}

function parsePlainProse(source: string): Root | undefined {
  const text = source.trimEnd()
  if (/[^ \n]/.test(source.slice(text.length))) return undefined
  if (plainLine.test(text)) return { type: 'root', children: [paragraph(text)] }
  if (!text.startsWith('- ')) return undefined

  const items: ListItem[] = []
  let spread = false
  for (const line of text.split('\n')) {
    if (line === '') {
      spread = true
      continue
    }
    const item = line.slice(2)
    if (!line.startsWith('- ') || !plainLine.test(item)) return undefined
    items.push({ type: 'listItem', spread: false, checked: null, children: [paragraph(item.trimEnd())] })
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
