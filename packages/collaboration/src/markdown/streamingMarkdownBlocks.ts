import { createContext } from 'react'
import { parseMarkdownIntoBlocks } from 'streamdown'
import { isPlainLine, isPlainMarkdownProse } from './remarkPlainProse'

export const ExtraListItems = createContext<ExtraRows | undefined>(undefined)

export type CompletedRow = { text: string; previous?: CompletedRow; count: number }
type ExtraRows = { first: string; completed?: CompletedRow }

function appendedRows(text: string) {
  const [first, ...lines] = text.split('\n')
  if (!isPlainLine(first)) return
  const items = [first.trimEnd()]
  for (const line of lines) {
    if (!line) continue
    if (!line.startsWith('- ') || !isPlainLine(line.slice(2))) return
    items.push(line.slice(2).trimEnd())
  }
  return items.length > 1 ? items : undefined
}

type ListTarget = { index: number; block: string }
type ListTail = {
  source: string
  target: ListTarget
  block: string
  text?: string
  extra?: ExtraRows
}
export const StreamingBlocks = createContext<
  ReturnType<typeof createStreamingBlockParser> | undefined
>(undefined)
export const StreamingListTail = createContext<ListTail | undefined>(undefined)

// Keep Streamdown's block boundaries while an already parsed plain list grows.
// New rows update just that block. Literal appends update just its last item.
export function createStreamingBlockParser() {
  let base: { source: string; target: ListTarget; start: number } | undefined
  let projected: ListTail | undefined
  let previous: ListTarget | undefined
  const parse = (source: string) => {
    const blocks = parseMarkdownIntoBlocks(source)
    const block = blocks.at(-1)
    base = undefined
    projected = undefined
    if (
      block?.startsWith('- ') &&
      !/\s$/.test(block) &&
      source.endsWith(block) &&
      isPlainMarkdownProse(block)
    ) {
      base = {
        source,
        target: { index: blocks.length - 1, block },
        start: source.length - block.length,
      }
    }
    return blocks
  }

  function project(source: string, streaming: boolean) {
    // A rewrite can still share the parsed block even if it replaces a projected row.
    const tail = projected && source.startsWith(projected.source) ? projected : undefined
    if (streaming && base && !/\s$/.test(source) && (tail || source.startsWith(base.source))) {
      const { target, start } = base
      const block = tail?.block ?? target.block
      const lastItem = tail?.source.lastIndexOf('- ') ?? start + block.lastIndexOf('- ')
      const text = source.slice(lastItem + 2)
      if (isPlainLine(text)) {
        projected = { source, target, block, text, extra: tail?.extra }
        return { content: base.source, tail: projected }
      }
      // Once a list is loose, additional plain rows cannot change the markup
      // of earlier items. Validate only the unfinished row and the new lines.
      if (block.includes('\n\n')) {
        const rows = appendedRows(text)
        if (rows) {
          const current = rows.pop()!
          const first = tail?.extra?.first ?? rows.shift()!
          let completed = tail?.extra?.completed
          for (const text of rows)
            completed = { text, previous: completed, count: (completed?.count ?? 0) + 1 }
          projected = { source, target, block, text: current, extra: { first, completed } }
          return { content: base.source, tail: projected }
        }
      }
      if (!tail?.extra && isPlainMarkdownProse(source.slice(lastItem))) {
        projected = { source, target, block: source.slice(start) }
        return { content: base.source, tail: projected }
      }
    }
    // Streamdown keeps the previous block mounted until its replacement is ready.
    // Keep its extra rows attached during a rewrite of that same list only.
    const pending =
      tail ??
      (projected?.extra &&
      base &&
      source.startsWith(base.source) &&
      /^\n+- \S/.test(source.slice(base.source.length))
        ? projected
        : undefined)
    previous = pending?.target
    return { content: source, tail: pending }
  }

  function targetFor(index: number, content: string) {
    if (base?.target.index === index && base.target.block === content) return base.target
    if (previous?.index === index && previous.block === content) return previous
  }
  return { parse, project, targetFor }
}
