import * as Clipboard from 'expo-clipboard'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useCallback, useMemo, useRef, useState, type ComponentProps } from 'react'
import {
  AccessibilityInfo,
  ActivityIndicator,
  FlatList,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native'
import { Text, useTheme } from 'react-native-paper'

import {
  processingActivity,
  buildMessageDisplaySegments,
  fileChangeLabel,
  generatedImagesFromBlocks,
  isProcessingRowRunning,
  processingDurationLabel,
  processingSegmentTitle,
  projectAssistantTimeline,
  shouldCollapseCompletedProcessing,
  timelineAnchors,
  toolCommand,
  type MessageDisplayRow,
  type MessageDisplaySegment,
  type ToolActivityKind,
} from '@/domain/messagePresentation'
import { conversationMetaColor } from './conversationLayout'
import { renderItems } from './TimelineItems'
import { showErrorAlert } from '@/services/errorAlerts'
import { mobileTokens } from '@/mobileTokens'
import type { ChatFileChangesBlock, ChatMessage, ChatToolBlock } from '@/types/runtime'
import { GeneratedImageGallery as ImageGallery } from './GeneratedImageGallery'
import { getGeneratedImagePathAliases } from '../../../packages/chat-core/src/generated-images'
import { AssistantMarkdown } from './AssistantMarkdown'
import { ErrorNotice } from './errors/ErrorNotice'
import { isRequestUserInputBlock, requestUserInputPayloadKey } from '@/domain/requestUserInput'
import { RequestUserInputCard, type RequestUserInputHandlers } from './RequestUserInputCard'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { useAutomaticCollapse } from './useConversationReading'

const GeneratedImageGallery = memo(ImageGallery)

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
  const preview = useMobileFilePreview()
  const galleryPaths = useMemo(() => {
    if (!images.length || streaming || !preview?.target) return
    const paths = new Set<string>()
    for (const image of images) {
      if (!image.workspaceFile || !preview.isCurrentFileDevice(image.workspaceFile.device_id))
        continue
      for (const path of getGeneratedImagePathAliases(image)) paths.add(path)
    }
    return paths
  }, [images, streaming, preview])
  const anchors = timelineAnchors(message)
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
            ? row.failures > 0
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
    (group: MessageDisplaySegment, live: boolean, position: typeof anchors) => (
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
    [message.sessionOffset, pendingInputKeys, onRequestUserInputSubmit, onRequestUserInputSkip]
  )
  const messageId = message.id
  const fileChanges = message.fileChanges?.source
  const metaColor = conversationMetaColor(theme)
  const renderSegment = useCallback(
    (segment: (typeof segments)[number], last: boolean, position: typeof anchors) => {
      if (segment.kind === 'content') {
        return (
          <AssistantMarkdown
            key={interleaved ? segment.id : 'content:' + messageId}
            muted={interleaved && !last}
            fileChanges={fileChanges}
            galleryPaths={galleryPaths}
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
              hitSlop={8}
              style={[styles.completedHeader, { backgroundColor: tokens.compactTagBg }]}
              testID={`completed-processing-toggle-${messageId}`}
            >
              <Ionicons
                color={hasFailure ? tokens.danger : tokens.additions}
                name={hasFailure ? 'alert-circle-outline' : 'checkmark-circle-outline'}
                size={16}
              />
              <Text style={{ color: metaColor }} variant="bodySmall">
                {duration}
              </Text>
              <Ionicons
                color={metaColor}
                name={expanded ? 'chevron-down' : 'chevron-forward'}
                size={13}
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
              anchors: position,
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
      galleryPaths,
      streaming,
      onOutputCopied,
      displayGroups,
      collapsed,
      expanded,
      tokens,
      hasFailure,
      metaColor,
      duration,
      hidden,
      renderGroup,
    ]
  )

  return (
    <>
      {cancelled && message.stoppedNotice !== false ? (
        <Text style={{ color: metaColor }} variant="bodySmall" testID="assistant-stopped-notice">
          已停止
        </Text>
      ) : null}
      {!cancelled && !collapsed && duration ? (
        <Text style={{ color: metaColor }} variant="bodySmall">
          {duration}
        </Text>
      ) : null}
      {renderItems(segments, renderSegment, {
        anchors,
        position: interleaved ? segment => anchors?.(segment.id) : undefined,
        keyOf: interleaved
          ? undefined
          : segment => (segment.kind === 'content' ? 'content:' + messageId : segment.id),
      })}
      {images.length ? <GeneratedImageGallery messageId={message.id} images={images} /> : null}
    </>
  )
}

function renderRow(row: MessageDisplayRow) {
  return <ProcessingRow key={row.id} row={row} />
}

function renderDetail(block: ChatToolBlock) {
  return <ToolActivityDetail block={block} key={block.id} />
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
      const first = segment.rows[0]!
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
      return <ToolProcessingSegment rows={segment.rows} live={live} />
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
    previous.segment === next.segment
)

function ToolProcessingSegment({ rows, live }: { rows: MessageDisplayRow[]; live: boolean }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [previewCollapsed, setPreviewCollapsed] = useState(false)
  const scroll = useRef<ScrollView>(null)
  const following = useRef(true)
  const { stats, active } = processingActivity(rows)
  const running = active > 0
  const preview = !useAutomaticCollapse(!running && !live)
  const contentExpanded = running || expanded || (preview && !previewCollapsed)
  const directGroup =
    expanded && rows.length === 1 && rows[0]?.type === 'tool-group' ? rows[0] : null
  const color = conversationMetaColor(theme)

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
        hitSlop={6}
        style={styles.segmentHeader}
        testID="processing-segment-toggle"
      >
        <Ionicons
          color={color}
          name={contentExpanded ? 'chevron-down' : 'chevron-forward'}
          size={15}
        />
        <Text style={[styles.segmentTitle, { color }]} variant="bodySmall">
          {processingSegmentTitle(stats)}
        </Text>
        {stats.failures ? (
          <Text variant="bodySmall" style={{ color: theme.colors.error }}>
            {`· ${stats.failures} 项失败`}
          </Text>
        ) : null}
        {running ? <ActivityIndicator size={13} style={styles.runningSpinner} /> : null}
      </Pressable>
      {directGroup ? (
        <View style={styles.toolPreview} testID="processing-segment-details">
          <FlatList
            data={directGroup.blocks}
            keyExtractor={block => block.id}
            renderItem={renderToolDetail}
            contentContainerStyle={styles.activityDetails}
            initialNumToRender={6}
            maxToRenderPerBatch={6}
            windowSize={3}
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            style={styles.toolViewportExpanded}
            testID="processing-segment-scroll"
          />
        </View>
      ) : contentExpanded ? (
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
              {renderItems(rows, renderRow, {})}
            </Pressable>
          </ScrollView>
        </View>
      ) : null}
    </View>
  )
}

function isRequestUserInputRow(row: MessageDisplayRow): boolean {
  return row.type === 'tool' && isRequestUserInputBlock(row.block)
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
    <AssistantMarkdown muted={block.type !== 'plan'} streaming={block.status === 'streaming'}>
      {block.content}
    </AssistantMarkdown>
  )
})

