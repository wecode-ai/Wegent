import { RestoredPageContext } from '@/hooks/transcriptPresentation'
import { useMarkdownStyle } from './useMarkdownStyle'
import { useDiagramParts } from './useDiagramParts'
import { MermaidDiagram } from './MermaidDiagram'
import { ErrorNotice } from './errors/ErrorNotice'
import { useMarkdownImages, useMarkdownSections, type MarkdownSection } from './useMarkdownImages'
import { mobileTokens } from '@/mobileTokens'
import { showErrorAlert } from '@/services/errorAlerts'
import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import { memo, use, useCallback, useLayoutEffect, useMemo, useRef } from 'react'
import {
  EnrichedMarkdownText,
  type AccessibilityLabels,
  type MarkdownStyle,
  type TextSelectionMenuConfig,
} from 'react-native-enriched-markdown'
import { Linking, Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { MobileVisualizationPreview } from './files/MobileVisualizationPreview'
import { resolveVisualizationPath } from '../../../packages/chat-core/src/inline-visualization'
import {
  createStreamingVisualizationSplitter,
  type CodexInlineVisualization,
  type CodexInlineVisualizationPart,
} from '../../../packages/chat-core/src/codex-directives'
import type { TurnFileChangesSummary } from '../../../packages/chat-core/src/runtime'
import {
  classifyMarkdownLink,
  extractMarkdownLinks,
} from '../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import {
  hasMarkdownReferenceDefinitions,
  splitStaticMarkdownChunks,
} from '../../../packages/collaboration/src/markdown/assistantMarkdownWindowing'
import { useBufferedStreamingText } from '../../../packages/collaboration/src/markdown/useBufferedStreamingText'

import type { RecordOutputCopy } from '@/telemetry/outputCopyContext'

interface AssistantMarkdownProps {
  children: string
  galleryPaths?: ReadonlySet<string>
  fileChanges?: TurnFileChangesSummary
  onOutputCopied?: RecordOutputCopy
  muted?: boolean
  streaming?: boolean
}

const ACCESSIBILITY_LABELS: AccessibilityLabels = {
  list: {
    bulletPoint: '项目符号',
    nestedBulletPoint: '嵌套项目符号',
    orderedItem: '列表第 {n} 项',
    nestedOrderedItem: '嵌套列表第 {n} 项',
  },
  blockquote: { quote: '引用', nestedQuote: '嵌套引用' },
  table: { row: '第 {n} 行：{content}' },
  rotor: { headings: '标题', links: '链接', images: '图片' },
}

const MARKDOWN_FLAGS = { latexMath: false } as const
const STREAMING_CONFIG = { tableMode: 'progressive', codeBlockMode: 'progressive' } as const
const SELECTION_MENU: TextSelectionMenuConfig = {
  copy: { label: '复制' },
  copyAsMarkdown: { enabled: true, label: '复制为 Markdown' },
  copyImageUrl: {
    label: '复制图片地址',
    pluralLabels: { other: '复制 {count} 个图片地址' },
  },
}

// Directive metadata is not Markdown. Parse each text run independently so
// brackets in a chart title cannot become part of a later link label.
function createLinkReader() {
  let through = 0
  let anchor: CodexInlineVisualizationPart | undefined
  let confirmed: ReturnType<typeof extractMarkdownLinks> = []
  let tail = ''
  let links = confirmed
  const complete = (text: string) => text.slice(0, text.lastIndexOf(')') + 1)
  return (parts: CodexInlineVisualizationPart[]) => {
    // The splitter reuses confirmed objects only while the entire prefix matches.
    const last = parts.at(-1)
    const end = parts.length - (last?.kind === 'markdown' ? 1 : 0)
    const text = last?.kind === 'markdown' ? last.content : ''
    const source = complete(text)
    if (anchor === parts[end - 1] && through === end && source === tail) return links
    if (through > end || (through && parts[through - 1] !== anchor)) {
      through = 0
      confirmed = []
      links = confirmed
      tail = ''
    }
    const start = through
    const appended: typeof confirmed = []
    for (; through < end; through++) {
      const part = parts[through]!
      if (part.kind !== 'markdown') continue
      const prose = complete(part.content)
      if (through === start && prose === tail) {
        // The former tail is now sealed by a chart. Reuse the published array.
        confirmed = links
        tail = ''
      } else {
        for (const link of extractMarkdownLinks(prose)) appended.push(link)
      }
    }
    anchor = parts[end - 1]
    if (!appended.length && source === tail) return links
    if (appended.length) confirmed = confirmed.concat(appended)
    tail = source
    links = source ? confirmed.concat(extractMarkdownLinks(source)) : confirmed
    return links
  }
}

