import type { ElementContent } from 'hast'
import type { Paragraph, Root } from 'mdast'
import type { Plugin } from 'unified'

// This subset has no inline constructs, indentation, or container continuations.
const plainLine = /^[\p{L}\p{N}][\p{L}\p{N} ,!?。！？、]*$/u

function paragraph(value: string): Paragraph {
  return { type: 'paragraph', children: [{ type: 'text', value }] }
}

function readPlainProse(source: string) {
  const text = source.trimEnd()
  if (/[^ \n]/.test(source.slice(text.length))) return
  if (plainLine.test(text)) return text
  if (!text.startsWith('- ')) return

  const lines = text.split('\n')
  let loose = false
  for (const line of lines) {
    if (!line) loose = true
    else if (!line.startsWith('- ') || !plainLine.test(line.slice(2))) return
  }
  return { lines, loose }
}

export function isPlainMarkdownProse(source: string): boolean {
  return readPlainProse(source) !== undefined
}

export function isPlainLine(value: string) {
  return plainLine.test(value)
}

function parsePlainProse(source: string): Root | undefined {
  const prose = readPlainProse(source)
  if (!prose) return undefined
  if (typeof prose === 'string') return { type: 'root', children: [paragraph(prose)] }
  const { lines, loose } = prose

  // The grammar above admits only literal text. Give remark-rehype the final
  // list children so every append avoids a second tree and Markdown visitors.
  const children: ElementContent[] = [{ type: 'text', value: '\n' }]
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    if (!line) continue
    const properties = index === lines.length - 1 ? { dataPlainListTail: true } : {}
    const text = { type: 'text' as const, value: line.slice(2).trimEnd() }
    // Preserve the paragraph and newline nodes of a loose Markdown list.
    children.push({
      type: 'element',
      tagName: 'li',
      properties,
      children: loose
        ? [
            { type: 'text', value: '\n' },
            { type: 'element', tagName: 'p', properties, children: [text] },
            { type: 'text', value: '\n' },
          ]
        : [text],
    })
    children.push({ type: 'text', value: '\n' })
  }
  return {
    type: 'root',
    children: [],
    data: { hChildren: [{ type: 'element', tagName: 'ul', properties: {}, children }] },
  }
}

/** Parse plain blocks without tokenizing Markdown syntax that they cannot contain. */
export const remarkPlainProse: Plugin<[], string, Root> = function () {
  const parseMarkdown = this.parser
  if (parseMarkdown) {
    this.parser = (source, file) => parsePlainProse(source) ?? (parseMarkdown(source, file) as Root)
  }
}
