import { useMarkdownStyle } from '../useMarkdownStyle'
import { InterfaceIcon } from '../InterfaceIcon'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  Linking,
  Modal,
  ScrollView,
  Pressable,
  StyleSheet,
  View,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { Text } from 'react-native-paper'
import { EnrichedMarkdownText } from 'react-native-enriched-markdown'
import { issueMarkdownContent } from '../../../../packages/collaboration/src/issue-detail/attachmentMarkdown'
import { extractMarkdownImageOccurrences } from '../../../../packages/collaboration/src/markdown/assistantMarkdownImages'
import { getMarkdownAttachmentId } from '../../../../packages/collaboration/src/markdown/assistantMarkdownLinks'
import { mimeTypeForFileName } from '../../../../packages/chat-core/src/workspace-file-types'
import type { IssueFiles } from '@/services/collaboration'
import { showErrorAlert } from '@/services/errorAlerts'
import { useMobileFilePreview } from '../files/FilePreviewContext'
import { styles, usePalette } from './controls'

// Bound native layout work even when a whole table counts as one segment.
const maxPreviewLength = 3072

function issuePresentation(content: string) {
  const { body, files } = issueMarkdownContent(content)
  const attachments = files.map(file => ({
    name: file.display_name,
    href: 'wegent://attachments/' + file.id,
  }))
  // Native Markdown must never load a path from the active conversation for an Issue.
  const segments: string[] = []
  let offset = 0
  for (const image of extractMarkdownImageOccurrences(body)) {
    segments.push(body.slice(offset, image.start))
    const name = image.alt || '图片'
    if (image.embedded) segments.push(name)
    else attachments.push({ name, href: image.url })
    offset = image.end
  }
  segments.push(body.slice(offset))
  const text = segments.join('').trim()
  const report = /(?:^|\n)Feedback report: (WF-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.exec(
    text
  )
  return {
    markdown: report ? text.slice(0, report.index).trimEnd() : text,
    report: report?.[1],
    attachments,
  }
}

export const IssueBody = memo(function IssueBody({
  content,
  files,
  collapsible,
  id,
}: {
  content: string
  collapsible?: boolean
  files: IssueFiles
  id: string
}) {
  const preview = useMobileFilePreview()
  const { colors, accent, sub } = usePalette()
  const { markdown, report, attachments } = useMemo(() => issuePresentation(content), [content])
  const [expanded, setExpanded] = useState(false)
  const [limit, setLimit] = useState(768)
  const partial = collapsible && !expanded && markdown.length > limit
  const previewText = useMemo(() => {
    if (!partial) return markdown
    const prefix = markdown.slice(0, limit)
    const boundary = prefix.lastIndexOf('\n')
    const clipped = prefix.slice(0, boundary > limit / 2 ? boundary : limit)
    const link = clipped.indexOf('](', clipped.lastIndexOf(')') + 1)
    const safe = link < 0 ? clipped : clipped.slice(0, link + 1)
    return safe.replace(/[\uD800-\uDBFF]$/, '') + '…'
  }, [partial, markdown, limit])
  const [previewHeight, setPreviewHeight] = useState(0)
  const [reader, setReader] = useState<'preview' | 'source'>()
  const [copied, setCopied] = useState(false)
  async function copySource() {
    try {
      const clipboard = await import('expo-clipboard')
      if (!(await clipboard.setStringAsync(markdown))) throw new Error('复制失败')
      setCopied(true)
    } catch (error) {
      showErrorAlert(error, { title: '无法复制正文' })
    }
  }
  const [opening, setOpening] = useState<string>()
  const request = useRef<AbortController | null>(null)
  useEffect(() => {
    setOpening(undefined)
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [files, id])
  useEffect(() => {
    if (
      opening &&
      !attachments.some(file => file.href === opening) &&
      !markdown.includes(opening)
    ) {
      request.current?.abort()
    }
  }, [attachments, markdown, opening])
  const markdownStyle = useMarkdownStyle({
    plainInlineCode: true,
    linkColor: accent,
    secondaryColor: sub,
  })
  async function open(href: string, label?: string) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setOpening(href)
    try {
      if (!getMarkdownAttachmentId(href) && /^(https?:\/\/|mailto:|tel:)/i.test(href)) {
        await Linking.openURL(href)
        return
      }
      if (!preview) throw new Error('文件预览不可用')
      const file = await files.open(href, label, controller.signal)
      if (!controller.signal.aborted) preview.openFile(file)
    } catch (error) {
      if (!controller.signal.aborted) showErrorAlert(error, { title: '无法打开链接或附件' })
    } finally {
      if (request.current === controller) {
        request.current = null
        setOpening(undefined)
      }
    }
  }
  const collapsed = collapsible && !expanded && previewHeight > 0
  const previewProps = collapsible
    ? {
        previewLines: 8,
        onPreviewLayout: ({ nativeEvent }: { nativeEvent: { height: number } }) => {
          if (partial && limit < maxPreviewLength && nativeEvent.height === 0) {
            setLimit(Math.min(markdown.length, limit * 2))
            return
          }
          setPreviewHeight(nativeEvent.height)
        },
      }
    : {}
  const bodyProps = {
    markdown,
    markdownStyle,
    enableTaskListItemToggle: false,
    flavor: 'github' as const,
    allowTrailingMargin: false,
    allowFontScaling: true,
    onLinkPress: ({ url }: { url: string }) => void open(url),
  }
  function action(key: string, label: string, onPress: () => void) {
    return (
      <Pressable
        accessibilityRole="button"
        testID={'collab-' + key + '-' + id}
        onPress={onPress}
        style={{ minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 }}
      >
        <Text style={{ color: accent }}>{label}</Text>
      </Pressable>
    )
  }
  return (
    <View style={{ gap: 8 }}>
      {!!markdown && (
        <View>
          <View style={collapsed ? { height: previewHeight, overflow: 'hidden' } : undefined}>
            <EnrichedMarkdownText
              {...bodyProps}
              key={partial ? limit : 'full'}
              markdown={previewText}
              {...previewProps}
              selectable={!collapsed}
              containerStyle={{ flexShrink: 0 }}
              testID={'collab-body-' + id}
            />
          </View>
          {collapsible && (
            <View style={[styles.row, { justifyContent: 'flex-end' }]}>
              {(previewHeight > 0 || markdown.length > limit) && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded }}
                  onPress={() => setExpanded(v => !v)}
                  style={[styles.row, { minHeight: 44, paddingHorizontal: 8 }]}
                  testID={'collab-expand-' + id}
                >
                  <Text style={{ color: accent }}>{expanded ? '收起' : '展开全文'}</Text>
                  <InterfaceIcon
                    name={expanded ? 'chevron-up' : 'chevron-down'}
                    color={accent}
                    size={14}
                  />
                </Pressable>
              )}
              {action('fullscreen', '全屏查看', () => {
                setCopied(false)
                setReader('preview')
              })}
            </View>
          )}
          {reader && (
            <Modal
              visible
              presentationStyle="fullScreen"
              animationType="slide"
              onRequestClose={() => setReader(undefined)}
            >
              <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
                <View
                  style={[
                    styles.row,
                    { justifyContent: 'space-between', flexWrap: 'wrap', paddingHorizontal: 8 },
                  ]}
                >
                  {action('close', '关闭', () => setReader(undefined))}
                  {action('mode', reader === 'preview' ? '查看源码' : '预览', () =>
                    setReader(reader === 'preview' ? 'source' : 'preview')
                  )}
                  {action('copy', copied ? '已复制' : '复制源码', () => void copySource())}
                </View>
                <ScrollView key={reader} contentContainerStyle={{ padding: 16 }}>
                  {reader === 'source' ? (
                    <Text selectable style={{ fontFamily: 'Courier', lineHeight: 24 }}>
                      {markdown}
                    </Text>
                  ) : (
                    <EnrichedMarkdownText
                      {...bodyProps}
                      selectable
                      testID={'collab-reader-' + id}
                    />
                  )}
                </ScrollView>
              </SafeAreaView>
            </Modal>
          )}
        </View>
      )}
      {!!report && (
        <Text
          selectable
          numberOfLines={1}
          ellipsizeMode="middle"
          style={[styles.caption, { color: sub }]}
        >
          反馈编号 · {report}
        </Text>
      )}
      {attachments.length > 0 && (
        <View
          style={{
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: colors.outlineVariant,
            borderRadius: 14,
            overflow: 'hidden',
          }}
        >
          {attachments.map(({ name, href }, index) => {
            const image = mimeTypeForFileName(name).startsWith('image/')
            return (
              <Pressable
                key={index}
                testID={'collab-file-' + id + '-' + index}
                accessibilityRole="button"
                accessibilityLabel={'打开' + (image ? '图片' : '附件') + '，' + name}
                accessibilityState={{ busy: opening === href, disabled: !!opening }}
                disabled={!!opening}
                onPress={() => void open(href, name)}
                style={({ pressed }) => [
                  styles.row,
                  {
                    paddingHorizontal: 13,
                    minHeight: 54,
                    paddingVertical: 10,
                    borderTopWidth: index ? StyleSheet.hairlineWidth : 0,
                    borderColor: colors.outlineVariant,
                    backgroundColor: pressed ? colors.surfaceVariant : colors.surface,
                  },
                ]}
              >
                <InterfaceIcon
                  name={
                    image
                      ? 'image-outline'
                      : /\.zip$/i.test(name)
                        ? 'archive-outline'
                        : 'document-outline'
                  }
                  size={21}
                  color={accent}
                />
                <Text
                  numberOfLines={1}
                  ellipsizeMode="middle"
                  style={[styles.fill, { fontSize: 15 }]}
                >
                  {name}
                </Text>
                {opening === href ? (
                  <ActivityIndicator size="small" color={accent} />
                ) : (
                  <InterfaceIcon name="chevron-forward" size={16} color={sub} />
                )}
              </Pressable>
            )
          })}
        </View>
      )}
    </View>
  )
})
