import * as Clipboard from 'expo-clipboard'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useMemo, useRef, useState, type ComponentProps } from 'react'
import {
  AccessibilityInfo,
  ActivityIndicator,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'

import {
  buildMessageDisplaySegments,
  fileChangeLabel,
  generatedImagesFromBlocks,
  processingActivityStats,
  processingDurationLabel,
  processingSegmentTitle,
  projectAssistantTimeline,
  shouldCollapseCompletedProcessing,
  timelineAnchors,
  toolCommand,
  type GeneratedImageArtifact,
  type MessageDisplayRow,
  type MessageDisplaySegment,
  type ToolActivityKind,
} from '@/domain/messagePresentation'
import { renderItems } from './TimelineItems'
import { showErrorAlert } from '@/services/errorAlerts'
import { mobileTokens } from '@/mobileTokens'
import type { ChatFileChangesBlock, ChatMessage, ChatToolBlock } from '@/types/runtime'
import { AssistantMarkdown } from './AssistantMarkdown'
import { ErrorNotice } from './errors/ErrorNotice'
import { isRequestUserInputBlock, requestUserInputPayloadKey } from '@/domain/requestUserInput'
import { RequestUserInputCard, type RequestUserInputHandlers } from './RequestUserInputCard'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { useAutomaticCollapse } from './useConversationReading'

interface UserInputPresentation extends RequestUserInputHandlers {
  pendingInputKeys?: ReadonlySet<string>
}

export function ProcessingTimeline({
  message,
  showThinkingBlocks = false,
  onOutputCopied,
  pendingInputKeys,
  onRequestUserInputSubmit,
  onRequestUserInputSkip,
}: {
  message: ChatMessage
  showThinkingBlocks?: boolean
  onOutputCopied?: ComponentProps<typeof AssistantMarkdown>['onOutputCopied']
} & UserInputPresentation) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const cancelled = message.runtimeStatus === 'cancelled'
  const turnEnded =
    !message.runtimeGuidanceSplitBefore &&
    (cancelled || message.status === 'completed' || message.status === 'failed')
  const streaming = !cancelled && message.status === 'streaming'
  const { blocks, interleaved, segments } = useMemo(
    () => projectAssistantTimeline(message, showThinkingBlocks),
    [message, showThinkingBlocks]
  )
  const images = useMemo(() => generatedImagesFromBlocks(message.blocks), [message.blocks])
  const position = timelineAnchors(message)
  const displayGroups = useCallback(
    (source: typeof blocks) =>
      buildMessageDisplaySegments(source, '', showThinkingBlocks, turnEnded),
    [showThinkingBlocks, turnEnded]
  )
  // Child streams keep the visible parent blocks but replace the default
  // segment wrapper. Only interleaved prose changes the grouping boundaries.
  const ordered = interleaved ? segments : undefined
  const rows = useMemo(() => {
    if (streaming) return []
    const displayRows = (source: typeof blocks) =>
      displayGroups(source).flatMap(group => group.rows)
    return ordered
      ? ordered.flatMap(segment =>
          segment.kind === 'processing' ? displayRows(segment.blocks) : []
        )
      : displayRows(blocks)
  }, [blocks, displayGroups, ordered, streaming])
  const [expanded, setExpanded] = useState(false)
  const eligible =
    !interleaved &&
    !cancelled &&
    !message.runtimeGuidanceSplitBefore &&
    !message.runtimeGuidanceContinuation &&
    shouldCollapseCompletedProcessing(message.blocks, message.content, rows, message.status)
  const canCollapse = useMemo(
    () =>
      eligible &&
      !rows.some(
        row =>
          isRequestUserInputRow(row) || (row.type === 'narrative' && row.block.type === 'thinking')
      ),
    [eligible, rows]
  )
  const collapsed = useAutomaticCollapse(canCollapse)
  const hidden = collapsed && !expanded
  const hasFailure = useMemo(
    () =>
      collapsed &&
      (message.status === 'failed' ||
        rows.some(row =>
          row.type === 'tool-group'
            ? row.failed
            : row.type === 'tool'
              ? row.block.status === 'error'
              : row.type === 'narrative' &&
                (row.block.type === 'error' || row.block.status === 'error')
        )),
    [collapsed, message.status, rows]
  )
  const hasTimedRows = useMemo(
    () => rows.some(row => row.type !== 'tool' || !row.background),
    [rows]
  )
  const duration = hasTimedRows
    ? processingDurationLabel(
        message.blocks,
        message.createdAt,
        message.completedAt,
        message.durationMs ?? (message.runtimeStatus ? 0 : undefined)
      )
    : null

  const renderGroup = useCallback(
    (group: MessageDisplaySegment, live: boolean) => (
      <ProcessingSegment
        key={group.id}
        segment={group}
        live={live}
        position={position}
        pendingInputKeys={message.sessionOffset ? undefined : pendingInputKeys}
        onRequestUserInputSubmit={onRequestUserInputSubmit}
        onRequestUserInputSkip={onRequestUserInputSkip}
      />
    ),
    [
      message.sessionOffset,
      pendingInputKeys,
      onRequestUserInputSubmit,
      onRequestUserInputSkip,
      position,
    ]
  )
  const messageId = message.id
  const fileChanges = message.fileChanges?.source
  const { onSurface, onSurfaceVariant } = theme.colors
  const renderSegment = useCallback(
    (segment: (typeof segments)[number], last: boolean) => {
      if (segment.kind === 'content') {
        return (
          <AssistantMarkdown
            key={interleaved ? segment.id : 'content:' + messageId}
            fileChanges={fileChanges}
            streaming={streaming}
            onOutputCopied={onOutputCopied}
          >
            {segment.content}
          </AssistantMarkdown>
        )
      }
      const groups = displayGroups(segment.blocks)
      if (!groups.length) return null
      const origin = position?.(segment.id) ?? 0
      return (
        <View
          key={segment.id}
          style={collapsed ? styles.completedTimeline : styles.timeline}
          testID={`${collapsed ? 'completed-processing' : 'processing-timeline'}-${messageId}`}
        >
          {collapsed ? (
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded }}
              onPress={() => setExpanded(current => !current)}
              style={[styles.completedHeader, { backgroundColor: tokens.compactTagBg }]}
              testID={`completed-processing-toggle-${messageId}`}
            >
              <Ionicons
                color={hasFailure ? tokens.danger : tokens.additions}
                name={hasFailure ? 'alert-circle-outline' : 'checkmark-circle-outline'}
                size={16}
              />
              <Text style={[styles.completedLabel, { color: onSurface }]} variant="bodyMedium">
                {duration}
              </Text>
              <Ionicons
                color={onSurfaceVariant}
                name={expanded ? 'chevron-down' : 'chevron-forward'}
                size={15}
              />
            </Pressable>
          ) : null}
          <View
            accessibilityElementsHidden={hidden}
            importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
            style={[styles.segments, collapsed && styles.completedContent, hidden && styles.hidden]}
            testID={collapsed ? `completed-processing-content-${messageId}` : undefined}
          >
            {renderItems(groups, renderGroup, {
              live: streaming && last,
              position: group => (position?.(group.anchor) ?? origin) - origin,
            })}
          </View>
        </View>
      )
    },
    [
      interleaved,
      messageId,
      fileChanges,
      streaming,
      onOutputCopied,
      displayGroups,
      collapsed,
      expanded,
      tokens,
      hasFailure,
      onSurface,
      duration,
      onSurfaceVariant,
      hidden,
      renderGroup,
      position,
    ]
  )

  return (
    <>
      {cancelled && message.stoppedNotice !== false ? (
        <Text style={styles.completedLabel} variant="bodyMedium" testID="assistant-stopped-notice">
          已停止
        </Text>
      ) : null}
      {!cancelled && !collapsed && duration ? (
        <Text style={styles.completedLabel} variant="bodyMedium">
          {duration}
        </Text>
      ) : null}
      {renderItems(segments, renderSegment, {
        position: interleaved ? segment => position?.(segment.id) : undefined,
        keyOf: segment =>
          segment.kind === 'content' && !interleaved ? 'content:' + messageId : segment.id,
      })}
      {images.length ? <GeneratedImageGallery images={images} /> : null}
    </>
  )
}

