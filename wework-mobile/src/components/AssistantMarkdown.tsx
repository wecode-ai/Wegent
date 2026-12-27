import { useDiagramParts } from './useDiagramParts'
import Ionicons from '@expo/vector-icons/Ionicons'
import { MermaidDiagram } from './MermaidDiagram'
import { ErrorNotice } from './errors/ErrorNotice'
import { useMarkdownImages, useMarkdownSections, type MarkdownSection } from './useMarkdownImages'
import { showErrorAlert } from '@/services/errorAlerts'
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
  const imageFileLinks = useMemo(() => {
    const images = new Map<string, { href: string; title: string }>()
    for (const link of extractMarkdownLinks(content)) {
      const target = classifyMarkdownLink(link.href)
      if (
        target.kind === 'file' &&
        /\.(apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff?|webp)(?:[?#]|$)/i.test(target.path)
      )
        images.set(link.href, link)
    }
    return [...images.values()]
  }, [content])
  const markdownStyle = useMemo<MarkdownStyle>(() => {
    const textColor = muted ? theme.colors.onSurfaceVariant : theme.colors.onBackground
    const subtleSurface = theme.colors.elevation.level2
    return {
      paragraph: {
        color: textColor,
        fontSize: muted ? 15 : 17,
        lineHeight: muted ? 23 : 27,
        marginTop: 0,
        marginBottom: muted ? 8 : 12,
      },
      h1: {
        color: textColor,
        fontSize: muted ? 18 : 22,
        lineHeight: muted ? 26 : 30,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 12,
      },
      h2: {
        color: textColor,
        fontSize: muted ? 17 : 20,
        lineHeight: muted ? 25 : 28,
        fontWeight: '600',
        marginTop: 8,
        marginBottom: 10,
      },
      h3: {
        color: textColor,
        fontSize: muted ? 16 : 18,
        lineHeight: muted ? 24 : 26,
        fontWeight: '600',
        marginTop: 6,
        marginBottom: 8,
      },
      h4: { color: textColor, fontSize: 17, lineHeight: 25, fontWeight: '600' },
      h5: { color: textColor, fontSize: 16, lineHeight: 24, fontWeight: '600' },
      h6: {
        color: theme.colors.onSurfaceVariant,
        fontSize: 15,
        lineHeight: 23,
        fontWeight: '600',
      },
      strong: { color: textColor },
      em: { color: textColor },
      list: {
        color: textColor,
        fontSize: muted ? 15 : 17,
        lineHeight: muted ? 23 : 27,
        marginTop: 0,
        marginBottom: muted ? 8 : 12,
        marginLeft: 20,
        markerMinWidth: 16,
        gapWidth: 8,
        itemSpacing: muted ? 2 : 6,
        bulletSize: muted ? 4 : 5,
        bulletColor: theme.colors.onSurfaceVariant,
        markerColor: theme.colors.onSurfaceVariant,
      },
      code: {
        color: theme.colors.onSurface,
        backgroundColor: subtleSurface,
        borderColor: theme.colors.outlineVariant,
        fontSize: muted ? 14 : 15,
      },
      codeBlock: {
        color: theme.colors.onSurface,
        backgroundColor: subtleSurface,
        borderColor: theme.colors.outlineVariant,
        borderWidth: StyleSheet.hairlineWidth,
        borderRadius: 10,
        padding: 12,
        fontSize: 14,
        lineHeight: 21,
        marginTop: 2,
        marginBottom: 14,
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
        gapWidth: 12,
        backgroundColor: theme.colors.elevation.level1,
        borderRadius: 8,
        padding: 10,
        marginTop: 0,
        marginBottom: 12,
        fontSize: muted ? 15 : 17,
        lineHeight: muted ? 23 : 27,
      },
      link: { color: theme.colors.primary, underline: true },
      thematicBreak: {
        color: theme.colors.outlineVariant,
        height: StyleSheet.hairlineWidth,
        marginTop: 8,
        marginBottom: 14,
      },
      table: {
        color: textColor,
        fontSize: 15,
        lineHeight: 22,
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
  }, [muted, theme.colors, theme.dark])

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
