import {
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useMemo,
  type ReactNode,
} from 'react'
import { parseMarkdownIntoBlocks, type ExtraProps } from 'streamdown'
import { isPlainLine, isPlainMarkdownProse, plainProseLines } from './remarkPlainProse'

export type ListItemProps = { children?: ReactNode } & ExtraProps
type ListTarget = { index: number; block: string }
type RowBatch = { previous?: RowBatch; rows: string[] }
export type ListTail = {
  source: string
  target: ListTarget
  completed?: RowBatch
  text: string
}
export const CompletedListRows = createContext<RowBatch | undefined>(undefined)

// Keep Streamdown's block boundaries while an already parsed plain list grows.
// Validate only the unfinished row and new rows. A change from tight to loose
// affects every paragraph, so let Streamdown parse that transition normally.
export function createStreamingBlockParser() {
  let base: { source: string; target: ListTarget; lastItem: number; loose: boolean } | undefined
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
        lastItem: source.length - block.length + block.lastIndexOf('- '),
        loose: block.includes('\n\n'),
      }
    }
    return blocks
  }

  function project(source: string, streaming: boolean) {
    // A rewrite can still share the parsed block even if it replaces a projected row.
    const tail = projected && source.startsWith(projected.source) ? projected : undefined
    if (streaming && base && !/\s$/.test(source) && (tail || source.startsWith(base.source))) {
      const { target } = base
      const lastItem = tail ? tail.source.length - tail.text.length - 2 : base.lastItem
      const text = source.slice(lastItem + 2)
      if (isPlainLine(text)) {
        projected = { source, target, completed: tail?.completed, text }
        return { content: base.source, tail: projected }
      }
      const lines = plainProseLines(source.slice(lastItem))
      if (lines && (base.loose || !lines.includes(''))) {
        const rows = lines.filter(Boolean).map(line => line.slice(2).trimEnd())
        const text = rows.pop()!
        projected = {
          source,
          target,
          // Detach only completed rows. V8 substrings can otherwise retain the
          // entire growing response once for every batch in the chain.
          completed: { previous: tail?.completed, rows: structuredClone(rows) },
          text,
        }
        return { content: base.source, tail: projected }
      }
    }
    // Keep the visible text until Streamdown commits a new block after a
    // structural append. Rewrites and other blocks must never inherit it.
    previous = tail?.target
    return { content: source, tail }
  }

  function targetFor(index: number, content: string) {
    if (base?.target.index === index && base.target.block === content) return base.target
    if (previous?.index === index && previous.block === content) return previous
  }
  return { parse, project, targetFor }
}

export function useListRows(children: ReactNode) {
  const completed = useContext(CompletedListRows)
  const render = useMemo(() => createRowRenderer(children), [children])
  return completed && render ? render(completed) : children
}

// Reuse the parsed list's own item and paragraph components. Only the last
// row subscribes to text. Keep Markdown's positional keys through settlement.
function createRowRenderer(children: ReactNode) {
  if (!Array.isArray(children)) return
  const tail = children.at(-2)
  if (!isValidElement<ListItemProps>(tail) || !tail.props.node?.properties.dataPlainListTail) return
  const paragraph = Array.isArray(tail.props.children) ? tail.props.children[1] : undefined
  let cached: { batch: RowBatch; rows: ReactNode[] } | undefined
  return (batch: RowBatch) => {
    if (cached?.batch === batch) return cached.rows
    // React can coalesce appends or discard an intermediate render. Only
    // reuse a prefix when the incoming rows actually descend from it.
    const pending: RowBatch[] = []
    let prefix: RowBatch | undefined = batch
    while (prefix && prefix !== cached?.batch) {
      pending.push(prefix)
      prefix = prefix.previous
    }
    const rows = (prefix && cached ? cached.rows : children).slice(0, -2)
    let index = (rows.length - 1) / 2
    for (const chunk of pending.reverse()) {
      for (const text of chunk.rows) {
        const content = isValidElement<ListItemProps>(paragraph)
          ? ['\n', cloneElement(paragraph, { node: undefined }, text), '\n']
          : text
        rows.push(cloneElement(tail, { key: `li-${index++}`, node: undefined }, content), '\n')
      }
    }
    rows.push(cloneElement(tail, { key: `li-${index}` }), '\n')
    cached = { batch, rows }
    return rows
  }
}
