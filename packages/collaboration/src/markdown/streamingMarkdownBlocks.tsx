import type { splitStreamingProse } from './useBufferedStreamingText'
import type { Element } from 'hast'
import { createContext, memo, use, useContext, useLayoutEffect, useState, useMemo, type ReactNode } from 'react'
import {
  Block,
  parseMarkdownIntoBlocks,
  type BlockProps,
  type ExtraProps,
  type StreamdownProps,
} from 'streamdown'
import { recordComponentRenderDiagnostic } from '../conversation/conversationDiagnostics'
import { isOversizedAtomicMarkdownChunk } from './assistantMarkdownWindowing'
import {
  isPlainLine,
  isPlainContinuation,
  isPlainMarkdownProse,
  plainListContinuation,
  remarkPlainProse,
} from './remarkPlainProse'
import type { AssistantMarkdownProps } from './AssistantMarkdown'

export const MarkdownSourceLinesContext = createContext(false)
type ListTarget = { index: number; block: string }
type ListItemComponent = ReturnType<typeof createProseComponents>['li']
type ListExtension = {
  first: string
  rows: ReactNode[]
  length: number
  appended: 'tight' | 'loose'
  nextIndex: number
  finalText?: string
}
type ListLayout = { target: ListTarget; block: string; extension?: ListExtension }
type ListTail = {
  source: string
  layout: ListLayout
  lastItem: number
  text: string
}
export const StreamingBlocks = createContext<
  ReturnType<typeof createStreamingBlockParser> | undefined
>(undefined)
export const StreamingListLayout = createContext<ListLayout | undefined>(undefined)
type ProseStructure = ReturnType<typeof splitStreamingProse>
const StreamingListText = createContext<{ text?: string; structure?: ProseStructure }>({})

export function StreamingTail({ tail, structure, children }: {
  tail?: ListTail
  structure?: ProseStructure
  children: ReactNode
}) {
  useLayoutEffect(() => {
    if (structure && tail) return structure.attach(tail.source, tail.text)
  }, [structure, tail])
  const value = useMemo(() => ({ text: tail?.text, structure }), [tail?.text, structure])
  return <StreamingListText value={value}>{children}</StreamingListText>
}

function extendList(
  ListItem: ListItemComponent,
  block: string,
  next: string,
  lines: string[],
  previous?: ListExtension
): ListExtension | undefined {
  // Bound the incremental row cache to an ordinary Markdown chunk. Larger
  // atomic blocks and changes in paragraph layout use the complete block.
  if (isOversizedAtomicMarkdownChunk(next)) return
  const appended = previous?.appended ?? (block.includes('\n\n') ? 'loose' : 'tight')
  if (appended === 'tight' && lines.includes('')) return
  // Keep the parsed tail in place and reuse every finished JSX row. Only the
  // last appended row reads StreamingListText, so replace it when its text settles.
  // The parser extends only its latest projection. Keep its length with each
  // snapshot so an older render cannot observe rows appended after it.
  const rows = previous?.rows ?? []
  let first = previous?.first
  let nextIndex = previous?.nextIndex ?? block.split('- ').length - 1
  for (let index = 0; index < lines.length - 1; index++) {
    const line = lines[index]
    if (!line) continue
    const text = Array.from(line.slice(2).trimEnd()).join('')
    if (first === undefined) first = text
    else {
      rows.push(
        <ListItem key={`li-${nextIndex}`} appended={appended}>
          {text}
        </ListItem>,
        '\n'
      )
      nextIndex++
    }
  }
  if (first === undefined) return
  return { first, rows, length: rows.length, appended, nextIndex }
}

