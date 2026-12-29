import type { Element } from 'hast'
import { createContext, memo, use, useContext, useMemo, type ReactNode } from 'react'
import {
  Block,
  parseMarkdownIntoBlocks,
  type BlockProps,
  type ExtraProps,
  type StreamdownProps,
} from 'streamdown'
import { isOversizedAtomicMarkdownChunk } from './assistantMarkdownWindowing'
import {
  isPlainLine,
  isPlainMarkdownProse,
  plainProseLines,
  remarkPlainProse,
} from './remarkPlainProse'
import type { AssistantMarkdownProps } from './AssistantMarkdown'

export const MarkdownSourceLinesContext = createContext(false)
type ListTarget = { index: number; block: string }
type ListExtension = { completed: string[]; loose: boolean; count: number }
type ListTail = {
  source: string
  target: ListTarget
  lastItem: number
  text: string
  block: string
  extension?: ListExtension
}
export const StreamingBlocks = createContext<
  ReturnType<typeof createStreamingBlockParser> | undefined
>(undefined)
export const StreamingListTail = createContext<ListTail | undefined>(undefined)

function extendList(
  block: string,
  next: string,
  lines: string[],
  previous?: ListExtension
): ListExtension | undefined {
  // Bound the incremental row cache to an ordinary Markdown chunk. Larger
  // atomic blocks and changes in paragraph layout use the complete block.
  if (isOversizedAtomicMarkdownChunk(next)) return
  const loose = previous?.loose ?? block.includes('\n\n')
  if (!loose && lines.includes('')) return
  const completed = previous?.completed.slice() ?? []
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index]
    // Detach each finished row so a substring cannot retain an old response.
    if (line) completed.push(Array.from(line.slice(2).trimEnd()).join(''))
  }
  return { completed, loose, count: previous?.count ?? block.split('- ').length - 1 }
}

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
        start: source.lastIndexOf('- '),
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
      const lastItem = tail?.lastItem ?? start
      const text = source.slice(lastItem + 2)
      if (isPlainLine(text)) {
        projected = { source, target, block, lastItem, text, extension: tail?.extension }
        return { content: base.source, tail: projected }
      }
      const lines = plainProseLines(source.slice(lastItem))
      if (lines) {
        const next = source.slice(base.source.length - target.block.length)
        const extension = extendList(block, next, lines, tail?.extension)
        projected = {
          source,
          target,
          block: extension ? block : next,
          lastItem: source.lastIndexOf('- '),
          text: lines.at(-1)!.slice(2),
          extension,
        }
        return { content: base.source, tail: projected }
      }
    }
    // Streamdown commits structural changes in a transition. Keep the rows
    // mounted when a rewrite formats an earlier appended row and drops the tail.
    const visible =
      tail ??
      (projected?.extension &&
      base &&
      source.startsWith(base.source) &&
      (source.startsWith(projected.source.slice(0, projected.lastItem + 2)) ||
        /^\n+- \S/.test(source.slice(base.source.length)))
        ? projected
        : undefined)
    previous = visible?.target
    return { content: source, tail: visible }
  }

  function targetFor(index: number, content: string) {
    if (base?.target.index === index && base.target.block === content) return base.target
    if (previous?.index === index && previous.block === content) return previous
  }
  return { parse, project, targetFor }
}

const PlainListTail = createContext<string | undefined>(undefined)
const PlainListExtension = createContext<ListExtension | undefined>(undefined)
const AppendedText = createContext<string | undefined>(undefined)

// Streamdown maps the blocks after parsing. Select the subscriber here so
// completed lists never subscribe to the stream, even on the first append.
export function StreamingMarkdownBlock(props: BlockProps) {
  const blocks = useContext(StreamingBlocks)
  const target = blocks?.targetFor(props.index, props.content)
  const tail = target ? use(StreamingListTail) : undefined
  const active = tail?.target === target ? tail : undefined
  return (
    <PlainListTail.Provider value={active?.extension?.completed[0] ?? active?.text}>
      <PlainListExtension value={active?.extension}>
        <AppendedText value={active?.extension && active.text}>
          <AssistantMarkdownBlock {...props} content={active?.block ?? props.content} />
        </AppendedText>
      </PlainListExtension>
    </PlainListTail.Provider>
  )
}

const plainRemarkPlugins = [remarkPlainProse]
const plainRehypePlugins: NonNullable<StreamdownProps['rehypePlugins']> = []

