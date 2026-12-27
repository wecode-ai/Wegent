import { FollowUpEditor } from './FollowUpEditor'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import { editableGuidance, userMessageIndices } from '@/domain/editableGuidance'
import Ionicons from '@expo/vector-icons/Ionicons'
import { KeyboardAwareLegendList, useKeyboardScrollToEnd } from '@legendapp/list/keyboard'
import type { LegendListRef } from '@legendapp/list/react-native'
import * as Clipboard from 'expo-clipboard'
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react'
import {
  FlatList,
  type GestureResponderEvent,
  Image,
  Keyboard,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
} from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import type { SharedValue } from 'react-native-reanimated'

import {
  isImageAttachment,
  isTextAttachment,
} from '../../../packages/collaboration/src/issue-detail/attachmentPresentation'
import { pickedImageUri } from '@/domain/composerAttachment'
import { hasAppendedUserMessage } from '@/domain/messageListScroll'
import { buildThinkingPreview, fileChangeLabel } from '@/domain/messagePresentation'
import { pendingMobileUserInput } from '@/domain/requestUserInput'
import type { Attachment, ChatFileChangesSummary, ChatMessage } from '@/types/runtime'
import { OutputCopyContext } from '@/telemetry/outputCopyContext'
import { ErrorNotice } from './errors/ErrorNotice'
import { MessageContextMenu, type MessageMenuAnchor } from './MessageContextMenu'
import { ProcessingTimeline } from './ProcessingTimeline'
import type { RequestUserInputHandlers } from './RequestUserInputCard'
import { useMessageListDiagnostics } from './useMessageListDiagnostics'
import { GalleryViewportContext, useGalleryViewport } from './useGalleryViewport'
import { useMobileFilePreview } from './files/FilePreviewContext'
import { ConversationFollowingContext, useConversationFollowing } from './useConversationReading'

interface MessageListProps extends RequestUserInputHandlers {
  followUp?: MobileFollowUp
  dataKey: string
  configuration?: ReactElement
  contentInsetEndAdjustment: SharedValue<number>
  keyboardOffset: number
  listRef: RefObject<LegendListRef | null>
  beforeCursor: string | null
  messages: ChatMessage[]
  loading: boolean
  historyLoaded: boolean
  loadingMoreBefore: boolean
  running: boolean
  onLoadMoreBefore: () => Promise<void>
  onRefresh?: () => Promise<void>
  refreshing?: boolean
  topInset: number
}

interface MessageMenuSelection {
  anchor: MessageMenuAnchor
  content: string
  message: ChatMessage
}

interface ConfigurationListItem {
  kind: 'configuration'
  id: string
}

const configurationItems: ConfigurationListItem[] = [
  { kind: 'configuration', id: 'new-conversation-configuration' },
]