function ToolActivityGroup({ row }: { row: Extract<MessageDisplayRow, { type: 'tool-group' }> }) {
  const theme = useTheme()
  const [expanded, setExpanded] = useState(false)
  const color = row.failures ? theme.colors.error : conversationMetaColor(theme)
  return (
    <View style={styles.activityGroup}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(current => !current)}
        style={styles.activityRow}
        testID={`tool-group-toggle-${row.id}`}
      >
        <Ionicons color={color} name={activityIcon(row.kind)} size={16} />
        <Text numberOfLines={1} style={[styles.activityLabel, { color }]} variant="bodySmall">
          {row.label}
        </Text>
        {row.kind === 'guidance' ? null : (
          <Ionicons color={color} name={expanded ? 'chevron-down' : 'chevron-forward'} size={16} />
        )}
      </Pressable>
      {expanded ? (
        <View style={styles.activityDetails} testID={`tool-group-details-${row.id}`}>
          {renderItems(row.blocks, renderDetail, {})}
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
  const color = block.status === 'error' ? theme.colors.error : conversationMetaColor(theme)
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
            size={16}
          />
        )}
        <Text
          numberOfLines={background ? 2 : undefined}
          style={[styles.activityLabel, { color }]}
          variant="bodySmall"
        >
          {background ? `后台运行中 · ${backgroundSummary(block)}` : toolStatusLabel(block, kind)}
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
  const color = block.status === 'error' ? theme.colors.error : conversationMetaColor(theme)
  return (
    <View style={styles.contextCompaction} testID="context-compaction-indicator">
      <View style={[styles.contextDivider, { backgroundColor: theme.colors.outlineVariant }]} />
      <Ionicons color={color} name="archive-outline" size={16} />
      <Text style={[styles.contextLabel, { color }]} variant="bodySmall">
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
        <Text style={[styles.command, { color: conversationMetaColor(theme) }]}>{command}</Text>
      </Pressable>
    </ScrollView>
  )
})