export const AssistantMarkdownBlock = memo(function AssistantMarkdownBlock(props: BlockProps) {
  // Plain prose cannot contain URLs. Omit the transform so Streamdown skips
  // walking the entire list for links on every append.
  // Use the same Block and element components so streaming preserves row identity.
  const sourceLineAnchors = useContext(MarkdownSourceLinesContext)
  const plain = useMemo(
    () => !sourceLineAnchors && isPlainMarkdownProse(props.content),
    [props.content, sourceLineAnchors]
  )
  return plain ? (
    <Block
      {...props}
      remarkPlugins={plainRemarkPlugins}
      rehypePlugins={plainRehypePlugins}
      urlTransform={undefined}
    />
  ) : (
    <Block {...props} />
  )
})
type ListItemProps = { children?: ReactNode; appended?: 'tight' | 'loose' } & ExtraProps

// A loose Markdown list wraps text in a paragraph between two line breaks.
// Only reuse that exact shape or a tight list's literal text. Inline markup,
// annotations and nested lists must always reach React.
function listParagraphText(node: Element | undefined) {
  if (node?.children.length !== 3) return
  const [start, paragraph, end] = node.children
  if (start.type !== 'text' || start.value !== '\n' || end.type !== 'text' || end.value !== '\n')
    return
  if (paragraph.type !== 'element' || paragraph.tagName !== 'p' || paragraph.children.length !== 1)
    return
  const text = paragraph.children[0]
  if (text.type === 'text') return text.value
}

function useListText(
  node: Element | undefined,
  children: ReactNode,
  appended?: ListItemProps['appended']
) {
  if (appended && children === undefined) return use(AppendedText)
  return node?.properties.dataPlainListTail && typeof children === 'string'
    ? (use(PlainListTail) ?? children)
    : children
}

function sameListText(previous: ListItemProps, next: ListItemProps) {
  if (previous.appended || next.appended)
    return previous.appended === next.appended && previous.children === next.children
  if (previous.node?.properties.dataPlainListTail !== next.node?.properties.dataPlainListTail)
    return false
  if (typeof previous.children === 'string') return previous.children === next.children
  const text = listParagraphText(previous.node)
  return text !== undefined && text === listParagraphText(next.node)
}

export function sourceLineData(node: Element | undefined, enabled: boolean) {
  return enabled ? { 'data-source-line': node?.position?.start?.line } : {}
}

export function createProseComponents(
  variant: AssistantMarkdownProps['variant'],
  sourceLineAnchors: boolean
) {
  function MarkdownParagraph({ children, node }: ListItemProps) {
    return (
      <p
        data-scroll-anchor
        {...sourceLineData(node, sourceLineAnchors)}
        className={`${variant === 'process' ? 'mb-1.5' : variant === 'user' ? 'mb-2 whitespace-pre-wrap' : 'mb-3'} min-w-0 break-words ${variant === 'user' ? 'leading-5' : 'leading-6'}`}
      >
        {useListText(node, children)}
      </p>
    )
  }
  const ListItem = memo(
    function MarkdownListItem({ children, node, appended }: ListItemProps) {
      const text = useListText(node, children, appended)
      return (
        <li
          data-scroll-anchor
          {...sourceLineData(node, sourceLineAnchors)}
          className={`min-w-0 break-words ${variant === 'user' ? 'leading-5' : 'leading-6'} ${variant === 'process' ? '' : 'pl-1'}`}
        >
          {appended === 'loose'
            ? ['\n', <MarkdownParagraph key="p-0">{text}</MarkdownParagraph>, '\n']
            : text}
        </li>
      )
    },
    sourceLineAnchors ? undefined : sameListText
  )
  function MarkdownList({ children, node }: ListItemProps) {
    const extension = use(PlainListExtension)
    let items = children
    if (extension) {
      const { completed, loose, count } = extension
      const rows = Array.isArray(children) ? children.slice() : [children]
      // Match hast-util-to-jsx-runtime keys and whitespace so normal parsing can
      // take over the same elements when formatting arrives or the reply settles.
      for (let index = 0; index < completed.length; index++) {
        rows.push(
          <ListItem key={`li-${count + index}`} appended={loose ? 'loose' : 'tight'}>
            {completed[index + 1]}
          </ListItem>,
          '\n'
        )
      }
      items = rows
    }
    return (
      <ul
        {...sourceLineData(node, sourceLineAnchors)}
        className={`${variant === 'process' ? 'mb-1.5 space-y-0.5' : 'mb-3 space-y-1.5'} list-disc pl-5`}
      >
        {items}
      </ul>
    )
  }
  return { p: MarkdownParagraph, li: ListItem, ul: MarkdownList }
}
