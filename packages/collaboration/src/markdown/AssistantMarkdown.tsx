import GithubSlugger from 'github-slugger'
import { math } from '@streamdown/math'
import type { Element } from 'hast'
import 'katex/dist/katex.min.css'
import { FileReferenceIcon } from '../composer/FileReferenceIcon'
import { MarkdownLinkScope } from './markdownLinkScope'
import { Fragment, createContext, memo, use, useContext, useMemo, useState } from 'react'
import type { HTMLAttributes, OlHTMLAttributes, ReactNode } from 'react'
import { Folder, Link2 } from 'lucide-react'
import {
  Block,
  Streamdown,
  type BlockProps,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  parseMarkdownIntoBlocks,
  type ExtraProps,
  type StreamdownProps,
} from 'streamdown'
import remarkBreaks from 'remark-breaks'
import 'streamdown/styles.css'
import { Tooltip } from "../controls/Tooltip"
import { AssistantFollowup } from './AssistantFollowup'
import { AssistantMarkdownImage } from './AssistantMarkdownImage'
import { Button as ControlButton } from './Button'
import { ComposerLinkChip } from './ComposerLinkChip'
import { MarkdownCodeBlock } from './MarkdownCodeBlock'
import { MarkdownDiagramPreview } from './MarkdownDiagramPreview'
import { useMarkdownServices, type MarkdownFileOpenOptions } from './MarkdownServices'
import { MarkdownTable } from './MarkdownTable'
import { WindowedMarkdownChunk } from './WindowedMarkdownChunk'
import {
  rehypeAssistantAnnotations,
  remarkAssistantAnnotations,
} from './assistantAnnotationMarkdown'
import {
  stripUnsupportedContentReferenceCitations,
  type AssistantFileCitation,
} from './assistantAnnotations'
import {
  classifyMarkdownLink,
  transformMarkdownUrl,
  type MarkdownLinkTarget,
} from './assistantMarkdownLinks'
import {
  hasMarkdownReferenceDefinitions,
  isOversizedAtomicMarkdownChunk,
  splitStaticMarkdownChunks,
} from './assistantMarkdownWindowing'
import { splitCodexInlineVisualizations } from './codex-directives'
import { protectComposerReferenceLinks } from './composerReferenceMarkdown'
import { diagramKind } from './diagramLayout'
import { getRecognizedLink } from './link-preview'
import { createTableMarkdownRehypePlugins } from './markdownTableSource'
import { preprocessCjkEmphasis } from './preprocessCjkEmphasis'
import { normalizeMathDelimiters, remarkMathDelimiters } from './remarkMathDelimiters'
import { isPlainLine, isPlainMarkdownProse, remarkPlainProse } from './remarkPlainProse'
import { useBufferedStreamingText } from './useBufferedStreamingText'

const ASSISTANT_MARKDOWN_LINK_CLASS = [
  'inline-flex min-w-0 max-w-full items-center gap-1 rounded-md px-0.5 align-baseline',
  'text-sm font-medium leading-5 text-blue-600 no-underline',
  'transition-colors hover:text-blue-700',
  'dark:text-blue-300 dark:hover:text-blue-200',
  '[&_code]:!rounded-none [&_code]:!bg-transparent [&_code]:!px-0 [&_code]:!py-0 [&_code]:!font-[inherit] [&_code]:!text-inherit',
].join(' ')
const CODEX_PLAN_TAG_PATTERN = /<\/?\s*proposed_plan\s*>/gi
const tableMarkdownRehypePlugins = [
  ...createTableMarkdownRehypePlugins()!,
  rehypeAssistantAnnotations,
]
// Only source containing an opening angle bracket can produce raw HTML nodes.
const htmlMarkdownRehypePlugins = [defaultRehypePlugins.raw, ...tableMarkdownRehypePlugins]
const STREAMING_DIAGRAM_LANGUAGES = new Map([
  ['weworkstreamingmermaid', 'mermaid'],
  ['weworkstreamingmmd', 'mmd'],
  ['weworkstreamingplantuml', 'plantuml'],
  ['weworkstreamingpuml', 'puml'],
])
const MarkdownStreamingContext = createContext(false)
const MarkdownSourceLinesContext = createContext(false)
const completeMarkdownSource = (content: string) => [content]

type ListTarget = { index: number; block: string }
type ListTail = { source: string; target: ListTarget; block: string; text?: string }
const StreamingBlocks = createContext<ReturnType<typeof createStreamingBlockParser> | undefined>(
  undefined
)
const StreamingListTail = createContext<ListTail | undefined>(undefined)