function renderRow(row: MessageDisplayRow) {
  return <ProcessingRow key={row.id} row={row} />
}

const ProcessingSegment = memo(
  function ProcessingSegment({
    segment,
    live,
    position,
    ...userInput
  }: {
    segment: MessageDisplaySegment
    live: boolean
    position: ReturnType<typeof timelineAnchors>
  } & UserInputPresentation) {
    if (segment.kind === 'tool') {
      const groups: MessageDisplayRow[][] = []
      for (const row of segment.rows) {
        if (
          isRequestUserInputRow(row) ||
          !groups.length ||
          groups.at(-1)?.some(isRequestUserInputRow)
        )
          groups.push([row])
        else groups.at(-1)!.push(row)
      }
      return (
        <>
          {groups.map((rows, index) => {
            const first = rows[0]!
            if (first.type === 'tool' && isRequestUserInputBlock(first.block)) {
              const key = requestUserInputPayloadKey(first.block.renderPayload)
              return (
                <RequestUserInputCard
                  key={key ?? first.id}
                  block={first.block}
                  active={Boolean(key && userInput.pendingInputKeys?.has(key))}
                  onRequestUserInputSubmit={userInput.onRequestUserInputSubmit}
                  onRequestUserInputSkip={userInput.onRequestUserInputSkip}
                />
              )
            }
            return (
              <ToolProcessingSegment
                key={`${segment.id}:${index}`}
                rows={rows}
                live={live && index === groups.length - 1}
              />
            )
          })}
        </>
      )
    }
    const origin = position?.(segment.anchor) ?? 0
    return (
      <View style={styles.narrativeSegment}>
        {renderItems(segment.rows, renderRow, {
          position: row => (position?.(row.id) ?? origin) - origin,
        })}
      </View>
    )
  },
  (previous, next) =>
    previous.live === next.live &&
    (previous.pendingInputKeys === next.pendingInputKeys ||
      (previous.pendingInputKeys?.size === next.pendingInputKeys?.size &&
        [...(previous.pendingInputKeys ?? [])].every(key => next.pendingInputKeys?.has(key)))) &&
    previous.onRequestUserInputSubmit === next.onRequestUserInputSubmit &&
    previous.onRequestUserInputSkip === next.onRequestUserInputSkip &&
    (previous.segment === next.segment ||
      (previous.segment.kind === 'tool' &&
        previous.segment.id === next.segment.id &&
        previous.segment.rows.length === next.segment.rows.length &&
        previous.segment.rows.every((row, index) =>
          sameDisplayRow(row, next.segment.rows[index]!)
        )))
)

