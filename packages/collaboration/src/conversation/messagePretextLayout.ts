import { layout, prepare } from '@chenglou/pretext'
import type { PreparedText } from '@chenglou/pretext'
import type { Attachment } from '@wegent/chat-core/runtime'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { isImageAttachment } from '../issue-detail/attachmentPresentation'
import { COLLAPSED_PROCESSING_HEIGHT } from './blocks/ToolBlocksDisplay'
import { DEFAULT_CODE_FONT_SIZE, DEFAULT_UI_FONT_SIZE } from '../theme/typography'
import { diagramPreviewHeight } from '../markdown/diagramLayout'
import { splitMarkdownCodeBlocks } from '../markdown/markdownCodeBlocks'
import { decodeMessageQuoteBody, splitMessageQuote } from './messageQuoteFormat'

const DEFAULT_LAYOUT_WIDTH = 720
const MIN_TEXT_WIDTH = 160
export interface MessageLayoutTypography {
  font: string
  userFont: string
  lineHeight: number
  userLineHeight: number
  codeLineHeight: number
  rootFontSize: number
  textBubbleMaxWidth?: number
  textBubbleMaxWidthRatio?: number
  textBubbleMinClearance?: number
  assistantBubblePadding?: number
}

export const MESSAGE_LAYOUT_CSS_PROPERTIES = [
  '--text-chat',
  '--text-base',
  '--font-ui',
  '--font-weight-ui',
  '--text-code',
  '--conversation-text-bubble-max-width',
  '--conversation-text-bubble-max-width-ratio',
  '--conversation-text-bubble-min-clearance',
  '--conversation-assistant-bubble-padding',
] as const

interface MessageLayoutStyleValues {
  fontFamily: string
  fontWeight: string
  rootFontSize: string
  properties: Readonly<Record<string, string>>
}

export function messageLayoutTypographyFromStyles(
  style: MessageLayoutStyleValues
): MessageLayoutTypography {
  const size = Number.parseFloat(style.properties['--text-chat'] ?? '') || DEFAULT_UI_FONT_SIZE
  const userSize = Number.parseFloat(style.properties['--text-base'] ?? '') || size
  const family =
    style.properties['--font-ui']?.trim() || style.fontFamily || 'system-ui, sans-serif'
  const weight = style.properties['--font-weight-ui']?.trim() || style.fontWeight || '400'
  const rootSize = Number.parseFloat(style.rootFontSize) || 16
  const ratio = Number.parseFloat(
    style.properties['--conversation-text-bubble-max-width-ratio'] ?? ''
  )
  const clearance = Number.parseFloat(
    style.properties['--conversation-text-bubble-min-clearance'] ?? ''
  )
  return {
    rootFontSize: rootSize,
    textBubbleMaxWidth:
      Number.parseFloat(style.properties['--conversation-text-bubble-max-width'] ?? '') ||
      undefined,
    textBubbleMaxWidthRatio: Number.isFinite(ratio) && ratio > 0 && ratio <= 1 ? ratio : undefined,
    textBubbleMinClearance: Number.isFinite(clearance) && clearance >= 0 ? clearance : undefined,
    assistantBubblePadding:
      Number.parseFloat(style.properties['--conversation-assistant-bubble-padding'] ?? '') ||
      undefined,
    font: `${weight} ${size}px ${family}`,
    userFont: `${weight} ${userSize}px ${family}`,
    // Body leading-6 is 1.5rem; virtualized compact cards cannot define this input.
    lineHeight: rootSize * 1.5,
    userLineHeight: rootSize * 1.25,
    codeLineHeight:
      (Number.parseFloat(style.properties['--text-code'] ?? '') || DEFAULT_CODE_FONT_SIZE) * 1.8,
  }
}

