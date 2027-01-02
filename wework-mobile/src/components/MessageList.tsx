import { restoredPages, RestoredPageContext } from '@/hooks/transcriptPresentation'
import { hasActiveMessage } from '@/domain/messageActivity'
import { FollowUpEditor } from './FollowUpEditor'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { useMessageMenu } from './useMessageMenu'
import { userMessageIndices } from '@/domain/editableGuidance'
import Ionicons from '@expo/vector-icons/Ionicons'
import { KeyboardAwareLegendList, useKeyboardScrollToEnd } from '@legendapp/list/keyboard'
import type { LegendListRef } from '@legendapp/list/react-native'
import * as Clipboard from 'expo-clipboard'
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from 'react'
import {
  AppState,
  FlatList,
  type GestureResponderEvent,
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
import { hasAppendedUserMessage } from '@/domain/messageListScroll'
import { attachmentGalleryRow, liveMessages, messageOrder } from '@/domain/transcriptRows'
import { buildThinkingPreview } from '@/domain/messagePresentation'
import { isCompletedAssistantReply } from '@/domain/mobileMessageFields'
import { rootProcessingBlocks } from '@/domain/mobileSubagents'
import { isAttachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import { inputOwners, pendingMobileUserInput } from '@/domain/requestUserInput'
import { mobileTokens } from '@/mobileTokens'
import type { Attachment, ChatMessage } from '@/types/runtime'
import { OutputCopyContext } from '@/telemetry/outputCopyContext'
import { ErrorNotice } from './errors/ErrorNotice'
import { ConversationHistoryPlaceholder } from './ConversationHistoryPlaceholder'
import { MessageContextMenu } from './MessageContextMenu'
import { FileChangesSummary } from './FileChangesSummary'
import { conversationMetaColor, messageEdgeInset } from './conversationLayout'
import { UserMessageBubble, UserMessageLayoutProvider } from './UserMessageBubble'
import { ProcessingTimeline } from './ProcessingTimeline'
import type { RequestUserInputHandlers } from './RequestUserInputCard'
import { useMessageListDiagnostics } from './useMessageListDiagnostics'
import { MessageImageStack } from './MessageImageStack'
import { attachmentKey } from './files/useAttachmentThumbnail'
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
  historyPrunedThrough?: number | null
  messages: ChatMessage[]
  loading: boolean
  historyLoaded: boolean
  historyFailure?: MobileRuntimeState['historyFailure']
  loadingMoreBefore: boolean
  running: boolean
  onLoadMoreBefore: () => Promise<void>
  onRefresh?: () => Promise<void>
  refreshing?: boolean
  topInset: number
}

interface ConfigurationListItem {
  kind: 'configuration'
  id: string
}

const configurationItems: ConfigurationListItem[] = [
  { kind: 'configuration', id: 'new-conversation-configuration' },
]

function paginationState(dataKey: string, through: number | null, ready = false) {
  const attemptedCursor = null as string | null
  return { dataKey, through, ready, loading: false, userScrolled: false, attemptedCursor }
}

export function MessageList({
  followUp,
  dataKey,
  configuration,
  contentInsetEndAdjustment,
  keyboardOffset,
  listRef,
  beforeCursor,
  historyPrunedThrough: through = null,
  messages,
  loading,
  historyLoaded,
  historyFailure,
  loadingMoreBefore,
  running,
  onLoadMoreBefore,
  onRefresh,
  refreshing = false,
  onRequestUserInputSubmit,
  onRequestUserInputSkip,
  topInset,
}: MessageListProps) {
  const live = liveMessages(messages)
  const inputOwner = inputOwners.get(live)
  const order = messageOrder(messages)
  const listData = configuration ? configurationItems : order
  const pending = pendingMobileUserInput(live)
  const pendingInputKeys = useMemo(() => new Set(pending.keys()), [pending])
  const previousRef = useRef({ dataKey, order, live, loading, refreshing })
  const paginationRef = useRef(paginationState(dataKey, through))
  const page = paginationRef.current
  // Pruning can restore a used cursor without remounting the measured list.
  if (page.dataKey !== dataKey || page.through !== through)
    paginationRef.current = paginationState(
      dataKey,
      through,
      page.dataKey === dataKey && page.ready
    )
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef })
  const reading = useConversationFollowing(listRef, dataKey)
  const gallery = useGalleryViewport(listRef, topInset, dataKey)
  const diagnostics = useMessageListDiagnostics({
    listRef,
    contentInsetEndAdjustment,
    dataKey,
    messages,
    running,
    freeze,
  })
  const { editing, setEditing, openMessageMenu, menu } = useMessageMenu(
    dataKey,
    live,
    running,
    followUp
  )

  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = { dataKey, order, live, loading, refreshing }
    if (previous.dataKey !== dataKey || loading || previous.loading) return
    if (refreshing || previous.refreshing) {
      const local = userMessageIndices.get(live)?.lastLocal
      if (!local || userMessageIndices.get(previous.live)?.position(local) !== undefined) return
    } else if (!hasAppendedUserMessage(previous.order, order)) return
    // The list owns measurement, animation and gesture interruption. Only a new
    // user turn overrides reading history; streamed deltas use built-in following.
    diagnostics.reportSend()
    void scrollMessageToEnd({ animated: true, closeKeyboard: false })
  }, [dataKey, diagnostics.reportSend, loading, refreshing, order, live, scrollMessageToEnd])

  const loadEarlier = useCallback(
    async (automatic: boolean) => {
      const pagination = paginationRef.current
      if (
        pagination.dataKey !== dataKey ||
        pagination.through !== through ||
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
    [beforeCursor, dataKey, through, loading, refreshing, loadingMoreBefore, onLoadMoreBefore]
  )

  const fillViewport = useCallback(() => {
    if (!beforeCursor || configuration || (!paginationRef.current.ready && messages.length)) return
    const layout = listRef.current?.getState()
    if (
      layout?.dataKey === dataKey &&
      layout.scrollLength > 0 &&
      layout.contentLength < layout.scrollLength
    ) {
      void loadEarlier(true)
    }
  }, [beforeCursor, configuration, dataKey, listRef, loadEarlier, messages.length])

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

  const activeStreaming = running || hasActiveMessage(live)
  const maintainScrollAtEnd = useMemo(
    () => ({
      animated: false,
      on: { dataAppend: true, footerLayout: true, layout: true, itemLayout: activeStreaming },
    }),
    [activeStreaming]
  )

  const list = (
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
        data={listData}
        dataKey={dataKey}
        extraData={{
          configuration,
          messages,
          loading,
          historyLoaded,
          historyFailure,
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
            {running && !historyFailure && messages.at(-1)?.role !== 'assistant' ? (
              <ThinkingIndicator preview="" />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          <ConversationHistoryPlaceholder
            loading={loading}
            empty={historyLoaded && !beforeCursor}
            failure={historyFailure}
          />
        }
        onStartReached={() => loadEarlier(false)}
        onReady={() => {
          if (paginationRef.current.dataKey !== dataKey) return
          paginationRef.current.ready = true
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
        maintainScrollAtEnd={maintainScrollAtEnd}
        maintainVisibleContentPosition
        refreshControl={
          onRefresh && !configuration ? (
            <RefreshControl
              testID="conversation-messages-refresh"
              progressViewOffset={topInset}
              refreshing={refreshing}
              onRefresh={() => void onRefresh()}
            />
          ) : undefined
        }
        ref={listRef}
        renderItem={({ item, index, data }) => {
          // A recycled cell can briefly belong to the previous data generation.
          if (data !== listData) return null
          if ('kind' in item)
            return loading ? <ActivityIndicator style={styles.center} /> : configuration
          return (
            <GalleryViewportContext.Provider value={gallery}>
              <Message
                key={`${dataKey}:${inputOwner}:${item.id}`}
                message={messages[index]!}
                onLongPress={openMessageMenu}
                pendingInputKeys={pendingInputKeys}
                onRequestUserInputSubmit={onRequestUserInputSubmit}
                onRequestUserInputSkip={onRequestUserInputSkip}
              />
            </GalleryViewportContext.Provider>
          )
        }}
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
          content={
            isAttachmentFallbackMessage(editing.target.content, editing.target.attachments)
              ? ''
              : editing.target.content
          }
          allowEmpty={Boolean(editing.target.attachments?.length)}
          action={editing.append ? '发送纠正' : '修改并继续'}
          onClose={() => setEditing(undefined)}
          onSave={text => followUp.correct!(editing.target, text, editing.append)}
        />
      )}
      <MessageContextMenu {...menu} />
    </ConversationFollowingContext.Provider>
  )
  return (
    <RestoredPageContext.Provider value={restoredPages.has(messages)}>
      <UserMessageLayoutProvider>
        <MessageDayProvider>{list}</MessageDayProvider>
      </UserMessageLayoutProvider>
    </RestoredPageContext.Provider>
  )
}

function MessageSeparator() {
  return <View style={styles.messageSeparator} />
}

// LegendList recycles cells, but the same transcript snapshot can return many times.
type AttachmentGroups = { images: Attachment[]; files: Attachment[] }
const emptyGroups: AttachmentGroups = { images: [], files: [] }
const groupsByAttachments = new WeakMap<readonly Attachment[], AttachmentGroups>()

function groupAttachments(attachments?: readonly Attachment[]) {
  if (!attachments?.length) return emptyGroups
  const cached = groupsByAttachments.get(attachments)
  if (cached) return cached
  const groups: AttachmentGroups = { images: [], files: [] }
  for (const attachment of attachments) {
    if (isImageAttachment(attachment)) groups.images.push(attachment)
    else groups.files.push(attachment)
  }
  groupsByAttachments.set(attachments, groups)
  return groups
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
    onLongPress: (message: ChatMessage, event: GestureResponderEvent, filename?: string) => void
    pendingInputKeys: ReadonlySet<string>
  } & RequestUserInputHandlers) {
    const recordOutputCopy = useContext(OutputCopyContext)

    const { images, files } = groupAttachments(message.attachments)

    if (message.role === 'user') {
      const hasAttachments = Boolean(message.attachments?.length)
      const hasText =
        message.content.trim().length > 0 &&
        !(hasAttachments && isAttachmentFallbackMessage(message.content, message.attachments))
      const showBubble = hasText || !hasAttachments
      const onAttachmentLongPress = showBubble
        ? undefined
        : (event: GestureResponderEvent, filename: string) => onLongPress(message, event, filename)
      const fileRow = files.length ? (
        <MessageFiles
          fromUser
          messageId={message.id}
          files={files}
          mixed={!!images.length}
          onLongPress={onAttachmentLongPress}
        />
      ) : null
      return (
        <View
          style={[
            styles.userRow,
            !!images.length && styles.imageMessage,
            !showBubble && styles.attachmentsOnly,
          ]}
          testID={showBubble ? undefined : `message-${message.id}`}
        >
          {images.length ? (
            <MessageImageStack
              fromUser
              row={attachmentGalleryRow(message)}
              images={images}
              onLongPress={onAttachmentLongPress}
            />
          ) : null}
          {images.length ? fileRow : null}
          {showBubble && (
            <UserMessageBubble
              message={message}
              onLongPress={event => onLongPress(message, event)}
            />
          )}
          {!images.length ? fileRow : null}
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
        {images.length ? (
          <MessageImageStack row={attachmentGalleryRow(message)} images={images} />
        ) : null}
        {files.length ? (
          <MessageFiles messageId={message.id} files={files} mixed={!!images.length} />
        ) : null}
        {message.status === 'completed' && message.fileChanges ? (
          <FileChangesSummary summary={message.fileChanges} />
        ) : null}
        {message.status === 'completed' ? (
          <AssistantCopyAction message={message} onCopied={recordOutputCopy} />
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
    (previous.pendingInputKeys === next.pendingInputKeys ||
      (previous.pendingInputKeys.size === next.pendingInputKeys.size &&
        [...previous.pendingInputKeys].every(key => next.pendingInputKeys.has(key))))
)

const MessageDay = createContext({ today: 0, yesterday: 0 })

function localMessageDay() {
  const today = new Date().setHours(0, 0, 0, 0)
  return {
    today,
    yesterday: new Date(today).setHours(-24, 0, 0, 0),
    tomorrow: new Date(today).setHours(24, 0, 0, 0),
  }
}

// One local calendar boundary per list, independent of streaming updates.
function MessageDayProvider({ children }: { children: ReactElement }) {
  const [day, setDay] = useState(localMessageDay)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      // Zones with the same midnight today can have different offsets for older replies.
      if (state === 'active') setDay(localMessageDay())
    })
    return () => subscription.remove()
  }, [])
  useEffect(() => {
    const delay = Math.max(1, day.tomorrow - Date.now())
    const timer = setTimeout(() => setDay(localMessageDay()), delay)
    return () => clearTimeout(timer)
  }, [day])
  return <MessageDay.Provider value={day}>{children}</MessageDay.Provider>
}

const AssistantCompletionTime = memo(function AssistantCompletionTime({ at }: { at: number }) {
  const { today, yesterday } = useContext(MessageDay)
  const theme = useTheme()
  const date = new Date(at)
  if (at <= 0 || !Number.isFinite(date.getTime())) return null
  const time = `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const day = date.setHours(0, 0, 0, 0)
  const prefix =
    day === today
      ? ''
      : day === yesterday
        ? '昨天 '
        : `${date.getMonth() + 1}月${date.getDate()}日 `
  const label = prefix + time
  return (
    <Text
      accessibilityLabel={`完成时间 ${label}`}
      style={[styles.assistantTime, { color: theme.colors.onSurfaceVariant }]}
      testID="message-completion-time"
    >
      {label}
    </Text>
  )
})

function AssistantCopyAction({
  message,
  onCopied,
}: {
  message: ChatMessage
  onCopied?: (kind: 'assistant_message' | 'code_block') => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const direct = message.content.trim()
  // Child deltas replace the message but keep the parent's visible blocks.
  const blocks = direct ? undefined : rootProcessingBlocks(message.blocks)
  const content = useMemo(() => {
    if (direct) return direct
    const parts: string[] = []
    for (const block of blocks ?? []) {
      if (block.type !== 'text') continue
      const text = block.content.trim()
      if (text) parts.push(text)
    }
    return parts.join('\n\n')
  }, [direct, blocks])
  const [copied, setCopied] = useState(false)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (resetTimer.current !== null) clearTimeout(resetTimer.current)
    },
    []
  )

  if (!content) return null

  const completedAt = isCompletedAssistantReply(message) ? message.completedAt : undefined
  const copy = () => {
    void Clipboard.setStringAsync(content).then(ok => {
      if (!ok) return
      onCopied?.('assistant_message')
      setCopied(true)
      if (resetTimer.current !== null) clearTimeout(resetTimer.current)
      resetTimer.current = setTimeout(() => {
        resetTimer.current = null
        setCopied(false)
      }, 1600)
    })
  }

  return (
    <View style={styles.assistantActionRow}>
      <Pressable
        accessibilityLabel="复制回复"
        accessibilityRole="button"
        hitSlop={{ top: 8, bottom: 8, left: 8, right: 12 }}
        onPress={copy}
        style={({ pressed }) => [styles.assistantCopyButton, pressed && styles.messagePressed]}
        testID={`message-assistant-copy-${message.id}`}
      >
        <Ionicons
          color={copied ? tokens.onlineDot : theme.colors.onSurfaceVariant}
          name={copied ? 'checkmark' : 'copy-outline'}
          size={17}
        />
      </Pressable>
      {completedAt !== undefined ? <AssistantCompletionTime at={completedAt} /> : null}
      {copied ? (
        <Text style={[styles.assistantCopiedLabel, { color: tokens.onlineDot }]}>已复制</Text>
      ) : null}
    </View>
  )
}

type AttachmentLongPress = (event: GestureResponderEvent, filename: string) => void

const attachmentSize = 48
const attachmentGap = 6
const attachmentStep = attachmentSize + attachmentGap

const MessageFiles = memo(function MessageFiles({
  fromUser,
  messageId,
  files,
  mixed,
  onLongPress,
}: {
  messageId: string
  fromUser?: boolean
  files: Attachment[]
  mixed: boolean
  onLongPress?: AttachmentLongPress
}) {
  const preview = useMobileFilePreview()
  const { colors } = useTheme()
  const testID = mixed ? `message-files-${messageId}` : `message-attachments-${messageId}`
  const tile = (attachment: Attachment, index: number) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={preview ? `预览 ${attachment.filename}` : attachment.filename}
      accessibilityHint={onLongPress ? '长按打开消息菜单' : undefined}
      delayLongPress={350}
      disabled={!preview && !onLongPress}
      onLongPress={onLongPress ? event => onLongPress(event, attachment.filename) : undefined}
      onPress={() => preview?.openAttachment(attachment)}
      style={({ pressed }) => [
        styles.attachment,
        index < files.length - 1 && styles.attachmentSpacing,
        { backgroundColor: colors.surfaceVariant },
        pressed && styles.messagePressed,
      ]}
      testID={`message-attachment-${messageId}-${attachment.id}`}
    >
      <Ionicons
        color={colors.onSurfaceVariant}
        name={isTextAttachment(attachment) ? 'document-text-outline' : 'document-outline'}
        size={22}
      />
    </Pressable>
  )
  return (
    <View
      style={[styles.attachments, !fromUser && styles.assistantAttachments]}
      testID={files.length === 1 ? testID : undefined}
    >
      {files.length === 1 ? (
        tile(files[0]!, 0)
      ) : (
        <FlatList
          horizontal
          alwaysBounceHorizontal={false}
          style={StyleSheet.absoluteFill}
          contentContainerStyle={fromUser && styles.userAttachments}
          data={files}
          keyExtractor={attachmentKey}
          getItemLayout={(_, index) => ({
            length: index === files.length - 1 ? attachmentSize : attachmentStep,
            offset: attachmentStep * index,
            index,
          })}
          initialNumToRender={6}
          windowSize={3}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          renderItem={({ item, index }) => tile(item, index)}
          testID={testID}
        />
      )}
    </View>
  )
})

function ThinkingIndicator({ preview }: { preview: string }) {
  const theme = useTheme()
  return (
    <Text
      numberOfLines={1}
      style={[styles.thinkingIndicator, { color: conversationMetaColor(theme) }]}
      testID="thinking-indicator"
      variant="bodySmall"
    >
      {preview ? `思考中 · ${preview}` : '思考中'}
    </Text>
  )
}

const styles = StyleSheet.create({
  center: { flex: 1 },
  list: { flex: 1 },
  content: {
    paddingHorizontal: 16,
    paddingBottom: messageEdgeInset,
  },
  configurationContent: { paddingBottom: 20 },
  messageSeparator: { height: 12 },
  olderMessagesLoader: { minHeight: 36, alignItems: 'center', justifyContent: 'center' },
  emptyContent: { flexGrow: 1 },
  userRow: { alignSelf: 'flex-end', maxWidth: '84%', gap: 6 },
  imageMessage: { alignItems: 'flex-end' },
  attachmentsOnly: { width: '100%' },
  attachments: {
    alignSelf: 'stretch',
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
  assistant: { width: '100%' },
  assistantActionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    columnGap: 8,
    alignItems: 'center',
    marginTop: 6,
    marginBottom: 2,
  },
  assistantCopyButton: {
    minHeight: 30,
    minWidth: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
    borderRadius: 8,
  },
  assistantTime: { fontSize: 12 },
  assistantCopiedLabel: { fontSize: 12.5, fontWeight: '600' },
  messagePressed: { opacity: 0.82 },
  thinkingIndicator: { marginBottom: 10 },
})