function sameDisplayRow(previous: MessageDisplayRow, next: MessageDisplayRow): boolean {
  if (previous === next) return true
  if (previous.id !== next.id || previous.type !== next.type) return false
  if (previous.type === 'tool' && next.type === 'tool') {
    return previous.background === next.background && previous.block === next.block
  }
  if (previous.type === 'tool-group' && next.type === 'tool-group') {
    return (
      previous.kind === next.kind &&
      previous.label === next.label &&
      previous.failed === next.failed &&
      previous.blocks.length === next.blocks.length &&
      previous.blocks.every((block, index) => block === next.blocks[index])
    )
  }
  return 'block' in previous && 'block' in next && previous.block === next.block
}

function ToolProcessingSegment({ rows, live }: { rows: MessageDisplayRow[]; live: boolean }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [previewCollapsed, setPreviewCollapsed] = useState(false)
  const scroll = useRef<ScrollView>(null)
  const following = useRef(true)
  const stats = processingActivityStats(rows)
  const running = rows.some(isProcessingRowRunning)
  const preview = !useAutomaticCollapse(!running && !live)
  const contentExpanded = running || expanded || (preview && !previewCollapsed)
  const color = theme.colors.onSurfaceVariant

  return (
    <View style={styles.toolSegment} testID="processing-tool-segment">
      <Pressable
        accessibilityRole={running ? undefined : 'button'}
        accessibilityState={{ expanded: contentExpanded, disabled: running }}
        disabled={running}
        onPress={() => {
          setPreviewCollapsed(preview && contentExpanded)
          setExpanded(!preview && !contentExpanded)
          if (!contentExpanded) following.current = true
        }}
        style={styles.segmentHeader}
        testID="processing-segment-toggle"
      >
        <Ionicons
          color={color}
          name={contentExpanded ? 'chevron-down' : 'chevron-forward'}
          size={14}
        />
        <Text numberOfLines={1} style={[styles.segmentTitle, { color }]} variant="bodyMedium">
          {processingSegmentTitle(stats)}
        </Text>
        <ProcessingStats color={color} stats={stats} />
        {running ? <ActivityIndicator size={13} style={styles.runningSpinner} /> : null}
      </Pressable>
      {contentExpanded ? (
        <View style={styles.toolPreview}>
          <ScrollView
            ref={scroll}
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            onContentSizeChange={() => {
              if ((live || running) && following.current)
                scroll.current?.scrollToEnd({ animated: false })
            }}
            onScroll={({ nativeEvent }) => {
              const { contentOffset, contentSize, layoutMeasurement } = nativeEvent
              following.current =
                contentSize.height - layoutMeasurement.height - contentOffset.y < 8
            }}
            onScrollBeginDrag={() => {
              following.current = false
            }}
            scrollEventThrottle={16}
            style={expanded && !running ? styles.toolViewportExpanded : styles.toolViewport}
            testID="processing-segment-scroll"
          >
            {/* Keep the tap responder inside the scroll view so iOS can cancel it on drag. */}
            <Pressable
              accessible={false}
              onPress={Keyboard.dismiss}
              style={styles.segmentDetails}
              testID="processing-segment-details"
            >
              {rows.map(row => (
                <ProcessingRow key={row.id} row={row} />
              ))}
            </Pressable>
          </ScrollView>
        </View>
      ) : null}
    </View>
  )
}