// Keep Streamdown's block boundaries while an already parsed plain list grows.
// New rows update just that block. Literal appends update just its last item.
function createStreamingBlockParser() {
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
      const lastItem = start + block.lastIndexOf('- ')
      const text = source.slice(lastItem + 2)
      if (isPlainLine(text)) {
        projected = { source, target, block, text }
        return { content: base.source, tail: projected }
      }
      if (isPlainMarkdownProse(source.slice(lastItem))) {
        projected = { source, target, block: source.slice(start) }
        return { content: base.source, tail: projected }
      }
    }
    // Streamdown commits structural changes asynchronously. Keep projected
    // rows mounted while replacing inline syntax within the same list.
    const visible = base && source.startsWith(base.source) ? projected : undefined
    previous = visible?.target
    return { content: source, tail: visible }
  }

  function targetFor(index: number, content: string) {
    if (base?.target.index === index && base.target.block === content) return base.target
    if (previous?.index === index && previous.block === content) return previous
  }
  return { parse, project, targetFor }
}

const markdownPlugins = { math }
const plainRemarkPlugins = [remarkPlainProse]
const plainRehypePlugins: NonNullable<StreamdownProps['rehypePlugins']> = []

const ProjectedList = createContext<string | undefined>(undefined)
const PlainListTail = createContext<string | undefined>(undefined)

// Streamdown maps the blocks after parsing. Select the subscriber here so
// completed lists never subscribe to the stream, even on the first append.
function StreamingMarkdownBlock(props: BlockProps) {
  const blocks = useContext(StreamingBlocks)
  const target = blocks?.targetFor(props.index, props.content)
  const tail = target ? use(StreamingListTail) : undefined
  const active = tail?.target === target ? tail : undefined
  const projectRows =
    active && active.block !== props.content && !isOversizedAtomicMarkdownChunk(active.block)
  return (
    <PlainListTail.Provider value={active?.text}>
      <ProjectedList.Provider value={projectRows ? active.block : undefined}>
        <AssistantMarkdownBlock
          {...props}
          content={projectRows ? props.content : (active?.block ?? props.content)}
        />
      </ProjectedList.Provider>
    </PlainListTail.Provider>
  )
}