export function MessageList({
  followUp,
  dataKey,
  configuration,
  contentInsetEndAdjustment,
  keyboardOffset,
  listRef,
  beforeCursor,
  messages,
  loading,
  historyLoaded,
  loadingMoreBefore,
  running,
  onLoadMoreBefore,
  onRefresh,
  refreshing = false,
  onRequestUserInputSubmit,
  onRequestUserInputSkip,
  topInset,
}: MessageListProps) {
  const pendingInputKeys = new Set(pendingMobileUserInput(messages).keys())
  const previousRef = useRef({ dataKey, messages, loading, refreshing })
  const paginationRef = useRef({
    dataKey,
    loading: false,
    userScrolled: false,
    attemptedCursor: null as string | null,
  })
  if (paginationRef.current.dataKey !== dataKey) {
    paginationRef.current = { dataKey, loading: false, userScrolled: false, attemptedCursor: null }
  }
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef })
  const reading = useConversationFollowing(listRef, dataKey)
  const gallery = useGalleryViewport(listRef, topInset)
  const diagnostics = useMessageListDiagnostics({
    listRef,
    contentInsetEndAdjustment,
    dataKey,
    messages,
    running,
    freeze,
  })
  const [menuSelection, setMenuSelection] = useState<MessageMenuSelection | null>(null)

  const [editing, setEditing] = useState<{ target: ChatMessage; append: boolean }>()
  useEffect(() => {
    setMenuSelection(null)
    setEditing(undefined)
  }, [dataKey])
  const selected = menuSelection?.message
  const correction =
    selected?.runtimeGuidance &&
    followUp?.canGuide &&
    followUp.correct &&
    (running || editableGuidance(messages, selected.id))
      ? {
          label: running ? '追加纠正' : '修改并继续',
          open: () => {
            setMenuSelection(null)
            setEditing({ target: selected, append: running })
          },
        }
      : undefined

  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = { dataKey, messages, loading, refreshing }
    if (previous.dataKey !== dataKey || loading || previous.loading) return
    if (refreshing || previous.refreshing) {
      const local = userMessageIndices.get(messages)?.lastLocal
      if (!local || userMessageIndices.get(previous.messages)?.position(local) !== undefined) return
    } else if (!hasAppendedUserMessage(previous.messages, messages)) return
    // The list owns measurement, animation and gesture interruption. Only a new
    // user turn overrides reading history; streamed deltas use built-in following.
    diagnostics.reportSend()
    void scrollMessageToEnd({ animated: true, closeKeyboard: false })
  }, [dataKey, diagnostics.reportSend, loading, refreshing, messages, scrollMessageToEnd])

  const loadEarlier = useCallback(
    async (automatic: boolean) => {
      const pagination = paginationRef.current
      if (
        pagination.dataKey !== dataKey ||
        loading ||
        refreshing ||
        !beforeCursor ||
        loadingMoreBefore ||
        pagination.loading ||
        (automatic ? pagination.attemptedCursor === beforeCursor : !pagination.userScrolled)
      )
        return
      pagination.attemptedCursor = beforeCursor
      pagination.loading = true
      try {
        await onLoadMoreBefore()
      } finally {
        pagination.loading = false
      }
    },
    [beforeCursor, dataKey, loading, refreshing, loadingMoreBefore, onLoadMoreBefore]
  )

  const fillViewport = useCallback(() => {
    if (!beforeCursor || configuration) return
    const layout = listRef.current?.getState()
    if (
      layout?.dataKey === dataKey &&
      layout.scrollLength > 0 &&
      layout.contentLength < layout.scrollLength
    ) {
      void loadEarlier(true)
    }
  }, [beforeCursor, configuration, dataKey, listRef, loadEarlier])

  useEffect(fillViewport, [fillViewport])

  const handleUserScroll = useCallback(() => {
    diagnostics.reportUserScroll()
    const layout = listRef.current?.getState()
    // A drag starting at the top belongs to the native pull gesture.
    if (onRefresh && layout && layout.scroll <= 0) {
      paginationRef.current.userScrolled = false
      return
    }
    paginationRef.current.userScrolled = true
    if (layout?.isAtStart) void loadEarlier(false)
  }, [diagnostics.reportUserScroll, listRef, loadEarlier, onRefresh])

  const openMessageMenu = useCallback((message: ChatMessage, event: GestureResponderEvent) => {
    if (!message.content.trim() && !message.runtimeGuidance) return
    setMenuSelection({
      message,
      anchor: { x: event.nativeEvent.pageX, y: event.nativeEvent.pageY },
      content: message.content,
    })
  }, [])

  const copySelectedMessage = useCallback(() => {
    if (!menuSelection) return
    const content = menuSelection.content
    setMenuSelection(null)
    void Clipboard.setStringAsync(content)
  }, [menuSelection])

  return (
    <ConversationFollowingContext.Provider value={reading.following}>
      <KeyboardAwareLegendList<ChatMessage | ConfigurationListItem>
        alignItemsAtEnd={Boolean(configuration)}
        alwaysBounceVertical
        applyWorkaroundForContentInsetHitTestBug={Platform.OS === 'ios'}
        contentInsetEndAdjustment={contentInsetEndAdjustment}
        contentContainerStyle={[
          configuration
            ? styles.configurationContent
            : messages.length
              ? styles.content
              : styles.emptyContent,
          { paddingTop: topInset },
        ]}
        data={configuration ? configurationItems : messages}
        dataKey={dataKey}
        extraData={{
          configuration,
          loading,
          historyLoaded,
          pendingInputKeys,
          onRequestUserInputSubmit,
          onRequestUserInputSkip,
        }}
        freeze={freeze}
        initialScrollAtEnd
        ItemSeparatorComponent={MessageSeparator}
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        keyboardShouldPersistTaps="handled"
        keyboardLiftBehavior="whenAtEnd"
        keyboardOffset={keyboardOffset}
        keyExtractor={message => message.id}
        ListHeaderComponent={
          loadingMoreBefore ? (
            <View style={styles.olderMessagesLoader} testID="older-messages-loader">
              <ActivityIndicator size="small" />
            </View>
          ) : null
        }
        ListFooterComponent={
          <View>
            {running && messages.at(-1)?.role !== 'assistant' ? (
              <ThinkingIndicator preview="" />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          loading ? (
            <ActivityIndicator style={styles.center} />
          ) : historyLoaded && !beforeCursor ? (
            <View style={styles.empty} testID="conversation-empty-history">
              <Text style={styles.muted} variant="bodyLarge">
                暂无消息
              </Text>
            </View>
          ) : null
        }
        onStartReached={() => loadEarlier(false)}
        onReady={() => {
          reading.onReady()
          gallery.notify()
          diagnostics.onReady?.()
          fillViewport()
        }}
        onScroll={event => {
          diagnostics.onScroll?.(event)
          gallery.notify()
        }}
        onItemSizeChanged={diagnostics.onItemSizeChanged}
        onLayout={event => {
          diagnostics.onLayout?.(event)
          gallery.notify()
          fillViewport()
        }}
        onContentSizeChange={
          beforeCursor
            ? (width, height) => {
                diagnostics.onContentSizeChange?.(width, height)
                fillViewport()
              }
            : diagnostics.onContentSizeChange
        }
        onStartReachedThreshold={0.1}
        onUserScroll={handleUserScroll}
        maintainScrollAtEnd={{ animated: false }}
        maintainVisibleContentPosition
        refreshControl={
          onRefresh && !configuration ? (
            <RefreshControl
              testID="conversation-messages-refresh"
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
            />
          ) : undefined
        }
        ref={listRef}
        renderItem={({ item }) =>
          'kind' in item ? (
            loading ? (
              <ActivityIndicator style={styles.center} />
            ) : (
              configuration
            )
          ) : (
            <GalleryViewportContext.Provider value={gallery}>
              <Message
                key={`${dataKey}:${item.id}`}
                message={item}
                onLongPress={openMessageMenu}
                pendingInputKeys={pendingInputKeys}
                onRequestUserInputSubmit={onRequestUserInputSubmit}
                onRequestUserInputSkip={onRequestUserInputSkip}
              />
            </GalleryViewportContext.Provider>
          )
        }
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        style={styles.list}
        testID="message-list"
      />
      {editing && followUp?.correct && (
        <FollowUpEditor
          title={editing.append ? '追加纠正引导' : '修改引导并继续'}
          hint={
            editing.append
              ? '将追加一条引导，已执行的操作不会回滚。'
              : '将更新这条引导并开始新一轮回复，已执行的操作不会回滚。'
          }
          content={editing.target.content}
          allowEmpty={Boolean(editing.target.attachments?.length)}
          action={editing.append ? '发送纠正' : '修改并继续'}
          onClose={() => setEditing(undefined)}
          onSave={text => followUp.correct!(editing.target, text, editing.append)}
        />
      )}
      <MessageContextMenu
        correction={correction}
        anchor={menuSelection?.anchor ?? null}
        onCopy={copySelectedMessage}
        onDismiss={() => setMenuSelection(null)}
      />
    </ConversationFollowingContext.Provider>
  )
}

function MessageSeparator() {
  return <View style={styles.messageSeparator} />
}

const Message = memo(
  function Message({
    message,
    onLongPress,
    pendingInputKeys,
    onRequestUserInputSubmit,
    onRequestUserInputSkip,
  }: {
    message: ChatMessage
    onLongPress: (message: ChatMessage, event: GestureResponderEvent) => void
    pendingInputKeys: ReadonlySet<string>
  } & RequestUserInputHandlers) {
    const theme = useTheme()
    const recordOutputCopy = useContext(OutputCopyContext)

    if (message.role === 'user') {
      const attachmentsOnly = !message.content && !!message.attachments?.length
      const manageMessage = (event: GestureResponderEvent) => onLongPress(message, event)
      return (
        <View
          style={[styles.userRow, attachmentsOnly && styles.attachmentsOnly]}
          testID={attachmentsOnly ? `message-${message.id}` : undefined}
        >
          {!attachmentsOnly && (
            <Pressable
              accessibilityHint={message.runtimeGuidance ? '长按管理引导' : '长按可复制消息'}
              delayLongPress={350}
              onLongPress={manageMessage}
              onPress={Keyboard.dismiss}
              style={({ pressed }) => [
                styles.userBubble,
                { backgroundColor: theme.colors.surfaceVariant },
                pressed && styles.messagePressed,
              ]}
              testID={`message-${message.id}`}
            >
              <Text variant="bodyLarge">{message.content}</Text>
            </Pressable>
          )}
          <MessageAttachments
            fromUser
            messageId={message.id}
            attachments={message.attachments}
            onLongPress={attachmentsOnly && message.runtimeGuidance ? manageMessage : undefined}
          />
        </View>
      )
    }

    const thinkingPreview =
      message.status === 'streaming'
        ? buildThinkingPreview(message.streamingThinkingContent ?? '')
        : ''

    return (
      <Pressable
        accessible={false}
        accessibilityHint={message.content.trim() ? '长按正文可选择文字或复制' : undefined}
        onPress={Keyboard.dismiss}
        style={({ pressed }) => [styles.assistant, pressed && styles.messagePressed]}
        testID={`message-${message.id}`}
      >
        <ProcessingTimeline
          message={message}
          pendingInputKeys={pendingInputKeys}
          onRequestUserInputSubmit={onRequestUserInputSubmit}
          onRequestUserInputSkip={onRequestUserInputSkip}
          onOutputCopied={
            message.role === 'assistant' && message.status === 'completed'
              ? recordOutputCopy
              : undefined
          }
        />
        <MessageAttachments messageId={message.id} attachments={message.attachments} />
        {message.status === 'completed' && message.fileChanges ? (
          <FileChangesSummary summary={message.fileChanges} />
        ) : null}
        {thinkingPreview ? <ThinkingIndicator preview={thinkingPreview} /> : null}
        {(message.status === 'pending' || message.status === 'streaming') &&
        !message.content &&
        !thinkingPreview &&
        !message.blocks?.length ? (
          <ThinkingIndicator preview="" />
        ) : null}
        {message.error ? (
          <ErrorNotice error={message.error} testID={`message-error-${message.id}`} />
        ) : null}
      </Pressable>
    )
  },
  (previous, next) =>
    previous.message === next.message &&
    previous.onLongPress === next.onLongPress &&
    previous.onRequestUserInputSubmit === next.onRequestUserInputSubmit &&
    previous.onRequestUserInputSkip === next.onRequestUserInputSkip &&
    previous.pendingInputKeys.size === next.pendingInputKeys.size &&
    [...previous.pendingInputKeys].every(key => next.pendingInputKeys.has(key))
)

const attachmentSize = 48
const attachmentGap = 6
const attachmentStep = attachmentSize + attachmentGap

function MessageAttachments({
  fromUser,
  messageId,
  attachments,
  onLongPress,
}: {
  messageId: string
  fromUser?: boolean
  attachments?: Attachment[]
  onLongPress?: (event: GestureResponderEvent) => void
}) {
  if (!attachments?.length) return null
  const tile = (attachment: Attachment, index: number) => (
    <AttachmentTile
      attachment={attachment}
      messageId={messageId}
      last={index === attachments.length - 1}
      onLongPress={onLongPress}
    />
  )
  return (
    <View style={[styles.attachments, !fromUser && styles.assistantAttachments]}>
      {attachments.length === 1 ? (
        tile(attachments[0], 0)
      ) : (
        // Fill the space under the bubble without contributing to its intrinsic width.
        <FlatList
          horizontal
          alwaysBounceHorizontal={false}
          style={StyleSheet.absoluteFill}
          contentContainerStyle={fromUser && styles.userAttachments}
          data={attachments}
          keyExtractor={item => `${item.id}:${item.filename}`}
          getItemLayout={(_, index) => ({
            length: index === attachments.length - 1 ? attachmentSize : attachmentStep,
            offset: attachmentStep * index,
            index,
          })}
          initialNumToRender={6}
          windowSize={3}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          renderItem={({ item, index }) => tile(item, index)}
          testID={`message-attachments-${messageId}`}
        />
      )}
    </View>
  )
}

function AttachmentTile({
  attachment,
  messageId,
  last,
  onLongPress,
}: {
  attachment: Attachment
  messageId: string
  last: boolean
  onLongPress?: (event: GestureResponderEvent) => void
}) {
  const preview = useMobileFilePreview()
  const { colors } = useTheme()
  const uri = pickedImageUri(attachment)
  const [failedUri, setFailedUri] = useState<string>()
  const icon = isImageAttachment(attachment)
    ? 'image-outline'
    : isTextAttachment(attachment)
      ? 'document-text-outline'
      : 'document-outline'
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`预览 ${attachment.filename}`}
      accessibilityHint={onLongPress ? '长按管理引导' : undefined}
      delayLongPress={350}
      disabled={!preview && !onLongPress}
      onLongPress={onLongPress}
      onPress={() => preview?.openAttachment(attachment)}
      style={({ pressed }) => [
        styles.attachment,
        !last && styles.attachmentSpacing,
        { backgroundColor: colors.surfaceVariant },
        pressed && styles.messagePressed,
      ]}
      testID={`message-attachment-${messageId}-${attachment.id}`}
    >
      {uri && uri !== failedUri ? (
        <Image
          source={{ uri }}
          resizeMode="cover"
          resizeMethod="resize"
          style={StyleSheet.absoluteFill}
          onError={() => setFailedUri(uri)}
        />
      ) : (
        <Ionicons color={colors.onSurfaceVariant} name={icon} size={22} />
      )}
    </Pressable>
  )
}