// Keep Streamdown's block boundaries while a plain paragraph or list grows.
// New rows update just that block. Literal appends update just its last item.
export function createStreamingBlockParser(
  ListItem: ListItemComponent,
  skipBlankBlocks: boolean
) {
  let base: { source: string; target: ListTarget; start: number; list: boolean } | undefined
  let projected: ListTail | undefined
  let previous: ListTarget | undefined
  // Retain only the most recently closed list. Streamdown still determines
  // its boundary, including when the last words and next paragraph arrive together.
  let closed: { content: string; layout: ListLayout } | undefined
  const parse = (source: string) => {
    const blocks = parseMarkdownIntoBlocks(source)
    if (closed && blocks[closed.layout.target.index] !== closed.content) closed = undefined
    if (base && projected?.layout.extension && base.target.index < blocks.length - 1) {
      const content = blocks[base.target.index]
      const offset = base.source.length - base.target.block.length
      if (!isOversizedAtomicMarkdownChunk(content) && content.startsWith(projected.source.slice(offset))) {
        const text = content.slice(projected.lastItem - offset + 2)
        if (isPlainLine(text) && !/\s$/.test(text)) {
          const { target, block, extension } = projected.layout
          closed = { content, layout: { target, block, extension: { ...extension, finalText: text } } }
        }
      }
    }
    // An unchanged block followed by a new paragraph must lose its projected rows.
    if (previous && blocks[previous.index] === previous.block) previous = undefined
    const block = blocks.at(-1)
    base = undefined
    projected = undefined
    const list = block?.startsWith('- ') ?? false
    if (
      block &&
      (list || !isOversizedAtomicMarkdownChunk(source)) &&
      !/\s$/.test(block) &&
      source.endsWith(block) &&
      isPlainMarkdownProse(block)
    ) {
      base = {
        source,
        target: { index: blocks.length - 1, block },
        list,
        start: list ? source.lastIndexOf('- ') : source.length - block.length,
      }
    }
    return blocks
  }

  function project(source: string, streaming: boolean) {
    // Bound prefix comparisons for uninterrupted prose, even without a heading
    // where the windowing layer can split the source.
    if (base && !base.list && isOversizedAtomicMarkdownChunk(source)) {
      return { content: source, tail: undefined }
    }
    // A rewrite can still share the parsed block even if it replaces a projected row.
    const tail = projected && source.startsWith(projected.source) ? projected : undefined
    if (streaming && base && (tail || source.startsWith(base.source))) {
      const { target, start } = base
      const block = tail?.layout.block ?? target.block
      const lastItem = tail?.lastItem ?? start
      const validated = tail?.source ?? base.source
      const delta = source.slice(validated.length)
      if (isPlainContinuation(delta)) {
        // Markdown hides trailing spaces until another word arrives. Keep
        // them in the source so a later hard break still gets parsed.
        const text = source.slice(lastItem + (base.list ? 2 : 0))
        const layout = tail?.layout ?? { target, block }
        projected = { source, layout, lastItem, text: text.trimEnd() }
        return { content: base.source, tail: projected }
      }
      const lines = base.list && plainListContinuation(delta)
      if (lines) {
        // Validate only the suffix before closing the previously checked item.
        lines[0] = source.slice(lastItem, validated.length + lines[0].length)
        const next = source.slice(base.source.length - target.block.length)
        const extension = extendList(ListItem, block, next, lines, tail?.layout.extension)
        projected = {
          source,
          layout: { target, block: extension ? block : next, extension },
          lastItem: source.lastIndexOf('- '),
          text: lines.at(-1)!.slice(2).trimEnd(),
        }
        return { content: base.source, tail: projected }
      }
    }
    // Keep the old rows mounted while Streamdown transitions to a rewritten block.
    const visible =
      tail ??
      (projected?.layout.extension &&
      base &&
      source !== base.source &&
      source.startsWith(base.source)
        ? projected
        : undefined)
    previous = visible?.layout.target
    return { content: source, tail: visible }
  }

  function targetFor(index: number, content: string) {
    if (base?.target.index === index && base.target.block === content) return base.target
    if (previous?.index === index && previous.block === content) return previous
  }
  function closedFor(index: number, content: string) {
    if (closed?.layout.target.index === index && closed.content === content) return closed.layout
  }
  return { parse, project, targetFor, closedFor, skipBlankBlocks }
}

// The parsed tail shows live text until an extension freezes its first value.
const PlainProseTail = createContext<string | true | undefined>(undefined)
const PlainListExtension = createContext<ListExtension | undefined>(undefined)

// Streamdown maps the blocks after parsing. Select the subscriber here so
// completed lists never subscribe to the stream, even on the first append.
export function StreamingMarkdownBlock(props: BlockProps) {
  const blocks = useContext(StreamingBlocks)
  const target = blocks?.targetFor(props.index, props.content)
  const tail = target ? use(StreamingListLayout) : undefined
  // Streamdown emits paragraph separators as standalone blocks. Preserve their
  // indices, but skip the Markdown pipeline when no plugin can decorate them.
  if (blocks?.skipBlankBlocks && props.content === '\n\n') return null
  const active = target && tail?.target === target
    ? tail
    : blocks?.closedFor(props.index, props.content)
  return (
    <PlainProseTail value={active && (active.extension?.first ?? true)}>
      <PlainListExtension value={active?.extension}>
        <AssistantMarkdownBlock {...props} content={active?.block ?? props.content} />
      </PlainListExtension>
    </PlainProseTail>
  )
}