export function readMessageLayoutTypography(element?: HTMLElement | null): MessageLayoutTypography {
  const style = element ? getComputedStyle(element) : null
  return messageLayoutTypographyFromStyles({
    fontFamily: style?.fontFamily ?? '',
    fontWeight: style?.fontWeight ?? '',
    rootFontSize:
      typeof document === 'undefined'
        ? '16px'
        : getComputedStyle(document.documentElement).fontSize,
    properties: Object.fromEntries(
      MESSAGE_LAYOUT_CSS_PROPERTIES.map(name => [name, style?.getPropertyValue(name) ?? ''])
    ),
  })
}

const DEFAULT_TYPOGRAPHY = readMessageLayoutTypography()
const USER_CONTENT_HORIZONTAL_PADDING = 32
const USER_MAX_WIDTH_RATIO = 0.8
const HOVER_ACTION_HEIGHT = 20
const MIN_ASSISTANT_ROW_HEIGHT = 44
const MIN_USER_ROW_HEIGHT = 48
const COLLAPSED_USER_TEXT_HEIGHT = 176
const MAX_QUOTE_MEASURE_LENGTH = 512
const IMAGE_ATTACHMENT_HEIGHT = 80
const DOCUMENT_ATTACHMENT_HEIGHT = 34
const FAILED_ASSISTANT_CARD_HEIGHT = 128
const FINAL_ARTIFACT_CARD_HEIGHT = 76
const MESSAGE_VERTICAL_BUFFER = 12
const MAX_LAYOUT_CACHE_SIZE = 1200
const STREAMING_MESSAGE_INTRINSIC_HEIGHT = 220
// `MarkdownCodeBlock` renders fenced code in a horizontally scrolling `<pre>`: `--text-code` at
// `line-height: 1.8`, a 40px header, 24px of padding and 20px of margin.
const CODE_BLOCK_CHROME_HEIGHT = 84

const messageLayoutHeightCache = new Map<string, number>()
let messageObjectLayoutHeightCache = new WeakMap<WorkbenchMessage, Map<string, number>>()
let messagePreparedTextCache = new WeakMap<WorkbenchMessage, Map<string, PreparedText>>()
const messageSignatureCache = new WeakMap<WorkbenchMessage, string>()
const blockSignatureCache = new WeakMap<object, string>()
let nextBlockVersion = 0
const typographyKeyCache = new WeakMap<MessageLayoutTypography, string>()
let fontMetricsRevision = 0
let observedFonts: FontFaceSet | undefined

function getTypographyLayoutKey(typography: MessageLayoutTypography): string {
  const cached = typographyKeyCache.get(typography)
  if (cached !== undefined) return cached
  const key = [
    typography.font,
    typography.userFont,
    typography.lineHeight,
    typography.userLineHeight,
    typography.codeLineHeight,
    typography.rootFontSize,
    typography.textBubbleMaxWidth ?? '',
    typography.textBubbleMaxWidthRatio ?? '',
    typography.textBubbleMinClearance ?? '',
    typography.assistantBubblePadding ?? '',
  ].join('|')
  typographyKeyCache.set(typography, key)
  return key
}

export function getMessageFontMetricsRevision(): number {
  const fonts = typeof document === 'undefined' ? undefined : document.fonts
  if (fonts && fonts !== observedFonts) {
    observedFonts = fonts
    fonts.addEventListener('loadingdone', () => {
      fontMetricsRevision += 1
      clearMessagePretextLayoutCache()
    })
  }
  return fontMetricsRevision
}

export function getMessagePretextIntrinsicHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  typography: MessageLayoutTypography = DEFAULT_TYPOGRAPHY
): number {
  if (message.status === 'streaming') {
    return STREAMING_MESSAGE_INTRINSIC_HEIGHT
  }

  const width = normalizeLayoutWidth(containerWidth)
  const layoutKey = `${width}|${getTypographyLayoutKey(typography)}`
  const objectCachedHeight = messageObjectLayoutHeightCache.get(message)?.get(layoutKey)
  if (objectCachedHeight !== undefined) return objectCachedHeight

  const cacheKey = `${getMessageLayoutSignature(message)}|${layoutKey}`
  const cachedHeight = messageLayoutHeightCache.get(cacheKey)
  if (cachedHeight !== undefined) {
    setObjectCachedLayoutHeight(message, layoutKey, cachedHeight)
    return cachedHeight
  }

  const height =
    message.role === 'user'
      ? estimateUserMessageHeight(message, width, typography)
      : estimateAssistantMessageHeight(message, width, typography)

  setCachedLayoutHeight(cacheKey, height)
  setObjectCachedLayoutHeight(message, layoutKey, height)
  return height
}