const AssistantMarkdownBlock = memo(function AssistantMarkdownBlock(props: BlockProps) {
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
// Math nodes can originate in delimiters, raw HTML or a language-math fence.
const mathSyntax = /[$<\\]|```|~~~/

type ListItemProps = {
  children?: ReactNode
  literal?: string
  loose?: boolean
  tail?: boolean
} & ExtraProps

// Only the validated plain list at the stream boundary can have projected rows.
// Match hast-util-to-jsx-runtime keys and whitespace so richer Markdown can take
// over the same mounted items without disturbing selection or scroll anchors.
function projectedRows(block: string, Item: React.ComponentType<ListItemProps>) {
  const loose = block.includes('\n\n')
  const rows: ReactNode[] = ['\n']
  const lines = block.split('\n').filter(Boolean)
  for (const [index, line] of lines.entries()) {
    rows.push(
      <Item
        key={`li-${index}`}
        literal={line.slice(2).trimEnd()}
        loose={loose}
        tail={index === lines.length - 1}
      />,
      '\n',
    )
  }
  return rows
}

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

function useListText(node: Element | undefined, children: ReactNode) {
  return node?.properties.dataPlainListTail && typeof children === 'string'
    ? (use(PlainListTail) ?? children)
    : children
}

function sameListText(previous: ListItemProps, next: ListItemProps) {
  if (previous.literal !== undefined || next.literal !== undefined) {
    return (
      previous.literal === next.literal &&
      previous.loose === next.loose &&
      previous.tail === next.tail
    )
  }
  if (previous.node?.properties.dataPlainListTail !== next.node?.properties.dataPlainListTail)
    return false
  if (typeof previous.children === 'string') return previous.children === next.children
  const text = listParagraphText(previous.node)
  return text !== undefined && text === listParagraphText(next.node)
}

function sourceLineData(node: Element | undefined, enabled: boolean) {
  if (!enabled) return {}
  const line = node?.position?.start?.line
  return { 'data-source-line': line }
}

// A document may span several independent Markdown trees around visualizations.
// React attaches their heading refs in document order during the same commit.
function createHeadingRef(index: React.RefObject<Map<string, HTMLHeadingElement>>) {
  const slugger = new GithubSlugger()
  return (node: HTMLHeadingElement | null) => {
    if (!node) return
    const slug = slugger.slug(node.textContent ?? '')
    const headings = index.current
    headings.set(slug, node)
    return () => {
      headings.delete(slug)
      if (!headings.size) slugger.reset()
    }
  }
}

export interface AssistantMarkdownProps {
  content: string
  isStreaming?: boolean
  textBatched?: boolean
  preserveLineBreaks?: boolean
  variant?: 'default' | 'document' | 'process' | 'user'
  headingIndex?: React.RefObject<Map<string, HTMLHeadingElement>>
  sourceLineAnchors?: boolean
  renderLink?: (href: string, text: string, children?: ReactNode) => ReactNode
  extraRemarkPlugins?: NonNullable<StreamdownProps['remarkPlugins']>
  onOpenFile?: (path: string, options?: MarkdownFileOpenOptions) => void
  renderVisualization?: (part: { file: string; mode?: 'wide'; title?: string }) => ReactNode
}

const MarkdownCustomLinkContext = createContext<AssistantMarkdownProps['renderLink']>(undefined)
const MarkdownFileOpenContext = createContext<AssistantMarkdownProps['onOpenFile']>(undefined)

const MARKDOWN_HEADING_CLASSES = {
  default: {
    h1: 'mb-4 mt-6 text-lg font-medium text-text-primary',
    h2: 'mb-3 mt-5 text-base font-medium text-text-primary',
    h3: 'mb-2 mt-4 text-sm font-medium text-text-primary',
    h4: 'mb-2 mt-4 text-sm font-medium text-text-primary',
    h5: 'mb-2 mt-3 text-sm font-medium text-text-primary',
    h6: 'mb-2 mt-3 text-sm font-medium text-text-secondary',
  },
  document: {
    h1: 'mb-5 mt-8 text-heading-lg font-semibold tracking-[-0.02em] text-text-primary',
    h2: 'mb-4 mt-7 text-heading-md font-semibold tracking-[-0.01em] text-text-primary',
    h3: 'mb-3 mt-6 text-heading-sm font-semibold text-text-primary',
    h4: 'mb-2 mt-5 text-lg font-semibold text-text-primary',
    h5: 'mb-2 mt-4 text-base font-semibold text-text-primary',
    h6: 'mb-2 mt-4 text-sm font-semibold text-text-secondary',
  },
  process: {
    h1: 'mb-2 mt-3 text-base font-medium text-text-primary',
    h2: 'mb-1.5 mt-3 text-sm font-medium text-text-primary',
    h3: 'mb-1 mt-2 text-sm font-medium text-text-primary',
    h4: 'mb-1 mt-2 text-sm font-medium text-text-primary',
    h5: 'mb-1 mt-2 text-sm font-medium text-text-primary',
    h6: 'mb-1 mt-2 text-sm font-medium text-text-secondary',
  },
} as const

type AssistantMarkdownPart =
  | {
      kind: 'markdown'
      content: string
      wholeSource: boolean
    }
  | { kind: 'visualization'; file: string; mode?: 'wide'; title?: string }

/** Renders assistant and user Markdown with shared link and diagram handling. */
export const AssistantMarkdown = memo(function AssistantMarkdown(props: AssistantMarkdownProps) {
  const { streamingTextFlushIntervalMs = 0 } = useMarkdownServices()
  return props.variant !== 'user' && streamingTextFlushIntervalMs > 0 ? (
    <BufferedAssistantMarkdown {...props} flushIntervalMs={streamingTextFlushIntervalMs} />
  ) : (
    <AssistantMarkdownContent {...props} />
  )
}, areAssistantMarkdownPropsEqual)

function BufferedAssistantMarkdown({
  flushIntervalMs,
  textBatched,
  ...props
}: AssistantMarkdownProps & { flushIntervalMs: number }) {
  // Keep the renderer mounted through settlement and skip parsing superseded appends.
  const content = useBufferedStreamingText(
    props.content,
    Boolean(props.isStreaming && !textBatched),
    flushIntervalMs
  )
  return <AssistantMarkdownContent {...props} content={content} />
}

const AssistantMarkdownContent = memo(function AssistantMarkdownContent({
  content,
  isStreaming = false,
  preserveLineBreaks = false,
  variant = 'default',
  headingIndex,
  sourceLineAnchors = false,
  onOpenFile,
  renderVisualization: renderVisualizationOverride,
  renderLink,
  extraRemarkPlugins,
}: AssistantMarkdownProps) {
  const services = useMarkdownServices()
  const renderVisualization = renderVisualizationOverride ?? services.renderVisualization
  const showVisualizations = variant !== 'user' && Boolean(renderVisualization)
  const streamdownMode =
    variant === 'default' || variant === 'process' || isStreaming
      ? ('streaming' as const)
      : ('static' as const)
  // Resolve opaque content markers before Streamdown splits paragraphs into
  // independent blocks; a marker may span more than one Markdown paragraph.
  const displayContent = useMemo(
    () =>
      preprocessCjkEmphasis(
        normalizeMathDelimiters(
          protectComposerReferenceLinks(
            variant === 'user'
              ? content
              : stripUnsupportedContentReferenceCitations(content)
          )
        )
      ),
    [content, variant]
  )
  // Only unfinished annotation syntax depends on the stream lifecycle. Plain text keeps
  // the same plugin identities so completed blocks retain their parsed trees.
  const annotationsStreaming =
    isStreaming && /:(?:codex-file-citation|codex-followup)[[{][^\n}]*$/.test(displayContent)
  const remarkPlugins = useMemo<StreamdownProps['remarkPlugins']>(() => {
    const plugins: NonNullable<StreamdownProps['remarkPlugins']> = [
      ...Object.values(defaultRemarkPlugins),
      remarkMathDelimiters,
    ]
    if (variant !== 'user')
      plugins.push([remarkAssistantAnnotations, { isStreaming: annotationsStreaming }])
    if (extraRemarkPlugins?.length) plugins.push(...extraRemarkPlugins)
    if (preserveLineBreaks) plugins.push(remarkBreaks)
    if (streamdownMode === 'static' && !sourceLineAnchors) plugins.push(remarkPlainProse)
    return plugins
  }, [variant, annotationsStreaming, extraRemarkPlugins, preserveLineBreaks, sourceLineAnchors, streamdownMode])
  const windowMarkdown = Boolean(services.windowMarkdown) && variant === 'default'
  const [hasStreamed, setHasStreamed] = useState(isStreaming)
  if (isStreaming && !hasStreamed) setHasStreamed(true)
  // Keep live block identities through completion. Settled history already has display chunks.
  const parseWindowInOnePass = windowMarkdown && !hasStreamed
  const contentParts = useMemo(() => {
    const parts = showVisualizations
      ? splitCodexInlineVisualizations(displayContent)
      : [{ kind: 'markdown' as const, content: displayContent }]
    return parts.flatMap<AssistantMarkdownPart>(part => {
      if (part.kind === 'visualization') return [part]
      const wholeSource = hasMarkdownReferenceDefinitions(part.content)
      const chunks =
        windowMarkdown && !wholeSource ? splitStaticMarkdownChunks(part.content) : [part.content]
      return chunks.map(content => ({
        kind: 'markdown',
        content,
        wholeSource,
      }))
    })
  }, [displayContent, windowMarkdown, showVisualizations])
  // A single streamed chunk has no sibling to window. Keep its mounted layout
  // through completion and let the conversation row own offscreen virtualization.
  const keepSingleStreamedChunk = hasStreamed && contentParts.length === 1
  const blocks = useMemo(
    () => (hasStreamed && !sourceLineAnchors ? createStreamingBlockParser() : undefined),
    [hasStreamed, sourceLineAnchors]
  )
  const indexedContent = headingIndex ? displayContent : undefined
  const headingRef = useMemo(
    () => headingIndex && indexedContent ? createHeadingRef(headingIndex) : undefined,
    [headingIndex, indexedContent]
  )
  const headingClasses = MARKDOWN_HEADING_CLASSES[variant === 'user' ? 'default' : variant]
  const headings = useMemo(() => {
    const heading = (Tag: keyof typeof headingClasses) =>
      function MarkdownHeading({ children, node }: { children?: ReactNode } & ExtraProps) {
        return (
          <Tag
            ref={headingRef}
            data-scroll-anchor
            {...sourceLineData(node, sourceLineAnchors)}
            className={headingClasses[Tag]}
          >
            {children}
          </Tag>
        )
      }
    return {
      h1: heading('h1'),
      h2: heading('h2'),
      h3: heading('h3'),
      h4: heading('h4'),
      h5: heading('h5'),
      h6: heading('h6'),
    }
  }, [headingClasses, headingRef, sourceLineAnchors])
  const components = useMemo(() => {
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
    const Item = memo(
      function MarkdownListItem({ children, node, literal, loose, tail }: ListItemProps) {
        const text = tail ? (use(PlainListTail) ?? literal) : literal
        return (
          <li
            data-scroll-anchor
            {...sourceLineData(node, sourceLineAnchors)}
            className={`min-w-0 break-words ${variant === 'user' ? 'leading-5' : 'leading-6'} ${variant === 'process' ? '' : 'pl-1'}`}
          >
            {text === undefined
              ? useListText(node, children)
              : loose
                ? ['\n', <MarkdownParagraph key="p-0">{text}</MarkdownParagraph>, '\n']
                : text}
          </li>
        )
      },
      sourceLineAnchors ? undefined : sameListText,
    )
    return {
      ...headings,
      p: MarkdownParagraph,
      li: Item,
      ul: function MarkdownList({ children, node }: ListItemProps) {
        const block = useContext(ProjectedList)
        return (
          <ul
            {...sourceLineData(node, sourceLineAnchors)}
            className={`${variant === 'process' ? 'mb-1.5 space-y-0.5' : 'mb-3 space-y-1.5'} list-disc pl-5`}
          >
            {block ? projectedRows(block, Item) : children}
          </ul>
        )
      },
      ol: ({ children, start, node }: OlHTMLAttributes<HTMLOListElement> & ExtraProps) => (
        <ol
          start={start}
          {...sourceLineData(node, sourceLineAnchors)}
          className={`${variant === 'process' ? 'mb-1.5 space-y-0.5 pl-5' : 'mb-3 space-y-1.5 pl-8'} list-decimal`}
        >
          {children}
        </ol>
      ),
      strong: ({ children }: { children?: ReactNode }) => (
        <strong className={variant === 'document' ? 'font-semibold' : 'font-medium'}>
          {children}
        </strong>
      ),
      code: (props: MarkdownCodeProps) => (
        <MarkdownCode
          {...props}
          compact={variant === 'process'}
          sourceLineAnchors={sourceLineAnchors}
        />
      ),
      inlineCode: ({ children }: { children?: ReactNode }) => (
        <MarkdownInlineCode compact={variant === 'process'}>{children}</MarkdownInlineCode>
      ),
      blockquote: ({ children, node }: { children?: ReactNode } & ExtraProps) => (
        <blockquote
          data-scroll-anchor
          {...sourceLineData(node, sourceLineAnchors)}
          className={`${variant === 'process' ? 'mb-1.5 pl-3 opacity-80' : 'mb-3 pl-4'} border-l-3 border-border text-text-secondary`}
        >
          {children}
        </blockquote>
      ),
      hr: ({ node }: ExtraProps) => (
        <hr
          data-scroll-anchor
          {...sourceLineData(node, sourceLineAnchors)}
          className="my-6 border-border"
        />
      ),
      table: (props: Parameters<typeof MarkdownTable>[0]) => (
        <MarkdownTable {...props} sourceLineAnchors={sourceLineAnchors} />
      ),
      th: ({ children, style }: HTMLAttributes<HTMLTableCellElement>) => (
        <th
          style={style}
          className={`border-b border-border px-3 py-2 text-left ${variant === 'document' ? 'font-semibold' : 'font-medium'}`}
        >
          {children}
        </th>
      ),
      td: ({ children, style }: HTMLAttributes<HTMLTableCellElement>) => (
        <td style={style} className="border-b border-border px-3 py-2">
          {children}
        </td>
      ),
      a: function MarkdownAnchor({
        href,
        children,
        node,
      }: {
        href?: string
        children?: ReactNode
        node?: Pick<Element, 'data'>
      }) {
        const renderLink = useContext(MarkdownCustomLinkContext)
        const annotation = node?.data?.assistantAnnotation
        if (annotation?.kind === 'followup') {
          return (
            <AssistantFollowup key={annotation.prompt} prompt={annotation.prompt}>
              {children}
            </AssistantFollowup>
          )
        }
        if (annotation?.kind === 'file') {
          return <AssistantMarkdownLink citation={annotation}>{children}</AssistantMarkdownLink>
        }
        const text = reactNodeToText(children)
        const customLink = href ? renderLink?.(href, text, children) : undefined
        if (customLink !== undefined) return customLink
        const isComposerLink =
          href &&
          /^[a-z][a-z0-9+.-]*:\/\//i.test(href) &&
          text &&
          text !== href &&
          getRecognizedLink(href)
        if (isComposerLink) {
          return <ComposerLinkChip payload={{ url: href, label: text }} />
        }
        return <AssistantMarkdownLink href={href}>{children}</AssistantMarkdownLink>
      },
      img: ({
        src,
        alt,
        title,
        node,
      }: { src?: string | Blob; alt?: string; title?: string } & ExtraProps) => (
        <AssistantMarkdownImage
          src={typeof src === 'string' ? src.trim() : undefined}
          alt={alt}
          title={title}
          sourceLine={sourceLineAnchors ? node?.position?.start?.line : undefined}
        />
      ),
    }
  }, [headings, variant, sourceLineAnchors])
  // Streamdown's memo comparator skips the plugin and component props. Refresh
  // its context when those inputs change, and retain it across text deltas.
  const linkSafety = useMemo(
    () => ({ enabled: false }),
    [components, remarkPlugins, isStreaming]
  )

  const markdownContent = (
    <MarkdownCustomLinkContext.Provider value={renderLink}>
      <MarkdownFileOpenContext.Provider value={onOpenFile}>
        <div
          className={`${variant === 'user' ? 'user-markdown' : variant === 'process' ? 'thinking-markdown' : 'assistant-markdown'} min-w-0 max-w-full break-words`}
        >
          {contentParts.map((part, index) => {
            if (part.kind === 'visualization') {
              return <Fragment key={`${part.file}-${index}`}>{renderVisualization?.(part)}</Fragment>
            }
            const key = `markdown-${index}`
            const isLastPart = index === contentParts.length - 1
            const partStreaming = isStreaming && (!windowMarkdown || isLastPart)
            const source =
              variant === 'user'
                ? part.content
                : prepareAssistantMarkdownContent(part.content, partStreaming)
            const complete = streamdownMode === 'static' || part.wholeSource || parseWindowInOnePass
            const projection =
              isLastPart && !complete ? blocks?.project(source, partStreaming) : undefined
            const markdown = (
              <MarkdownStreamingContext.Provider key={key} value={partStreaming}>
                <StreamingBlocks.Provider value={projection ? blocks : undefined}>
                  <StreamingListTail.Provider value={projection?.tail}>
                    <Streamdown
                      mode={streamdownMode}
                      BlockComponent={hasStreamed ? StreamingMarkdownBlock : AssistantMarkdownBlock}
                      parseIncompleteMarkdown={partStreaming}
                      plugins={mathSyntax.test(part.content) ? markdownPlugins : undefined}
                      parseMarkdownIntoBlocksFn={
                        complete
                          ? completeMarkdownSource
                          : isLastPart && partStreaming
                            ? blocks?.parse
                            : undefined
                      }
                      isAnimating={false}
                      controls={false}
                      linkSafety={linkSafety}
                      lineNumbers={false}
                      urlTransform={transformMarkdownUrl}
                      components={components}
                      rehypePlugins={
                        part.content.includes('<')
                          ? htmlMarkdownRehypePlugins
                          : tableMarkdownRehypePlugins
                      }
                      remarkPlugins={remarkPlugins}
                    >
                      {projection?.content ?? source}
                    </Streamdown>
                  </StreamingListTail.Provider>
                </StreamingBlocks.Provider>
              </MarkdownStreamingContext.Provider>
            )
            return windowMarkdown ? (
              <WindowedMarkdownChunk
                key={key}
                chunkIndex={index}
                content={part.content}
                eager={keepSingleStreamedChunk || (isStreaming && (index === 0 || isLastPart))}
              >
                {markdown}
              </WindowedMarkdownChunk>
            ) : markdown
          })}
        </div>
      </MarkdownFileOpenContext.Provider>
    </MarkdownCustomLinkContext.Provider>
  )
  return (
    <MarkdownSourceLinesContext.Provider value={sourceLineAnchors}>
      {markdownContent}
    </MarkdownSourceLinesContext.Provider>
  )
}, areAssistantMarkdownPropsEqual)

type MarkdownCodeProps = {
  node?: {
    properties?: unknown
    position?: { start?: { line?: number } }
  }
  compact?: boolean
  sourceLineAnchors?: boolean
} & HTMLAttributes<HTMLElement>

function MarkdownCode({
  className,
  children,
  node,
  compact = false,
  sourceLineAnchors = false,
  ...props
}: MarkdownCodeProps) {
  const isStreaming = useContext(MarkdownStreamingContext)
  const match = /language-(\w*)/.exec(className || '')
  const text = reactNodeToText(children)
  const nodeDataBlock =
    typeof node?.properties === 'object' &&
    node.properties !== null &&
    'dataBlock' in node.properties &&
    node.properties.dataBlock === 'true'
  const isBlock =
    ('data-block' in props && Boolean(props['data-block'])) ||
    nodeDataBlock ||
    Boolean(match) ||
    text.includes('\n')
  if (isBlock) {
    const lang = match ? match[1] || '' : ''
    const streamingDiagramLanguage = STREAMING_DIAGRAM_LANGUAGES.get(lang.toLowerCase())
    if (streamingDiagramLanguage) {
      return (
        <MarkdownCodeBlock
          lang={streamingDiagramLanguage}
          compact={compact}
          isStreaming
          sourceLine={sourceLineAnchors ? node?.position?.start?.line : undefined}
        >
          {text || children}
        </MarkdownCodeBlock>
      )
    }
    if (diagramKind(lang) !== null) {
      return (
        <MarkdownDiagramPreview
          code={text.trimEnd()}
          language={lang}
          sourceLine={sourceLineAnchors ? node?.position?.start?.line : undefined}
        />
      )
    }
    return (
      <MarkdownCodeBlock
        lang={lang}
        compact={compact}
        isStreaming={isStreaming}
        sourceLine={sourceLineAnchors ? node?.position?.start?.line : undefined}
      >
        {text || children}
      </MarkdownCodeBlock>
    )
  }
  return <MarkdownInlineCode compact={compact}>{children}</MarkdownInlineCode>
}

function MarkdownInlineCode({
  children,
  compact = false,
}: {
  children?: ReactNode
  compact?: boolean
}) {
  return (
    <code
      className={`break-words rounded bg-muted px-1.5 py-0.5 font-medium text-text-primary ${compact ? 'text-xs' : 'text-code'}`}
    >
      {children}
    </code>
  )
}

function areAssistantMarkdownPropsEqual(
  previous: AssistantMarkdownProps,
  next: AssistantMarkdownProps
): boolean {
  return (
    previous.content === next.content &&
    previous.isStreaming === next.isStreaming &&
    previous.textBatched === next.textBatched &&
    previous.preserveLineBreaks === next.preserveLineBreaks &&
    previous.headingIndex === next.headingIndex &&
    previous.sourceLineAnchors === next.sourceLineAnchors &&
    previous.renderVisualization === next.renderVisualization &&
    previous.variant === next.variant &&
    previous.onOpenFile === next.onOpenFile &&
    previous.renderLink === next.renderLink &&
    previous.extraRemarkPlugins === next.extraRemarkPlugins
  )
}

function prepareAssistantMarkdownContent(content: string, isStreaming = false): string {
  const normalizedContent = content.includes('<') ? content.replace(CODEX_PLAN_TAG_PATTERN, '') : content
  return isStreaming ? markUnclosedDiagramFence(normalizedContent) : normalizedContent
}

function markUnclosedDiagramFence(content: string): string {
  if (!content.includes('```') && !content.includes('~~~')) return content
  const lines = content.split('\n')
  let openingFence: {
    character: '`' | '~'
    length: number
    language: string
    lineIndex: number
    match: RegExpExecArray
  } | null = null

  for (const [lineIndex, line] of lines.entries()) {
    if (!openingFence) {
      const match = /^( {0,3})(`{3,}|~{3,})([ \t]*)([\w+-]*)([^\n]*)$/.exec(line)
      if (!match) continue

      const fence = match[2]
      const language = match[4].toLowerCase()
      openingFence = {
        character: fence[0] as '`' | '~',
        length: fence.length,
        language,
        lineIndex,
        match,
      }
      continue
    }

    const closingFence = new RegExp(
      `^ {0,3}${openingFence.character}{${openingFence.length},}[ \\t]*$`
    )
    if (closingFence.test(line)) {
      openingFence = null
    }
  }

  if (!openingFence || diagramKind(openingFence.language) === null) return content

  const [, indent, fence, spacing, , remainder] = openingFence.match
  lines[openingFence.lineIndex] =
    `${indent}${fence}${spacing}` + `weworkstreaming${openingFence.language}${remainder}`
  return lines.join('\n')
}

function reactNodeToText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(reactNodeToText).join('')
  return ''
}

