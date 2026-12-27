import { useDiagramParts } from './useDiagramParts'
import { MermaidDiagram } from './MermaidDiagram'
import { ErrorNotice } from './errors/ErrorNotice'
import { useMarkdownImages, useMarkdownSections, type MarkdownSection } from './useMarkdownImages'
import { mobileTokens } from '@/mobileTokens'
import { showErrorAlert } from '@/services/errorAlerts'
import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import { memo, useCallback, useMemo, useRef } from 'react'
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

export const AssistantMarkdown = memo(function AssistantMarkdown({
  children,
  galleryPaths,
  fileChanges,
  onOutputCopied,
  muted = false,
  streaming = false,
}: AssistantMarkdownProps) {
  const theme = useTheme()
  const latestContent = useRef(children)
  latestContent.current = children
  const content = useBufferedStreamingText(
    children,
    streaming,
    children.length < 4_000 ? 48 : children.length < 32_000 ? 96 : 160
  )
  const hasDefinitions = useMemo(() => hasMarkdownReferenceDefinitions(content), [content])
  const splitVisualizations = useMemo(createStreamingVisualizationSplitter, [])
  const chunks = useMemo(
    () =>
      splitVisualizations(content, streaming).flatMap<string | CodexInlineVisualization>(part => {
        if (part.kind === 'visualization') return [part]
        return hasDefinitions ? [part.content] : splitStaticMarkdownChunks(part.content)
      }),
    [content, hasDefinitions, streaming, splitVisualizations]
  )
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
  // extractMarkdownLinks only accepts destinations ending in ')'. Reuse the parsed
  // links when a stream appends prose after the last complete destination.
  const linkSource = useMemo(() => content.slice(0, content.lastIndexOf(')') + 1), [content])
  const { imageFileLinks, githubLinks } = useMemo(() => {
    const images = new Map<string, { href: string; title: string }>()
    const github = new Map<string, { href: string; label: string }>()
    for (const link of extractMarkdownLinks(linkSource)) {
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
  }, [linkSource])
  const tokens = mobileTokens(theme.dark)
  const markdownStyle = useMemo<MarkdownStyle>(() => {
    const textColor = muted ? theme.colors.onSurfaceVariant : theme.colors.onBackground
    const subtleSurface = theme.colors.elevation.level2
    const inlineCodeBg = theme.dark ? 'rgba(255, 255, 255, 0.11)' : 'rgba(15, 23, 42, 0.055)'
    return {
      paragraph: {
        color: textColor,
        fontSize: muted ? 14 : 15.5,
        lineHeight: muted ? 21 : 23.5,
        marginTop: 0,
        marginBottom: muted ? 8 : 11,
      },
      h1: {
        color: textColor,
        fontSize: muted ? 17 : 20,
        lineHeight: muted ? 24 : 27,
        fontWeight: '700',
        marginTop: 8,
        marginBottom: 10,
      },
      h2: {
        color: textColor,
        fontSize: muted ? 16 : 18,
        lineHeight: muted ? 23 : 25,
        fontWeight: '700',
        marginTop: 8,
        marginBottom: 9,
      },
      h3: {
        color: textColor,
        fontSize: muted ? 15 : 16.5,
        lineHeight: muted ? 22 : 23.5,
        fontWeight: '700',
        marginTop: 6,
        marginBottom: 7,
      },
      h4: { color: textColor, fontSize: 15.5, lineHeight: 22, fontWeight: '700' },
      h5: { color: textColor, fontSize: 15, lineHeight: 21, fontWeight: '600' },
      h6: {
        color: theme.colors.onSurfaceVariant,
        fontSize: 14,
        lineHeight: 20,
        fontWeight: '600',
      },
      strong: { color: textColor },
      em: { color: textColor },
      list: {
        color: textColor,
        fontSize: muted ? 14 : 15.5,
        lineHeight: muted ? 21 : 23.5,
        marginTop: 0,
        marginBottom: muted ? 8 : 11,
        marginLeft: 14,
        markerMinWidth: 14,
        gapWidth: 8,
        itemSpacing: muted ? 3 : 8,
        bulletSize: muted ? 3 : 3.2,
        bulletColor: textColor,
        markerColor: theme.colors.onSurfaceVariant,
      },
      code: {
        color: theme.colors.onSurface,
        backgroundColor: inlineCodeBg,
        borderColor: 'transparent',
        fontSize: muted ? 12.5 : 13.5,
      },
      codeBlock: {
        color: theme.colors.onSurface,
        backgroundColor: subtleSurface,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 12,
        padding: 12,
        fontSize: 13.5,
        lineHeight: 20,
        marginTop: 2,
        marginBottom: 12,
        syntaxColors: theme.dark
          ? {
              keyword: '#c792ea',
              string: '#c3e88d',
              number: '#f78c6c',
              constant: '#ffcb6b',
              comment: '#8a9aa9',
              function: '#82aaff',
              type: '#ffcb6b',
              property: '#89ddff',
              tag: '#f07178',
              attribute: '#c3e88d',
            }
          : {
              keyword: '#7c3aed',
              string: '#15803d',
              number: '#c2410c',
              constant: '#a16207',
              comment: '#64748b',
              function: '#1d4ed8',
              type: '#a16207',
              property: '#0369a1',
              tag: '#be123c',
              attribute: '#15803d',
            },
      },
      blockquote: {
        color: theme.colors.onSurfaceVariant,
        borderColor: theme.colors.outline,
        borderWidth: 3,
        gapWidth: 10,
        backgroundColor: theme.colors.elevation.level1,
        borderRadius: 10,
        padding: 10,
        marginTop: 0,
        marginBottom: 11,
        fontSize: muted ? 14 : 15.5,
        lineHeight: muted ? 21 : 23.5,
      },
      link: { color: tokens.accentInk, underline: false },
      thematicBreak: {
        color: theme.colors.outlineVariant,
        height: StyleSheet.hairlineWidth,
        marginTop: 8,
        marginBottom: 12,
      },
      table: {
        color: textColor,
        fontSize: 14,
        lineHeight: 20,
        headerBackgroundColor: subtleSurface,
        headerTextColor: textColor,
        rowEvenBackgroundColor: theme.colors.background,
        rowOddBackgroundColor: theme.colors.elevation.level1,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 8,
        cellPaddingHorizontal: 10,
        cellPaddingVertical: 8,
        marginBottom: 14,
      },
      taskList: {
        checkedColor: theme.colors.primary,
        borderColor: theme.colors.outline,
        checkmarkColor: theme.colors.onPrimary,
        checkedTextColor: theme.colors.onSurfaceVariant,
        checkboxSize: 17,
        checkboxBorderRadius: 4,
      },
      image: { maxHeight: 320, resizeMode: 'contain', borderRadius: 10, marginBottom: 14 },
    }
  }, [muted, theme.colors, theme.dark, tokens.accentInk])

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
    <View style={[styles.visualization, { borderColor: colors.outlineVariant }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`全屏打开交互预览，${title}`}
        testID="markdown-visualization-open"
        onPress={() => preview.openVisualization(location)}
        style={({ pressed }) => [
          styles.visualizationHeader,
          {
            backgroundColor: pressed ? colors.elevation.level2 : colors.elevation.level1,
          },
        ]}
      >
        <Text style={styles.visualizationTitle} variant="titleSmall" numberOfLines={2}>
          {title}
        </Text>
        <Ionicons name="expand-outline" size={18} color={colors.onSurfaceVariant} />
      </Pressable>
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
  streaming,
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
  visualization: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    marginVertical: 8,
    overflow: 'hidden',
  },
  visualizationHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
    minHeight: 48,
  },
  visualizationTitle: { flex: 1 },
  imageLinks: { gap: 8, marginBottom: 12 },
  imageLink: { borderRadius: 10, padding: 12 },
})