export function clearMessagePretextLayoutCache() {
  messageLayoutHeightCache.clear()
  messageObjectLayoutHeightCache = new WeakMap()
  messagePreparedTextCache = new WeakMap()
}

function setObjectCachedLayoutHeight(message: WorkbenchMessage, width: string, height: number) {
  const cachedByWidth = messageObjectLayoutHeightCache.get(message)
  if (cachedByWidth) {
    if (cachedByWidth.size >= 8) cachedByWidth.delete(cachedByWidth.keys().next().value!)
    cachedByWidth.set(width, height)
    return
  }
  messageObjectLayoutHeightCache.set(message, new Map([[width, height]]))
}

function resolveTextBubbleMaxWidth(
  containerWidth: number,
  typography: MessageLayoutTypography,
  defaultRatio = 1
): number {
  const ratio = typography.textBubbleMaxWidthRatio ?? defaultRatio
  const clearance = typography.textBubbleMinClearance ?? 0
  const proportionalWidth = Math.min(
    Math.floor(containerWidth * ratio),
    Math.max(MIN_TEXT_WIDTH, containerWidth - clearance)
  )
  return Math.min(proportionalWidth, typography.textBubbleMaxWidth ?? Infinity)
}

function estimateUserMessageHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  typography: MessageLayoutTypography
): number {
  const contentWidth = Math.max(
    MIN_TEXT_WIDTH,
    resolveTextBubbleMaxWidth(containerWidth, typography, USER_MAX_WIDTH_RATIO) -
      USER_CONTENT_HORIZONTAL_PADDING
  )
  const quote = splitMessageQuote(message.content)
  const reply = quote?.reply ?? message.content
  const quoteHeight = quote ? estimateQuoteHeight(message, quote.body, contentWidth, typography) : 0
  const textHeight = reply
    ? measurePretextHeight(
        message,
        reply,
        contentWidth,
        typography.userLineHeight,
        typography.userFont
      )
    : 0
  const replyHeight = shouldCollapseUserMessage(reply)
    ? Math.min(textHeight, COLLAPSED_USER_TEXT_HEIGHT)
    : textHeight
  const bubbleHeight = quoteHeight + replyHeight
  const attachmentHeight = estimateAttachmentStackHeight(message.attachments)
  const contentHeight =
    (bubbleHeight > 0 ? bubbleHeight + MESSAGE_VERTICAL_BUFFER : 0) + attachmentHeight

  return Math.max(MIN_USER_ROW_HEIGHT, contentHeight + HOVER_ACTION_HEIGHT)
}

function estimateQuoteHeight(
  message: WorkbenchMessage,
  body: string,
  width: number,
  typography: MessageLayoutTypography
): number {
  // MessageQuote clamps to two lines with my-1 margins, independently of the reply.
  const { userLineHeight, userFont, rootFontSize } = typography
  const maxHeight = 2 * userLineHeight
  const margin = rootFontSize * 0.5
  if (body.length > MAX_QUOTE_MEASURE_LENGTH || body.includes('\n')) return maxHeight + margin
  const text = decodeMessageQuoteBody(body)
  const height = measurePretextHeight(message, text, width, userLineHeight, userFont)
  return Math.min(maxHeight, height) + margin
}

function estimateAssistantMessageHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  typography: MessageLayoutTypography
): number {
  if (message.status === 'failed' && !message.content.trim()) {
    return FAILED_ASSISTANT_CARD_HEIGHT + HOVER_ACTION_HEIGHT
  }

  const textWidth = Math.max(
    MIN_TEXT_WIDTH,
    resolveTextBubbleMaxWidth(containerWidth, typography, 1) -
      2 * (typography.assistantBubblePadding ?? 0)
  )
  const textHeight = message.content.trim()
    ? measureAssistantMarkdownHeight(message, textWidth, typography)
    : 0
  // A finished turn renders its process section collapsed: one summary row, however many blocks it ran.
  // The per-block rows only exist once the reader opens it, and that re-measure is a real layout change,
  // so budgeting a block row per block counted heights that were never on screen — the conversation's
  // height then fell by exactly that much as each row was reached and measured.
  const blockHeight = (message.blocks?.length ?? 0) > 0 ? COLLAPSED_PROCESSING_HEIGHT : 0
  const finalArtifactsHeight =
    (message.references?.length || message.memoryCitations?.length || message.fileChanges
      ? FINAL_ARTIFACT_CARD_HEIGHT
      : 0) + (message.status === 'failed' ? FAILED_ASSISTANT_CARD_HEIGHT : 0)

  return Math.max(
    MIN_ASSISTANT_ROW_HEIGHT,
    textHeight + blockHeight + finalArtifactsHeight + HOVER_ACTION_HEIGHT + MESSAGE_VERTICAL_BUFFER
  )
}

/**
 * Fenced code does not wrap in the transcript — `MarkdownCodeBlock` renders it in a horizontally
 * scrolling `<pre>` — so measuring the raw source as wrapped text counts every long code line as two
 * or more lines. For a code-heavy answer that made the intrinsic height several times the height the
 * answer actually renders at, which is what pushed the conversation's content height down (and the
 * scrollbar with it) while the reader scrolled up through it.
 */
function measureAssistantMarkdownHeight(
  message: WorkbenchMessage,
  containerWidth: number,
  typography: MessageLayoutTypography
): number {
  let height = 0
  for (const block of splitMarkdownCodeBlocks(message.content)) {
    height +=
      block.kind === 'code'
        ? block.diagram
          ? diagramPreviewHeight(typography.rootFontSize)
          : Math.max(1, block.lineCount) * typography.codeLineHeight + CODE_BLOCK_CHROME_HEIGHT
        : measurePretextHeight(
            message,
            block.content,
            containerWidth,
            typography.lineHeight,
            typography.font
          )
  }
  return height
}

function measurePretextHeight(
  message: WorkbenchMessage,
  text: string,
  width: number,
  lineHeight: number,
  font: string
): number {
  try {
    const prepared = getPreparedMessageText(message, text, font)
    return layout(prepared, Math.max(MIN_TEXT_WIDTH, width), lineHeight).height
  } catch {
    return estimateFallbackTextHeight(text, width, lineHeight)
  }
}

function getPreparedMessageText(
  message: WorkbenchMessage,
  text: string,
  font: string
): PreparedText {
  let preparedBlocks = messagePreparedTextCache.get(message)
  const key = `${font}|${text}`
  const cached = preparedBlocks?.get(key)
  if (cached) return cached

  const prepared = prepare(text, font, { whiteSpace: 'pre-wrap' })
  if (!preparedBlocks) {
    preparedBlocks = new Map()
    messagePreparedTextCache.set(message, preparedBlocks)
  }
  // Preparation is width-independent; keep it with the message, not each width's height.
  preparedBlocks.set(key, prepared)
  return prepared
}

function estimateFallbackTextHeight(text: string, width: number, lineHeight: number): number {
  const averageCharacterWidth = 7
  const charactersPerLine = Math.max(1, Math.floor(width / averageCharacterWidth))
  const lineCount = text.split('\n').reduce((count, line) => {
    return count + Math.max(1, Math.ceil(line.length / charactersPerLine))
  }, 0)

  return lineCount * lineHeight
}