function formatMarkdownLineLabel(target: Extract<MarkdownLinkTarget, { kind: 'file' }>): string {
  if (typeof target.lineStart !== 'number') return ''
  if (typeof target.lineEnd === 'number' && target.lineEnd !== target.lineStart) {
    return `lines ${target.lineStart}-${target.lineEnd}`
  }
  return `line ${target.lineStart}`
}

function getMarkdownFileOpenOptions(
  target: Extract<MarkdownLinkTarget, { kind: 'file' }>
): MarkdownFileOpenOptions | undefined {
  if (target.fragment) return { fragment: target.fragment }
  if (typeof target.lineStart !== 'number' && !target.isDirectory) return undefined
  return {
    lineStart: target.lineStart,
    lineEnd: target.lineEnd,
    isDirectory: target.isDirectory,
  }
}

function getMarkdownFileIcon(path: string): ReactNode {
  return (
    <FileReferenceIcon
      path={path}
      className="h-3.5 w-3.5 shrink-0"
      data-testid="assistant-markdown-link-icon"
    />
  )
}

function AssistantMarkdownLink({
  href,
  citation,
  children,
}: {
  href?: string
  citation?: AssistantFileCitation
  children?: ReactNode
}) {
  const onOpenFile = useContext(MarkdownFileOpenContext)
  const { openExternalUrl, navigateTo, translate } = useMarkdownServices()
  const linkContent = (
    <MarkdownLinkScope.Provider value={true}>{children}</MarkdownLinkScope.Provider>
  )
  const inDocument = useContext(MarkdownSourceLinesContext)
  const target: MarkdownLinkTarget =
    citation ?? classifyMarkdownLink(href, inDocument ? 'document' : 'open')
  const icon =
    target.kind === 'file' ? (
      target.isDirectory ? (
        <Folder
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0"
          data-testid="assistant-markdown-link-icon"
        />
      ) : (
        getMarkdownFileIcon(target.path)
      )
    ) : (
      <Link2
        aria-hidden="true"
        className="h-3.5 w-3.5 shrink-0"
        data-testid="assistant-markdown-link-icon"
      />
    )

  if (target.kind === 'file') {
    const filePath = target.path
    const artifact = citation?.artifact
    const lineLabel =
      artifact?.kind === 'document'
        ? `${translate('citation.page')} ${artifact.page}`
        : artifact?.kind === 'presentation'
          ? [
              artifact.slide
                ? `${translate('citation.slide')} ${artifact.slide}`
                : artifact.slideId,
              artifact.objectId ? citation?.label || artifact.objectId : undefined,
            ]
              .filter(Boolean)
              .join(', ')
          : artifact?.kind === 'workbook'
            ? `${artifact.sheet}${artifact.range ? `!${artifact.range}` : `, ${citation?.label || artifact.objectId}`}`
            : formatMarkdownLineLabel(target)
    const tooltip = lineLabel ? `${target.path} (${lineLabel})` : target.path || href || ''
    const openOptions = getMarkdownFileOpenOptions(target)
    return (
      <Tooltip
        label={tooltip}
        align="start"
        testId="assistant-markdown-link-tooltip"
        className="min-w-0 max-w-full !shrink align-baseline"
      >
        <ControlButton
          variant="unstyled"
          type="button"
          className={ASSISTANT_MARKDOWN_LINK_CLASS}
          data-testid="assistant-markdown-link"
          data-citation-purpose={citation?.purpose}
          data-search-excluded={citation ? true : undefined}
          disabled={!onOpenFile}
          onClick={() => {
            if (openOptions) {
              onOpenFile?.(filePath, openOptions)
              return
            }
            onOpenFile?.(filePath)
          }}
          aria-label={tooltip}
        >
          {icon}
          <span
            className="min-w-0 whitespace-normal [overflow-wrap:anywhere]"
            data-testid="assistant-markdown-link-label"
          >
            {linkContent}
          </span>
          {lineLabel ? (
            <span className="shrink-0" data-testid="assistant-markdown-link-line">
              ({lineLabel})
            </span>
          ) : null}
        </ControlButton>
      </Tooltip>
    )
  }

  if (target.kind === 'internal') {
    return (
      <ControlButton
        variant="unstyled"
        type="button"
        className={ASSISTANT_MARKDOWN_LINK_CLASS}
        data-testid="assistant-markdown-link"
        disabled={!navigateTo}
        onClick={() => navigateTo?.(target.path)}
      >
        {icon}
        <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{linkContent}</span>
      </ControlButton>
    )
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={ASSISTANT_MARKDOWN_LINK_CLASS}
      data-testid="assistant-markdown-link"
      onClick={event => {
        event.preventDefault()
        event.stopPropagation()
        if (!href) return
        void Promise.resolve(openExternalUrl(href)).catch(error => {
          console.error('[Wework] Failed to open assistant link', {
            error: error instanceof Error ? error.name : typeof error,
          })
        })
      }}
    >
      {icon}
      <span
        className="min-w-0 whitespace-normal [overflow-wrap:anywhere]"
        data-testid="assistant-markdown-link-label"
      >
        {linkContent}
      </span>
    </a>
  )
}