function ThinkingIndicator({ preview }: { preview: string }) {
  const theme = useTheme()
  return (
    <Text
      numberOfLines={1}
      style={[styles.thinkingIndicator, { color: theme.colors.onSurfaceVariant }]}
      testID="thinking-indicator"
      variant="bodyMedium"
    >
      {preview ? `思考中 · ${preview}` : '思考中'}
    </Text>
  )
}

function FileChangesSummary({ summary }: { summary: ChatFileChangesSummary }) {
  const theme = useTheme()
  const preview = useMobileFilePreview()
  const [expanded, setExpanded] = useState(false)
  const singleFile = summary.fileCount === 1 ? summary.files[0] : undefined
  return (
    <View style={styles.fileChangesContainer}>
      <Pressable
        accessibilityRole="button"
        onPress={() => setExpanded(current => !current)}
        style={[styles.fileChangesPill, { backgroundColor: theme.colors.surfaceVariant }]}
        testID="file-changes-toggle"
      >
        <Text style={{ color: theme.colors.onSurfaceVariant }} variant="bodyMedium">
          {singleFile ? fileChangeLabel(singleFile, false) : `已编辑 ${summary.fileCount} 个文件`}
        </Text>
        <Text style={styles.additions} variant="bodyMedium">
          +{compactCount(summary.additions)}
        </Text>
        <Text style={styles.deletions} variant="bodyMedium">
          −{compactCount(summary.deletions)}
        </Text>
        {summary.files.length ? (
          <Ionicons
            color={theme.colors.onSurfaceVariant}
            name={expanded ? 'chevron-down' : 'chevron-forward'}
            size={16}
          />
        ) : null}
      </Pressable>
      {expanded && summary.files.length ? (
        <View
          style={[styles.fileChangesList, { backgroundColor: theme.colors.surfaceVariant }]}
          testID="file-changes-list"
        >
          {summary.files.map(file => (
            <Pressable
              style={styles.fileChangeRow}
              key={`${file.oldPath ?? ''}:${file.path}`}
              accessibilityRole="button"
              accessibilityLabel={`查看 ${file.path}`}
              disabled={!preview || (!summary.source && !preview.target)}
              onPress={() =>
                summary.source
                  ? preview?.openChanges(summary.source, file.path)
                  : preview?.openWorkspaceFile(file.path)
              }
              testID={`message-file-preview-${file.path}`}
            >
              <Text
                numberOfLines={1}
                style={[styles.filePath, { color: theme.colors.onSurface }]}
                variant="bodyMedium"
              >
                {file.changeType === 'renamed' && file.oldPath
                  ? `${file.oldPath} → ${file.path}`
                  : file.path}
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
          ))}
        </View>
      ) : null}
    </View>
  )
}