function ProcessingStats({
  color,
  stats,
}: {
  color: string
  stats: ReturnType<typeof processingActivityStats>
}) {
  const items: Array<{
    count: number
    icon: keyof typeof Ionicons.glyphMap
    key: keyof typeof stats
  }> = [
    { key: 'command', count: stats.command, icon: 'terminal-outline' },
    { key: 'file', count: stats.file, icon: 'document-text-outline' },
    { key: 'search', count: stats.search, icon: 'search-outline' },
    { key: 'edit', count: stats.edit, icon: 'pencil-outline' },
    { key: 'other', count: stats.other, icon: 'construct-outline' },
  ]
  return (
    <View style={styles.processingStats}>
      {items
        .filter(item => item.count > 0)
        .map(item => (
          <View key={item.key} style={styles.processingStat}>
            <Ionicons color={color} name={item.icon} size={14} />
            <Text style={{ color }} variant="bodySmall">
              {item.count}
            </Text>
          </View>
        ))}
    </View>
  )
}

function isProcessingRowRunning(row: MessageDisplayRow): boolean {
  if (row.type === 'tool' && row.background) return false
  if (row.type === 'tool-group') {
    return row.blocks.some(block => block.status !== 'done' && block.status !== 'error')
  }
  return row.block.status !== 'done' && row.block.status !== 'error'
}

function isRequestUserInputRow(row: MessageDisplayRow): boolean {
  return row.type === 'tool' && isRequestUserInputBlock(row.block)
}

