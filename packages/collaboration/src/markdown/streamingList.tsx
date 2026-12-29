import { createContext, Fragment, use, type ReactNode, type ComponentType, type JSX } from 'react'
import { plainProseLines } from './remarkPlainProse'

export const PlainListTail = createContext<string | undefined>(undefined)
export const PlainListRows = createContext<ReactNode>(undefined)

// Give both HAST children and live rows the same stable positions. The first
// page stays flat. Subsequent pages double in size and split into fixed leaves,
// so an append only rebuilds the path to the last leaf.
const pageSize = 32
type Page = { element: JSX.Element; content: ReactNode[]; children: Page[] }
type RowTree = { length: number; nodes: ReactNode[]; pages: Page[] }

function groupRows(suffix: ReactNode[], start = 0, previous?: RowTree): RowTree {
  const length = start + suffix.length
  const read = (index: number) => (index < start ? previous!.nodes[index] : suffix[index - start])
  const nodes: ReactNode[] = []
  for (let i = 0; i < Math.min(pageSize, length); i++) nodes.push(read(i))
  const pages: Page[] = []
  function page(offset: number, size: number, prior?: Page): Page {
    if (prior && offset + size <= start) return prior
    const children: Page[] = []
    const content: ReactNode[] = []
    if (size === pageSize) {
      for (let i = offset; i < Math.min(offset + size, length); i++) {
        content.push(i < start ? prior!.content[i - offset] : suffix[i - start])
      }
    } else {
      for (let i = offset; i < Math.min(offset + size, length); i += size / 2) {
        const part = page(i, size / 2, prior?.children[children.length])
        children.push(part)
        content.push(part.element)
      }
    }
    return { children, content, element: <Fragment key={offset}>{content}</Fragment> }
  }
  for (let i = pageSize; i < length; i *= 2) {
    const part = page(i, i, previous?.pages[pages.length])
    pages.push(part)
    nodes.push(part.element)
  }
  return { length, nodes, pages }
}

export function useListRows(children: ReactNode) {
  const live = use(PlainListRows)
  if (live) return live
  return Array.isArray(children) && children.length > pageSize
    ? groupRows(children).nodes
    : children
}

type ListElement = ComponentType<{ children?: ReactNode; liveTail?: boolean }>
type ListComponents = { li: ListElement; p: ListElement }

export type ListRows = {
  components: ListComponents
  loose: boolean
  rows: RowTree
}

// Only the previous tail can change on append, unless a blank line turns
// the entire list loose. Keep the sibling keys and whitespace emitted by HAST
// so rich Markdown can take over without replacing the existing DOM nodes.
export function projectListRows(
  block: string,
  lastItem: number,
  components: ListComponents,
  previous?: ListRows,
): ListRows | undefined {
  const suffix = plainProseLines(block.slice(lastItem))
  if (!suffix) return
  const loose = suffix.includes('') || (previous?.loose ?? block.includes('\n\n'))
  const reuse = previous?.components === components && previous.loose === loose
  const lines = reuse ? suffix : plainProseLines(block)
  if (!lines) return
  const start = reuse ? previous.rows.length - 2 : 0
  const rows: ReactNode[] = reuse ? [] : ['\n']
  const { li: Item, p: Paragraph } = components
  for (const [position, line] of lines.entries()) {
    if (!line) continue
    const value = line.slice(2).trimEnd()
    const last = position === lines.length - 1
    rows.push(
      <Item key={`li-${(start + rows.length - 1) / 2}`} liveTail={last && !loose}>
        {loose
          ? [
              '\n',
              <Paragraph key="p-0" liveTail={last}>
                {value}
              </Paragraph>,
              '\n',
            ]
          : value}
      </Item>,
      '\n',
    )
  }
  return { components, rows: groupRows(rows, start, previous?.rows), loose }
}
