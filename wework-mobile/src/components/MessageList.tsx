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
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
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
import { hasAppendedUserMessage } from '@/domain/messageListScroll'
import { liveMessages, messageOrder } from '@/domain/transcriptRows'
import { buildThinkingPreview } from '@/domain/messagePresentation'
import { rootProcessingBlocks } from '@/domain/mobileSubagents'
import { uploadedImagePreview } from '@/domain/mobileUploadPreview'
import { mobileFileKey } from '@/domain/mobileFiles'
import { isAttachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import { inputOwners, pendingMobileUserInput } from '@/domain/requestUserInput'
import { mobileTokens } from '@/mobileTokens'
import type { Attachment, ChatMessage } from '@/types/runtime'
import { OutputCopyContext } from '@/telemetry/outputCopyContext'
import { ErrorNotice } from './errors/ErrorNotice'
import { ConversationHistoryPlaceholder } from './ConversationHistoryPlaceholder'
import { MessageContextMenu } from './MessageContextMenu'
import { FileChangesSummary } from './FileChangesSummary'
import { ProcessingTimeline } from './ProcessingTimeline'
import type { RequestUserInputHandlers } from './RequestUserInputCard'
import { useMessageListDiagnostics } from './useMessageListDiagnostics'
import { GalleryViewportContext, useGalleryViewport, useGalleryWindow } from './useGalleryViewport'
import { useMobileFilePreview, type MobileFilePreviewActions } from './files/FilePreviewContext'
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
  const gallery = useGalleryViewport(listRef, topInset)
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
    onLongPress: (message: ChatMessage, event: GestureResponderEvent, filename?: string) => void
    pendingInputKeys: ReadonlySet<string>
  } & RequestUserInputHandlers) {
    const theme = useTheme()
    const recordOutputCopy = useContext(OutputCopyContext)

    if (message.role === 'user') {
      const tokens = mobileTokens(theme.dark)
      const hasAttachments = Boolean(message.attachments?.length)
      const hasText =
        message.content.trim().length > 0 &&
        !(hasAttachments && isAttachmentFallbackMessage(message.content, message.attachments))
      const showBubble = hasText || !hasAttachments
      return (
        <View
          style={[styles.userRow, !showBubble && styles.attachmentsOnly]}
          testID={showBubble ? undefined : `message-${message.id}`}
        >
          {showBubble ? (
            <Pressable
              accessibilityHint={message.runtimeGuidance ? '长按管理引导' : '长按可复制消息'}
              delayLongPress={350}
              onLongPress={event => onLongPress(message, event)}
              onPress={Keyboard.dismiss}
              style={({ pressed }) => [
                styles.userBubble,
                {
                  backgroundColor: tokens.userBubbleBg,
                  borderColor: tokens.userBubbleBorder,
                },
                pressed && styles.messagePressed,
              ]}
              testID={`message-${message.id}`}
            >
              <Text style={styles.userBubbleText} variant="bodyMedium">
                {message.content}
              </Text>
            </Pressable>
          ) : null}
          {message.attachments?.length ? (
            <MessageAttachments
              fromUser
              onLongPress={
                showBubble ? undefined : (event, filename) => onLongPress(message, event, filename)
              }
              messageId={message.id}
              attachments={message.attachments}
            />
          ) : null}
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
        {message.attachments?.length ? (
          <MessageAttachments messageId={message.id} attachments={message.attachments} />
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
        {copied ? (
          <Text style={[styles.assistantCopiedLabel, { color: tokens.onlineDot }]}>已复制</Text>
        ) : null}
      </Pressable>
    </View>
  )
}

type AttachmentLongPress = (event: GestureResponderEvent, filename: string) => void

const attachmentSize = 48
const attachmentGap = 6
const attachmentStep = attachmentSize + attachmentGap

function attachmentKey(attachment: Attachment) {
  return `${attachment.id}:${mobileFileKey({ kind: 'attachment', attachment })}:${attachment.filename}`
}

const MessageAttachments = memo(function MessageAttachments({
  fromUser,
  messageId,
  attachments,
  onLongPress,
}: {
  messageId: string
  fromUser?: boolean
  attachments: Attachment[]
  onLongPress?: AttachmentLongPress
}) {
  const preview = useMobileFilePreview()
  const scope =
    preview?.attachmentScopeKey ??
    JSON.stringify([preview?.target?.deviceId, preview?.target?.taskId])
  // This view is a direct child of the message root. Its y is relative to the LegendList row.
  const { start, end, setOffset } = useGalleryWindow(messageId, 1, attachmentSize, 0)
  const [visible, setVisible] = useState<ReadonlySet<number>>(() => new Set())
  const single = attachments.length === 1
  const tile = (attachment: Attachment, index: number) => (
    <AttachmentTile
      key={single ? `${scope}:${attachmentKey(attachment)}` : scope}
      attachment={attachment}
      preview={preview}
      messageId={messageId}
      visible={start < end && (single || visible.has(index))}
      last={index === attachments.length - 1}
      onLongPress={onLongPress}
    />
  )
  return (
    <View
      onLayout={event => setOffset(event.nativeEvent.layout.y)}
      style={[styles.attachments, !fromUser && styles.assistantAttachments]}
      testID={single ? `message-attachments-${messageId}` : undefined}
    >
      {single ? (
        tile(attachments[0]!, 0)
      ) : (
        // Fill the space under the bubble without contributing to its intrinsic width.
        <FlatList
          horizontal
          alwaysBounceHorizontal={false}
          style={StyleSheet.absoluteFill}
          contentContainerStyle={fromUser && styles.userAttachments}
          data={attachments}
          keyExtractor={attachmentKey}
          getItemLayout={(_, index) => ({
            length: index === attachments.length - 1 ? attachmentSize : attachmentStep,
            offset: attachmentStep * index,
            index,
          })}
          initialNumToRender={6}
          windowSize={3}
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          onViewableItemsChanged={({ viewableItems }) => {
            const indices = new Set<number>()
            for (const { index } of viewableItems) if (index !== null) indices.add(index)
            setVisible(indices)
          }}
          renderItem={({ item, index }) => tile(item, index)}
          testID={`message-attachments-${messageId}`}
        />
      )}
    </View>
  )
})

const AttachmentTile = memo(function AttachmentTile({
  attachment,
  preview,
  messageId,
  visible,
  last,
  onLongPress,
}: {
  attachment: Attachment
  preview: MobileFilePreviewActions | null
  messageId: string
  visible: boolean
  last: boolean
  onLongPress?: AttachmentLongPress
}) {
  const { colors } = useTheme()
  const image = isImageAttachment(attachment)
  const showImage = image && visible
  const { uri, onError, loading, status } = useAttachmentThumbnail(
    attachment,
    showImage ? preview : null
  )
  const icon = image
    ? 'image-outline'
    : isTextAttachment(attachment)
      ? 'document-text-outline'
      : 'document-outline'
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={preview ? `预览 ${attachment.filename}` : attachment.filename}
      accessibilityHint={onLongPress ? '长按打开消息菜单' : undefined}
      accessibilityValue={status ? { text: status } : undefined}
      delayLongPress={350}
      disabled={!preview && !onLongPress}
      onLongPress={onLongPress ? event => onLongPress(event, attachment.filename) : undefined}
      onPress={() => preview?.openAttachment(attachment)}
      style={({ pressed }) => [
        styles.attachment,
        !last && styles.attachmentSpacing,
        { backgroundColor: colors.surfaceVariant },
        pressed && styles.messagePressed,
      ]}
      testID={`message-attachment-${messageId}-${attachment.id}`}
    >
      <View
        testID={status ? `message-image-cache-state-${messageId}-${attachment.id}` : undefined}
        style={styles.attachmentContent}
      >
        {showImage && uri ? (
          <Image
            source={{ uri }}
            resizeMode="cover"
            resizeMethod="resize"
            style={StyleSheet.absoluteFill}
            onError={onError}
            testID={`message-image-cached-${messageId}-${attachment.id}`}
          />
        ) : loading ? (
          <ActivityIndicator size="small" />
        ) : (
          <Ionicons
            testID={image ? `message-image-placeholder-${messageId}-${attachment.id}` : undefined}
            color={colors.onSurfaceVariant}
            name={icon}
            size={22}
          />
        )}
      </View>
    </Pressable>
  )
})

function useAttachmentThumbnail(attachment: Attachment, preview: MobileFilePreviewActions | null) {
  const current = useRef(attachment)
  current.current = attachment
  const [failedUri, setFailedUri] = useState<string>()
  const [leasedUri, setLeasedUri] = useState<string | null>(null)
  const [failedLoad, setFailedLoad] = useState(false)
  const [loading, setLoading] = useState(false)
  const cachedAttachmentUri = preview?.cachedAttachmentUri
  const subscribeAttachmentCache = preview?.subscribeAttachmentCache
  const acquireCachedAttachment = preview?.acquireCachedAttachment
  const acquireAttachmentImage = preview?.acquireAttachmentImage
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeAttachmentCache?.(current.current, onStoreChange) ?? (() => {}),
    [subscribeAttachmentCache]
  )
  const getSnapshot = useCallback(
    () => cachedAttachmentUri?.(current.current) ?? null,
    [cachedAttachmentUri]
  )
  const snapshotUri = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const uploaded = uploadedImagePreview(attachment)
  const previewable = preview?.isAttachmentPreviewable?.(attachment)
  useLayoutEffect(() => {
    if (!acquireCachedAttachment || !snapshotUri || failedUri === snapshotUri) {
      setLeasedUri(null)
      return
    }
    const lease = acquireCachedAttachment(current.current)
    setLeasedUri(lease?.document.uri ?? null)
    return () => lease?.release()
  }, [acquireCachedAttachment, failedUri, snapshotUri])
  useEffect(() => {
    if (uploaded || !acquireAttachmentImage || !previewable || snapshotUri || failedLoad) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let lease: { release: () => void } | undefined
    setLoading(true)
    void acquireAttachmentImage(current.current, controller.signal)
      .then(acquired => {
        if (controller.signal.aborted) {
          acquired.release()
          return
        }
        lease = acquired
        setLoading(false)
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setFailedLoad(true)
        setLoading(false)
      })
    return () => {
      controller.abort()
      lease?.release()
    }
  }, [acquireAttachmentImage, failedLoad, uploaded, previewable, snapshotUri])
  const cached = !acquireCachedAttachment || leasedUri === snapshotUri ? snapshotUri : null
  const uri = cached && cached !== failedUri ? cached : uploaded !== failedUri ? uploaded : null
  const status = !cachedAttachmentUri
    ? undefined
    : uri
      ? '已缓存'
      : previewable === false
        ? '仅桌面端可见'
        : loading
          ? '加载中'
          : '未加载'
  const onError = () => {
    if (!uri) return
    setFailedUri(uri)
    if (uri === uploaded) return
    setFailedLoad(true)
    preview?.invalidateAttachmentCache?.(attachment, uri)
  }
  return { uri, onError, loading, status }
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

const styles = StyleSheet.create({
  center: { flex: 1 },
  list: { flex: 1 },
  content: { paddingHorizontal: 18, paddingBottom: 20 },
  configurationContent: { paddingBottom: 20 },
  messageSeparator: { height: 22 },
  olderMessagesLoader: { minHeight: 36, alignItems: 'center', justifyContent: 'center' },
  emptyContent: { flexGrow: 1 },
  userRow: { alignSelf: 'flex-end', maxWidth: '78%', gap: 8 },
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
  attachmentContent: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  userBubble: {
    paddingHorizontal: 15,
    paddingVertical: 10,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
  },
  userBubbleText: {
    fontSize: 15.5,
    lineHeight: 22.5,
    letterSpacing: -0.2,
    includeFontPadding: false,
  },
  assistant: { width: '100%' },
  assistantActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 6,
    marginBottom: 2,
  },
  assistantCopyButton: {
    minHeight: 30,
    minWidth: 30,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 4,
    borderRadius: 8,
  },
  assistantCopiedLabel: { fontSize: 12.5, fontWeight: '600' },
  messagePressed: { opacity: 0.82 },
  thinkingIndicator: { opacity: 0.62, marginBottom: 10 },
})