const plainRemarkPlugins = [remarkPlainProse]
const plainRehypePlugins: NonNullable<StreamdownProps['rehypePlugins']> = []

export const AssistantMarkdownBlock = memo(function AssistantMarkdownBlock(props: BlockProps) {
  recordComponentRenderDiagnostic('markdown-block')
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
type ListItemProps = {
  children?: ReactNode
  appended?: 'tight' | 'loose'
} & ExtraProps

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

function useProseText(
  node: Element | undefined,
  children: ReactNode,
  appended?: ListItemProps['appended']
) {
  const marked = node?.properties.dataPlainProseTail && typeof children === 'string'
  const tail = marked ? use(PlainProseTail) : undefined
  const live = (appended && children === undefined) || tail === true
  const source = live ? use(StreamingListText) : undefined
  const value = live ? source?.text : (tail ?? children)
  const structure = source?.structure
  // React creates the literal and still owns transitions to rich children.
  // Keep its string prop stable through handoff: assigning nodeValue even to
  // the same text collapses an existing selection in this node.
  const initial = structure && typeof value === 'string' ? value : undefined
  const [seed, setSeed] = useState(initial)
  if (!seed && initial) setSeed(initial)
  if (!seed || typeof value !== 'string' || !value) return { text: value }

  const bind = (element: HTMLElement | null) => {
    const literal = element?.firstChild
    if (!literal || literal.nodeType !== Node.TEXT_NODE || literal.nextSibling) return
    const node = literal as Text
    const paint = (next: string) => {
      const previous = node.data
      if (next === previous) return
      if (next.startsWith(previous)) node.appendData(next.slice(previous.length))
      else node.data = next
    }
    if (structure) return structure.bindText(paint, value)
    paint(value)
  }
  return { text: seed, ref: bind }
}

function sameListText(previous: ListItemProps, next: ListItemProps) {
  if (previous.appended || next.appended)
    return previous.appended === next.appended && previous.children === next.children
  if (previous.node?.properties.dataPlainProseTail !== next.node?.properties.dataPlainProseTail)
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
  function MarkdownParagraph({ children, node, appended }: ListItemProps) {
    const { text, ref } = useProseText(node, children, appended)
    return (
      <p
        ref={ref}
        data-scroll-anchor
        {...sourceLineData(node, sourceLineAnchors)}
        className={`${variant === 'process' ? 'mb-1.5' : variant === 'user' ? 'mb-2 whitespace-pre-wrap' : 'mb-3'} min-w-0 break-words ${variant === 'user' ? 'leading-5' : 'leading-6'}`}
      >
        {text}
      </p>
    )
  }
  const ListItem = memo(
    function MarkdownListItem({ children, node, appended }: ListItemProps) {
      const loose = appended === 'loose'
      const { text, ref } = useProseText(node, loose ? undefined : children, loose ? undefined : appended)
      return (
        <li
          ref={ref}
          data-scroll-anchor
          {...sourceLineData(node, sourceLineAnchors)}
          className={`min-w-0 break-words ${variant === 'user' ? 'leading-5' : 'leading-6'} ${variant === 'process' ? '' : 'pl-1'}`}
        >
          {loose
            ? ['\n', <MarkdownParagraph key="p-0" appended={appended}>{children}</MarkdownParagraph>, '\n']
            : text}
        </li>
      )
    },
    sourceLineAnchors ? undefined : sameListText
  )
  function MarkdownList({ children, node }: ListItemProps) {
    const extension = use(PlainListExtension)
    // Match Streamdown's flat keys and whitespace through settlement.
    const items = extension
      ? (Array.isArray(children) ? children : [children]).concat(
          extension.rows.length === extension.length
            ? extension.rows
            : extension.rows.slice(0, extension.length),
          <ListItem key={`li-${extension.nextIndex}`} appended={extension.appended}>
            {extension.finalText}
          </ListItem>,
          '\n'
        )
      : children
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