function compactCount(value: number): string {
  if (Math.abs(value) < 10_000) return String(value)
  return `${Number((value / 10_000).toFixed(1))}万`
}

const styles = StyleSheet.create({
  center: { flex: 1 },
  list: { flex: 1 },
  content: {
    paddingHorizontal: 18,
    paddingBottom: 20,
  },
  configurationContent: { paddingBottom: 20 },
  messageSeparator: { height: 22 },
  olderMessagesLoader: { minHeight: 36, alignItems: 'center', justifyContent: 'center' },
  emptyContent: { flexGrow: 1 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 40,
    gap: 8,
  },
  muted: { opacity: 0.52, textAlign: 'center' },
  userRow: { alignSelf: 'flex-end', maxWidth: '76%', gap: 8 },
  attachmentsOnly: { width: '100%' },
  attachments: {
    height: attachmentSize,
    minWidth: attachmentSize,
    alignItems: 'flex-end',
    overflow: 'hidden',
  },
  assistantAttachments: { marginTop: 8, alignItems: 'flex-start' },
  userAttachments: { flexGrow: 1, justifyContent: 'flex-end' },
  attachmentSpacing: { marginEnd: attachmentGap },
  attachment: {
    width: attachmentSize,
    height: attachmentSize,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    overflow: 'hidden',
  },
  userBubble: {
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 20,
  },
  assistant: { width: '100%' },
  messagePressed: { opacity: 0.82 },
  thinkingIndicator: { opacity: 0.62, marginBottom: 10 },
  fileChangesContainer: { alignItems: 'center', marginTop: 10, marginBottom: 12 },
  fileChangesPill: {
    minHeight: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    borderRadius: 18,
  },
  fileChangesList: {
    width: '100%',
    borderRadius: 14,
    marginTop: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  fileChangeRow: { minHeight: 38, flexDirection: 'row', alignItems: 'center', gap: 10 },
  filePath: { flex: 1 },
  fileStats: { flexDirection: 'row', gap: 8 },
  additions: { color: '#34a853' },
  deletions: { color: '#ea4335' },
})