function estimateAttachmentStackHeight(attachments: Attachment[] | undefined): number {
  if (!attachments?.length) return 0

  const hasImages = attachments.some(isImageAttachment)
  const documentCount = attachments.filter(attachment => !isImageAttachment(attachment)).length
  return (
    (hasImages ? IMAGE_ATTACHMENT_HEIGHT + MESSAGE_VERTICAL_BUFFER : 0) +
    documentCount * (DOCUMENT_ATTACHMENT_HEIGHT + MESSAGE_VERTICAL_BUFFER)
  )
}

function shouldCollapseUserMessage(content: string): boolean {
  return content.length > 600 || content.split('\n').length > 10
}

function normalizeLayoutWidth(width: number): number {
  const normalizedWidth = Number.isFinite(width) && width > 0 ? width : DEFAULT_LAYOUT_WIDTH
  return Math.max(MIN_TEXT_WIDTH, Math.round(normalizedWidth))
}

export function getMessageLayoutSignature(message: WorkbenchMessage): string {
  const cached = messageSignatureCache.get(message)
  if (cached) return cached
  const signature = [
    message.id,
    message.role,
    message.status,
    message.runtimeStatus ?? '',
    stableTextHash(message.content),
    message.error ? stableTextHash(message.error) : '',
    getBlockSignature(message),
    getAttachmentSignature(message.attachments),
    message.references?.length ?? 0,
    message.memoryCitations?.length ?? 0,
    message.fileChanges
      ? `${message.fileChanges.status}:${message.fileChanges.file_count}:${message.fileChanges.additions}:${message.fileChanges.deletions}`
      : '',
  ].join('|')
  messageSignatureCache.set(message, signature)
  return signature
}

function getBlockSignature(message: WorkbenchMessage): string {
  return (message.blocks ?? [])
    .map(block => {
      const cached = blockSignatureCache.get(block)
      if (cached) return cached
      // Preserve measurements across fresh copies of ordinary blocks. For large or
      // structured results, invalidate on immutable replacement without walking the payload.
      const signature = compactBlockSignature(block) ?? `v${++nextBlockVersion}`
      blockSignatureCache.set(block, signature)
      return signature
    })
    .join(',')
}

// Bound the work per block, including the common flat command arguments.
function compactBlockSignature(block: object): string | undefined {
  let key = ''
  function append(record: Record<string, unknown>, allowToolInput: boolean): boolean {
    for (const name in record) {
      if (!Object.hasOwn(record, name)) continue
      const value = record[name]
      if (value !== null && typeof value === 'object') {
        if (!allowToolInput || name !== 'toolInput' || Array.isArray(value)) return false
        key += 'toolInput{'
        if (!append(value as Record<string, unknown>, false)) return false
        key += '}'
        continue
      }
      const text = String(value)
      if (key.length + name.length + text.length > 1024) return false
      key += `${name.length}:${name}${typeof value}:${text.length}:${text}`
    }
    return true
  }
  return append(block as Record<string, unknown>, true) ? stableTextHash(key) : undefined
}

function getAttachmentSignature(attachments: Attachment[] | undefined): string {
  return (attachments ?? [])
    .map(
      attachment =>
        `${attachment.id}:${attachment.status}:${attachment.file_size}:${attachment.mime_type}`
    )
    .join(',')
}

function stableTextHash(text: string): string {
  let hash = 0
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash * 31 + text.charCodeAt(index)) | 0
  }
  return `${text.length}:${hash}`
}

function setCachedLayoutHeight(cacheKey: string, height: number) {
  if (messageLayoutHeightCache.size >= MAX_LAYOUT_CACHE_SIZE) {
    const oldestKey = messageLayoutHeightCache.keys().next().value
    if (oldestKey) {
      messageLayoutHeightCache.delete(oldestKey)
    }
  }
  messageLayoutHeightCache.set(cacheKey, height)
}