export const AssistantMarkdown = memo(function AssistantMarkdown({
  children,
  galleryPaths,
  fileChanges,
  onOutputCopied,
  muted = false,
  streaming = false,
}: AssistantMarkdownProps) {
  const restored = streaming && use(RestoredPageContext)
  const latestContent = useRef(children)
  latestContent.current = children
  const content = useBufferedStreamingText(
    children,
    streaming && !restored,
    children.length < 4_000 ? 48 : children.length < 32_000 ? 96 : 160
  )
  const hasDefinitions = useMemo(() => hasMarkdownReferenceDefinitions(content), [content])
  const splitVisualizations = useMemo(createStreamingVisualizationSplitter, [])
  const readLinks = useMemo(createLinkReader, [])
  const { chunks, links } = useMemo(() => {
    const parts = splitVisualizations(content, streaming)
    const chunks = parts.flatMap<string | CodexInlineVisualization>(part => {
      if (part.kind === 'visualization') return [part]
      return hasDefinitions ? [part.content] : splitStaticMarkdownChunks(part.content)
    })
    return { chunks, links: readLinks(parts) }
  }, [content, hasDefinitions, streaming, splitVisualizations, readLinks])
  const sections = useMarkdownSections(chunks, streaming, hasDefinitions, galleryPaths)
  const copyMessage = useCallback(() => {
    const text = latestContent.current
    void Clipboard.setStringAsync(text).then(
      copied => {
        if (copied && text.trim()) onOutputCopied?.('assistant_message')
      },
      error => showErrorAlert(error, { title: '无法复制消息' })
    )
  }, [onOutputCopied])
  const copyCode = useCallback(() => onOutputCopied?.('code_block'), [onOutputCopied])
  const { imageFileLinks, githubLinks } = useMemo(() => {
    const images = new Map<string, { href: string; title: string }>()
    const github = new Map<string, { href: string; label: string }>()
    for (const link of links) {
      const target = classifyMarkdownLink(link.href)
      if (
        target.kind === 'file' &&
        /\.(apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)(?:[?#]|$)/i.test(target.path)
      ) {
        images.set(link.href, link)
        continue
      }
      const match = link.href.match(
        /^https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(pull|issues)\/(\d+)(?:[/?#].*)?$/i
      )
      if (match) {
        const kind = match[1]!.toLowerCase() === 'pull' ? 'PR' : 'Issue'
        const num = match[2]!
        const label = link.title.trim() || `${kind} #${num}`
        github.set(link.href, { href: link.href, label })
      }
    }
    return { imageFileLinks: [...images.values()], githubLinks: [...github.values()] }
  }, [links])
  const markdownStyle = useMarkdownStyle({ muted, variant: 'conversation' })

  return (
    <>
      {sections.map((section, index) =>
        'visualization' in section ? (
          <InlineVisualization
            key={section.key}
            part={section.visualization}
            fileChanges={fileChanges}
          />
        ) : (
          <MarkdownChunk
            key={index}
            {...section}
            markdownStyle={markdownStyle}
            streaming={streaming && index === sections.length - 1}
            trailingMargin={index < sections.length - 1}
            onCopyMessage={copyMessage}
            onCodeCopied={onOutputCopied && copyCode}
          />
        )
      )}
      {githubLinks.length ? <GitHubReferenceChips links={githubLinks} /> : null}
      {imageFileLinks.length ? <ImageFileLinks links={imageFileLinks} /> : null}
    </>
  )
})

const InlineVisualization = memo(function InlineVisualization({
  part,
  fileChanges,
}: {
  part: CodexInlineVisualization
  fileChanges?: TurnFileChangesSummary
}) {
  const preview = useMobileFilePreview()
  const { colors } = useTheme()
  const title = part.title ?? part.file.split(/[\\/]/).at(-1)!
  const path = useMemo(
    () => resolveVisualizationPath(part.file, fileChanges),
    [part.file, fileChanges]
  )
  const target = preview?.target
  const resourceFor = preview?.visualizationResource
  const { file, mode } = part
  const location = useMemo(
    () =>
      path && target && resourceFor
        ? {
            kind: 'visualization' as const,
            file,
            mode,
            title,
            target,
            path,
            resource: resourceFor(path),
          }
        : null,
    [path, target, resourceFor, title, file, mode]
  )
  if (!location || !preview)
    return (
      <ErrorNotice
        testID="markdown-visualization-unavailable"
        title="无法打开交互预览"
        error={
          new Error(
            !target ? '当前会话尚无可访问的文件目录' : '无法在本次文件变更中找到对应的交互内容。'
          )
        }
      />
    )
  return (
    <View>
      <MobileVisualizationPreview
        key={JSON.stringify([
          location.target.deviceId,
          location.target.taskId,
          location.target.path,
          location.path,
        ])}
        location={location}
        inline
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`全屏打开交互预览，${title}`}
        testID="markdown-visualization-open"
        onPress={() => preview.openVisualization(location)}
        style={({ pressed }) => [styles.expand, pressed && { opacity: 0.55 }]}
      >
        <Ionicons name="expand-outline" size={16} color={colors.onSurfaceVariant} />
        <Text variant="labelMedium" style={{ color: colors.onSurfaceVariant }}>
          全屏
        </Text>
      </Pressable>
    </View>
  )
})

const MarkdownChunk = memo(function MarkdownChunk({
  content,
  images,
  markdownStyle,
  streaming,
  trailingMargin,
  onCopyMessage,
  onCodeCopied,
}: MarkdownSection & {
  markdownStyle: MarkdownStyle
  streaming: boolean
  trailingMargin: boolean
  onCodeCopied?: () => void
  onCopyMessage: () => void
}) {
  const { markdown, failures } = useMarkdownImages({ content, images })
  const parts = useDiagramParts(markdown, streaming)
  return (
    <>
      {parts.map((part, index) => (
        <MarkdownPart
          key={index}
          {...part}
          markdownStyle={markdownStyle}
          trailingMargin={index < parts.length - 1 || trailingMargin}
          streaming={streaming && index === parts.length - 1 && !part.diagram}
          onCopyMessage={onCopyMessage}
          onCodeCopied={onCodeCopied}
        />
      ))}
      {failures.map(({ error, retry }, index) => (
        <ErrorNotice
          key={index}
          error={error}
          title="无法加载图片"
          testID={`markdown-image-error-${index}`}
          onRetry={retry}
        />
      ))}
    </>
  )
})

const MarkdownPart = memo(function MarkdownPart({
  markdown,
  diagram,
  markdownStyle,
  trailingMargin,
  streaming: live,
  onCopyMessage,
  onCodeCopied,
}: {
  markdown: string
  diagram?: string
  markdownStyle: MarkdownStyle
  trailingMargin: boolean
  streaming: boolean
  onCopyMessage: () => void
  onCodeCopied?: () => void
}) {
  const filePreview = useMobileFilePreview()
  const { dark } = useTheme()
  const menuItems = useMemo(
    () => [{ text: '复制整条消息', onPress: onCopyMessage }],
    [onCopyMessage]
  )
  const openLink = useCallback(
    ({ url }: { url: string }) => {
      if (filePreview) return filePreview.openLink(url)
      if (!/^(https?:|mailto:|tel:)/i.test(url)) {
        showErrorAlert('当前页面没有可用的文件工作空间。', { title: '无法打开文件' })
        return
      }
      void Linking.openURL(url).catch(error => showErrorAlert(error, { title: '无法打开链接' }))
    },
    [filePreview]
  )
  // Native views animate from zero on mount. Establish a baseline before enabling tail fades.
  const previousLength = useRef<number | null>(null)
  const streaming =
    live &&
    !use(RestoredPageContext) &&
    previousLength.current !== null &&
    markdown.length > previousLength.current
  useLayoutEffect(() => {
    previousLength.current = markdown.length
  }, [markdown.length])
  const text = (
    <EnrichedMarkdownText
      accessibilityLabels={ACCESSIBILITY_LABELS}
      allowFontScaling
      allowTrailingMargin={trailingMargin}
      containerStyle={styles.container}
      contextMenuItems={menuItems}
      enableTaskListItemToggle={false}
      flavor="github"
      lineBreakStrategyIOS="standard"
      markdown={markdown}
      markdownStyle={markdownStyle}
      md4cFlags={MARKDOWN_FLAGS}
      onCopyPress={onCodeCopied}
      onLinkPress={openLink}
      selectable
      selectionMenuConfig={SELECTION_MENU}
      streamingAnimation={streaming}
      streamingConfig={STREAMING_CONFIG}
      testID="assistant-markdown"
      textBreakStrategy="highQuality"
      writingDirection="first-strong"
    />
  )
  return diagram ? (
    <MermaidDiagram key={String(dark) + diagram} code={diagram} onCopied={onCodeCopied}>
      {text}
    </MermaidDiagram>
  ) : (
    text
  )
})

const GitHubReferenceChips = memo(
  function GitHubReferenceChips({ links }: { links: { href: string; label: string }[] }) {
    const filePreview = useMobileFilePreview()
    const theme = useTheme()
    const tokens = mobileTokens(theme.dark)
    const chipBg = theme.dark ? 'rgba(110, 180, 255, 0.12)' : 'rgba(10, 102, 194, 0.065)'
    const openUrl = (url: string) => {
      if (filePreview) return filePreview.openLink(url)
      void Linking.openURL(url).catch(error => showErrorAlert(error, { title: '无法打开链接' }))
    }
    return (
      <View style={styles.githubChips}>
        {links.map((link, index) => (
          <Pressable
            key={link.href}
            accessibilityRole="link"
            accessibilityLabel={`在 GitHub 中打开 ${link.label}`}
            onPress={() => openUrl(link.href)}
            style={({ pressed }) => [
              styles.githubChip,
              { backgroundColor: chipBg },
              pressed && styles.githubChipPressed,
            ]}
            testID={`markdown-github-link-${index}`}
          >
            <Ionicons name="logo-github" size={12} color={tokens.accentInk} />
            <Text numberOfLines={1} style={[styles.githubChipText, { color: tokens.accentInk }]}>
              {link.label}
            </Text>
            <Ionicons name="open-outline" size={11} color={tokens.accentInk} />
          </Pressable>
        ))}
      </View>
    )
  },
  (before, after) =>
    before.links === after.links ||
    (before.links.length === after.links.length &&
      before.links.every(
        (link, i) => link.href === after.links[i]?.href && link.label === after.links[i]?.label
      ))
)

function ImageFileLinks({ links }: { links: { href: string; title: string }[] }) {
  const filePreview = useMobileFilePreview()
  const theme = useTheme()
  return (
    <View style={styles.imageLinks}>
      {links.map((link, index) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览图片 ${link.title}`}
          disabled={!filePreview?.target}
          key={link.href}
          onPress={() => filePreview?.openLink(link.href)}
          style={[styles.imageLink, { backgroundColor: theme.colors.elevation.level1 }]}
          testID={`markdown-image-preview-${index}`}
        >
          <Text numberOfLines={2}>预览图片 · {link.title}</Text>
        </Pressable>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  container: { width: '100%' },
  githubChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: -2,
    marginBottom: 8,
  },
  githubChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
    maxWidth: '100%',
  },
  githubChipPressed: { opacity: 0.72 },
  githubChipText: { fontSize: 12, fontWeight: '500', letterSpacing: -0.1, flexShrink: 1 },
  expand: {
    alignSelf: 'flex-end',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 44,
    paddingHorizontal: 6,
  },
  imageLinks: { gap: 8, marginBottom: 12 },
  imageLink: { borderRadius: 10, padding: 12 },
})