function GeneratedImageGallery({ images }: { images: GeneratedImageArtifact[] }) {
  const preview = useMobileFilePreview()
  const theme = useTheme()
  return (
    <View style={styles.generatedImageGallery} testID="generated-image-gallery">
      {images.map((image, index) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览 ${image.alt}`}
          disabled={!preview}
          key={image.id}
          onPress={() => {
            const name = `generated-image-${index + 1}${image.fileExtension}`
            if (image.workspaceFile)
              preview?.openAttachment({
                id: index + 1,
                filename: name,
                file_size: image.size,
                mime_type: image.mimeType,
                status: 'ready',
                file_extension: image.fileExtension,
                created_at: '',
                workspace_file: image.workspaceFile,
                image_width: image.width,
                image_height: image.height,
              })
            else if (image.src) preview?.openFile({ kind: 'image', dataUri: image.src, name })
          }}
          testID={`generated-image-preview-${image.id}`}
        >
          {image.src ? (
            <Image
              accessibilityLabel={image.alt}
              resizeMode="contain"
              source={{ uri: image.src }}
              style={styles.generatedImage}
              testID="generated-image"
            />
          ) : (
            <View style={[styles.generatedImage, styles.generatedImagePlaceholder]}>
              <Ionicons color={theme.colors.onSurfaceVariant} name="image-outline" size={36} />
              <Text numberOfLines={2}>{image.alt}</Text>
              <Text variant="labelMedium">查看生成图片</Text>
            </View>
          )}
        </Pressable>
      ))}
    </View>
  )
}

const ProcessingRow = memo(function ProcessingRow({ row }: { row: MessageDisplayRow }) {
  if (row.type === 'tool-group') {
    return <ToolActivityGroup row={row} />
  }
  if (row.type === 'file-changes') return <FileChangesActivityGroup block={row.block} />
  if (row.type === 'tool') return <ToolActivity row={row} />

  const { block } = row
  if (!block.content.trim()) return null
  if (block.type === 'error') {
    return <ErrorNotice error={block.content} testID={`processing-error-${block.id}`} />
  }
  return (
    <AssistantMarkdown
      muted={block.type === 'guidance' || block.type === 'thinking'}
      streaming={block.status === 'streaming'}
    >
      {block.content}
    </AssistantMarkdown>
  )
})

function ToolActivityGroup({ row }: { row: Extract<MessageDisplayRow, { type: 'tool-group' }> }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const color = row.failed ? theme.colors.error : theme.colors.onSurfaceVariant
  return (
    <View style={styles.activityGroup}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(current => !current)}
        style={styles.activityRow}
        testID={`tool-group-toggle-${row.id}`}
      >
        <Ionicons color={color} name={activityIcon(row.kind)} size={17} />
        <Text numberOfLines={1} style={[styles.activityLabel, { color }]} variant="bodyMedium">
          {row.label}
        </Text>
        {row.kind === 'guidance' ? null : (
          <Ionicons color={color} name={expanded ? 'chevron-down' : 'chevron-forward'} size={16} />
        )}
      </Pressable>
      {expanded ? (
        <View
          style={[styles.activityDetails, { borderLeftColor: theme.colors.outlineVariant }]}
          testID={`tool-group-details-${row.id}`}
        >
          {row.blocks.map(block => (
            <ToolActivityDetail block={block} key={block.id} />
          ))}
        </View>
      ) : null}
    </View>
  )
}

function ToolActivity({ row }: { row: Extract<MessageDisplayRow, { type: 'tool' }> }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const { block, kind, background } = row
  const running = isProcessingRowRunning(row)
  const command = useMemo(
    () => (running || background) && toolCommand(block),
    [running, background, block.toolName, block.toolInput]
  )
  const color = block.status === 'error' ? theme.colors.error : theme.colors.onSurfaceVariant
  if (isContextCompactionName(block.toolName)) return <ContextCompactionActivity block={block} />
  return (
    <View style={styles.standaloneTool} testID={`tool-block-${block.id}`}>
      <Pressable
        disabled={!command}
        accessible={Boolean(command)}
        accessibilityRole={command ? 'button' : undefined}
        accessibilityState={command ? { expanded } : undefined}
        onPress={() => setExpanded(current => !current)}
        style={styles.activityRow}
        testID={`tool-running-toggle-${block.id}`}
      >
        {running ? (
          <ActivityIndicator size={16} />
        ) : (
          <Ionicons
            color={color}
            name={block.status === 'error' ? 'alert-circle-outline' : activityIcon(kind)}
            size={18}
          />
        )}
        <Text
          numberOfLines={background ? 2 : undefined}
          style={[styles.activityLabel, { color }]}
          variant="bodyMedium"
        >
          {background ? `后台运行中 · ${toolDetail(block)}` : toolStatusLabel(block, kind)}
        </Text>
        {command ? (
          <Ionicons color={color} name={expanded ? 'chevron-down' : 'chevron-forward'} size={16} />
        ) : null}
      </Pressable>
      {command && expanded ? <CommandLine command={command} id={block.id} /> : null}
    </View>
  )
}

function ContextCompactionActivity({ block }: { block: ChatToolBlock }) {
  const theme = useTheme()
  const color = block.status === 'error' ? theme.colors.error : theme.colors.onSurfaceVariant
  return (
    <View style={styles.contextCompaction} testID="context-compaction-indicator">
      <View style={[styles.contextDivider, { backgroundColor: theme.colors.outlineVariant }]} />
      <Ionicons color={color} name="archive-outline" size={17} />
      <Text style={[styles.contextLabel, { color }]} variant="bodyMedium">
        {toolStatusLabel(block, 'tool')}
      </Text>
      <View style={[styles.contextDivider, { backgroundColor: theme.colors.outlineVariant }]} />
    </View>
  )
}

const CommandLine = memo(function CommandLine({ command, id }: { command: string; id: string }) {
  const theme = useTheme()
  const copy = async () => {
    try {
      if (!(await Clipboard.setStringAsync(command))) throw new Error('无法写入剪贴板')
    } catch (cause) {
      showErrorAlert(cause, { title: '无法复制命令' })
      return
    }
    AccessibilityInfo.announceForAccessibility('命令已复制')
    void import('expo-haptics').then(haptics => haptics.selectionAsync()).catch(() => undefined)
  }

  return (
    <ScrollView
      horizontal
      directionalLockEnabled
      alwaysBounceHorizontal={false}
      nestedScrollEnabled
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      keyboardShouldPersistTaps="handled"
      style={styles.commandViewport}
      testID={`tool-command-scroll-${id}`}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityHint="左右滑动查看，长按复制完整命令"
        accessibilityActions={[{ name: 'copy', label: '复制完整命令' }]}
        onAccessibilityAction={event => {
          if (event.nativeEvent.actionName === 'copy') void copy()
        }}
        onLongPress={copy}
        onPress={Keyboard.dismiss}
        testID={`tool-command-copy-${id}`}
      >
        <Text style={[styles.command, { color: theme.colors.onSurfaceVariant }]}>{command}</Text>
      </Pressable>
    </ScrollView>
  )
})

const ToolActivityDetail = memo(function ToolActivityDetail({ block }: { block: ChatToolBlock }) {
  const theme = useTheme()
  const preview = useMobileFilePreview()
  const command = toolCommand(block)
  const paths = command ? [] : toolFilePaths(block)
  const error = block.status === 'error'
  return (
    <View style={styles.activityDetailRow}>
      <Ionicons
        color={error ? theme.colors.error : theme.colors.onSurfaceVariant}
        name={error ? 'alert-circle-outline' : 'checkmark-circle-outline'}
        size={16}
      />
      {command ? (
        <View style={styles.commandColumn}>
          <CommandLine command={command} id={block.id} />
        </View>
      ) : paths.length ? (
        <View style={{ flex: 1, gap: 4 }}>
          {paths.map(path => (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`查看 ${path}`}
              disabled={!preview?.target}
              key={path}
              onPress={() => preview?.openWorkspaceFile(path)}
              testID={`tool-file-preview-${block.id}-${path}`}
            >
              <Text numberOfLines={3} style={{ color: theme.colors.onSurfaceVariant }}>
                {path}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : (
        <Text style={{ flex: 1, color: theme.colors.onSurfaceVariant }} variant="bodyMedium">
          {toolDetail(block)}
        </Text>
      )}
    </View>
  )
})

function FileChangesActivityGroup({ block }: { block: ChatFileChangesBlock }) {
  const theme = useTheme()
  const preview = useMobileFilePreview()
  const [expanded, setExpanded] = useState(false)
  const running = block.status !== 'done' && block.status !== 'error'
  return (
    <View style={styles.fileActivity} testID={`process-file-changes-${block.id}`}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setExpanded(current => !current)}
        style={styles.activityRow}
        testID={`file-changes-activity-toggle-${block.id}`}
      >
        <Ionicons color={theme.colors.onSurfaceVariant} name="pencil-outline" size={16} />
        <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodyMedium">
          编辑 {block.fileChanges.fileCount} 个文件
        </Text>
        <Ionicons
          color={theme.colors.onSurfaceVariant}
          name={expanded ? 'chevron-down' : 'chevron-forward'}
          size={15}
        />
      </Pressable>
      {expanded
        ? block.fileChanges.files.map(file => (
            <Pressable
              style={styles.fileActivityRow}
              key={`${file.oldPath ?? ''}:${file.path}`}
              accessibilityRole="button"
              accessibilityLabel={`查看 ${file.path}`}
              disabled={!preview || (!block.fileChanges.source && !preview.target)}
              onPress={() =>
                block.fileChanges.source
                  ? preview?.openChanges(block.fileChanges.source, file.path)
                  : preview?.openWorkspaceFile(file.path)
              }
              testID={`process-file-preview-${block.id}-${file.path}`}
            >
              <Ionicons
                color={theme.colors.onSurfaceVariant}
                name="document-text-outline"
                size={17}
              />
              <Text
                numberOfLines={1}
                style={[styles.fileActivityLabel, { color: theme.colors.onSurfaceVariant }]}
                variant="bodyMedium"
              >
                {fileChangeLabel(file, running)}
              </Text>
              {!file.binary ? (
                <View style={styles.fileStats}>
                  <Text style={styles.additions} variant="bodySmall">
                    +{file.additions}
                  </Text>
                  <Text style={styles.deletions} variant="bodySmall">
                    −{file.deletions}
                  </Text>
                </View>
              ) : null}
            </Pressable>
          ))
        : null}
    </View>
  )
}

function activityIcon(kind: ToolActivityKind): keyof typeof Ionicons.glyphMap {
  if (kind === 'web') return 'globe-outline'
  if (kind === 'file') return 'document-text-outline'
  if (kind === 'search') return 'search-outline'
  if (kind === 'command') return 'terminal-outline'
  if (kind === 'create') return 'add-circle-outline'
  if (kind === 'edit') return 'pencil-outline'
  if (kind === 'guidance') return 'chatbubble-ellipses-outline'
  return 'construct-outline'
}

function toolStatusLabel(block: ChatToolBlock, kind: ToolActivityKind): string {
  const running = block.status !== 'done' && block.status !== 'error'
  const failed = block.status === 'error'
  const normalizedName = block.toolName.trim().toLowerCase()
  if (normalizedName === 'runtime_reconnecting') return '连接中断，正在重连…'
  if (isContextCompactionName(normalizedName)) {
    return failed ? '上下文压缩失败' : running ? '正在自动压缩上下文' : '上下文已自动压缩'
  }
  if (normalizedName === 'image_generation') {
    return failed ? '生成图片失败' : running ? '正在生成图片' : '已生成图片'
  }
  if (kind === 'web') return failed ? '搜索网页失败' : running ? '正在搜索网页' : '已搜索网页'
  if (kind === 'search') return failed ? '搜索代码失败' : running ? '正在搜索代码' : '已搜索代码'
  if (kind === 'file') return failed ? '读取文件失败' : running ? '正在读取文件' : '已读取文件'
  if (kind === 'command') return failed ? '运行命令失败' : running ? '正在运行命令' : '已运行命令'
  if (kind === 'edit') return failed ? '编辑文件失败' : running ? '正在编辑文件' : '已编辑文件'
  if (kind === 'create') return failed ? '新增文件失败' : running ? '正在新增文件' : '已新增文件'
  if (kind === 'guidance') return failed ? '引导未确认' : running ? '正在引导对话' : '已引导对话'
  const name = readableToolName(block.toolName)
  return failed ? `调用 ${name} 失败` : running ? `正在调用 ${name}` : `已调用 ${name}`
}

function toolDetail(block: ChatToolBlock): string {
  for (const key of [
    'query',
    'pattern',
    'command',
    'cmd',
    'commandLine',
    'path',
    'file_path',
    'filePath',
    'code',
  ]) {
    const value = block.toolInput?.[key]
    if (typeof value === 'string' && value.trim()) return firstLine(value.trim())
  }
  return readableToolName(block.toolName)
}

function toolFilePaths(block: ChatToolBlock): string[] {
  const input = block.toolInput
  if (!input) return []
  for (const key of [
    'file_path',
    'filePath',
    'filepath',
    'path',
    'file',
    'filename',
    'target_file',
    'targetFile',
    'notebook_path',
    'notebookPath',
  ]) {
    const value = input[key]
    if (typeof value === 'string' && value.trim()) return [value.trim()]
  }
  const patch = ['patch', 'input', 'arguments', 'content'].find(
    key => typeof input[key] === 'string'
  )
  const patchText = patch ? input[patch] : undefined
  if (typeof patchText !== 'string') return []
  const paths = new Set<string>()
  for (const line of patchText.split('\n')) {
    const match = line.match(/^\*\*\* (?:Add|Delete|Update) File:\s*(.+)$/)
    if (match?.[1]?.trim()) paths.add(match[1].trim())
  }
  return [...paths]
}

function readableToolName(name: string): string {
  return (name.split(/\.|__/).filter(Boolean).at(-1) ?? name).replaceAll('_', ' ')
}

function firstLine(value: string): string {
  const line = value.split('\n')[0] ?? value
  return line.length > 120 ? `${line.slice(0, 117)}...` : line
}

function isContextCompactionName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  const suffix = normalized.split(/__|\./).at(-1)
  return suffix === 'context_compaction' || suffix === 'contextcompaction'
}

const styles = StyleSheet.create({
  timeline: { marginBottom: 10 },
  segments: { gap: 8 },
  hidden: { display: 'none' },
  narrativeSegment: { gap: 8 },
  toolSegment: { marginBottom: 4 },
  segmentHeader: {
    minHeight: 30,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 2,
  },
  segmentTitle: {
    flexShrink: 1,
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '500',
    letterSpacing: -0.1,
  },
  runningSpinner: { marginLeft: 4 },
  segmentDetails: { gap: 6, paddingTop: 2, paddingBottom: 2 },
  toolViewport: { maxHeight: 160 },
  toolViewportExpanded: { maxHeight: 480 },
  toolPreview: {
    marginTop: 5,
    marginBottom: 2,
    marginLeft: 6,
    paddingLeft: 14,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: 'rgba(128,128,128,0.34)',
  },
  processingStats: { flexDirection: 'row', alignItems: 'center', gap: 8, opacity: 0.78 },
  processingStat: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  completedTimeline: {
    marginBottom: 10,
  },
  completedHeader: {
    minHeight: 32,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  completedLabel: {
    opacity: 0.85,
    fontSize: 13.5,
    lineHeight: 19,
    fontWeight: '500',
    letterSpacing: -0.1,
  },
  completedContent: { gap: 8, paddingTop: 2 },
  activityGroup: { marginBottom: 2 },
  activityRow: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 32,
    gap: 7,
  },
  activityLabel: { flexShrink: 1, fontSize: 13.5, lineHeight: 19, letterSpacing: -0.1 },
  activityDetails: {
    marginLeft: 9,
    paddingLeft: 14,
    borderLeftWidth: StyleSheet.hairlineWidth,
    gap: 6,
    paddingVertical: 4,
  },
  activityDetailRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  commandColumn: { flex: 1, minWidth: 0 },
  commandViewport: { flexGrow: 0, flexShrink: 0 },
  command: {
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    fontSize: 13,
    lineHeight: 19,
    paddingVertical: 6,
  },
  standaloneTool: { marginBottom: 2 },
  fileActivity: { gap: 4 },
  fileActivityRow: { minHeight: 32, flexDirection: 'row', alignItems: 'center', gap: 7 },
  fileActivityLabel: { flex: 1 },
  fileStats: { flexDirection: 'row', gap: 7 },
  additions: { color: '#00a86b' },
  deletions: { color: '#ef4444' },
  generatedImageGallery: { width: '100%', gap: 10, marginBottom: 12 },
  generatedImage: { width: '100%', height: 280, borderRadius: 12 },
  generatedImagePlaceholder: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    padding: 16,
  },
  contextCompaction: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 4 },
  contextDivider: { height: StyleSheet.hairlineWidth, flex: 1 },
  contextLabel: { flexShrink: 1, fontWeight: '600' },
})