function renderToolDetail({ item }: { item: ChatToolBlock }) {
  // Keep taps inside the list so an ancestor cannot block the iOS pan gesture.
  return (
    <Pressable accessible={false} onPress={Keyboard.dismiss} testID={`tool-detail-${item.id}`}>
      {renderDetail(item)}
    </Pressable>
  )
}

const ToolActivityDetail = memo(function ToolActivityDetail({ block }: { block: ChatToolBlock }) {
  const theme = useTheme()
  const preview = useMobileFilePreview()
  const command = toolCommand(block)
  const paths = command ? [] : toolFilePaths(block)
  const error = block.status === 'error'
  return (
    <View style={styles.activityDetailRow}>
      <Ionicons
        color={error ? theme.colors.error : conversationMetaColor(theme)}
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
              <Text
                variant="bodySmall"
                numberOfLines={3}
                style={{ color: conversationMetaColor(theme) }}
              >
                {path}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : (
        <Text
          selectable
          style={{ flex: 1, color: error ? theme.colors.error : conversationMetaColor(theme) }}
          variant="bodySmall"
        >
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
        accessibilityState={{ expanded }}
        testID={`file-changes-activity-toggle-${block.id}`}
      >
        <Ionicons name="git-compare-outline" color={conversationMetaColor(theme)} size={16} />
        <Text
          style={[styles.activityLabel, { color: conversationMetaColor(theme) }]}
          variant="bodySmall"
        >
          编辑 {block.fileChanges.fileCount} 个文件
        </Text>
        <Ionicons
          color={conversationMetaColor(theme)}
          name={expanded ? 'chevron-down' : 'chevron-forward'}
          size={16}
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
                color={conversationMetaColor(theme)}
                name="document-text-outline"
                size={16}
              />
              <Text
                numberOfLines={1}
                style={[styles.fileActivityLabel, { color: conversationMetaColor(theme) }]}
                variant="bodySmall"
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

function backgroundSummary(block: ChatToolBlock): string {
  const preview = (toolCommand(block) ?? toolDetail(block)).slice(0, 121).split('\n', 1)[0]!
  return preview.length > 120 ? `${preview.slice(0, 117)}...` : preview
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
    if (typeof value === 'string' && value.trim()) return value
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

function isContextCompactionName(name: string): boolean {
  const normalized = name.trim().toLowerCase()
  const suffix = normalized.split(/__|\./).at(-1)
  return suffix === 'context_compaction' || suffix === 'contextcompaction'
}

const styles = StyleSheet.create({
  timeline: { marginBottom: 5 },
  segments: { gap: 5 },
  hidden: { display: 'none' },
  narrativeSegment: { gap: 6 },
  toolSegment: { marginTop: 3 },
  segmentHeader: {
    minHeight: 32,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  segmentTitle: { flexShrink: 1 },
  runningSpinner: { marginLeft: 4 },
  segmentDetails: { gap: 4, paddingTop: 2 },
  toolViewport: { maxHeight: 160 },
  toolViewportExpanded: { maxHeight: 480 },
  toolPreview: {
    marginLeft: 6,
    paddingLeft: 9,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: 'rgba(128,128,128,0.38)',
  },
  completedTimeline: { marginBottom: 2 },
  completedHeader: {
    minHeight: 26,
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 10,
    borderRadius: 10,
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
  activityLabel: { flexShrink: 1 },
  activityDetails: {
    gap: 6,
    paddingVertical: 4,
  },
  activityDetailRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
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
  contextCompaction: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingVertical: 4 },
  contextDivider: { height: StyleSheet.hairlineWidth, flex: 1 },
  contextLabel: { flexShrink: 1, fontWeight: '600' },
})
