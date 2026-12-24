import { hasActiveMessage } from '@/domain/messageActivity'
import { FollowUpEditor } from './FollowUpEditor'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import { editableGuidance } from '@/domain/editableGuidance'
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
  type GestureResponderEvent,
  Image,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import type { SharedValue } from 'react-native-reanimated'

import { hasAppendedUserMessage } from '@/domain/messageListScroll'
import { buildThinkingPreview } from '@/domain/messagePresentation'
import { uploadedImagePreview } from '@/domain/mobileUploadPreview'
import { mobileFileKey } from '@/domain/mobileFiles'
import { isAttachmentFallbackMessage } from '@/domain/runtimeUserMessage'
import { pendingMobileUserInput } from '@/domain/requestUserInput'
import { mobileTokens } from '@/mobileTokens'
import type { Attachment, ChatMessage } from '@/types/runtime'
import { OutputCopyContext } from '@/telemetry/outputCopyContext'
import { ErrorNotice } from './errors/ErrorNotice'
import { MessageContextMenu, type MessageMenuAnchor } from './MessageContextMenu'
import { FileChangesSummary } from './FileChangesSummary'
import { ProcessingTimeline } from './ProcessingTimeline'
import type { RequestUserInputHandlers } from './RequestUserInputCard'
import { useMessageListDiagnostics } from './useMessageListDiagnostics'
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
  onRequestUserInputSubmit,
  onRequestUserInputSkip,
  topInset,
}: MessageListProps) {
  const pendingInputKeys = new Set(pendingMobileUserInput(messages).keys())
  const previousRef = useRef({ dataKey, messages, loading })
  const paginationRef = useRef({
    dataKey,
    loading: false,
    ready: false,
    userScrolled: false,
    attemptedCursor: null as string | null,
  })
  if (paginationRef.current.dataKey !== dataKey) {
    paginationRef.current = {
      dataKey,
      loading: false,
      ready: false,
      userScrolled: false,
      attemptedCursor: null,
    }
  }
  const { freeze, scrollMessageToEnd } = useKeyboardScrollToEnd({ listRef })
  const reading = useConversationFollowing(listRef, dataKey)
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
    previousRef.current = { dataKey, messages, loading }
    if (
      previous.dataKey !== dataKey ||
      loading ||
      previous.loading ||
      !hasAppendedUserMessage(previous.messages, messages)
    )
      return
    // The list owns measurement, animation and gesture interruption. Only a new
    // user turn overrides reading history; streamed deltas use built-in following.
    diagnostics.reportSend()
    void scrollMessageToEnd({ animated: true, closeKeyboard: false })
  }, [dataKey, diagnostics.reportSend, loading, messages, scrollMessageToEnd])

  const loadEarlier = useCallback(
    async (automatic: boolean) => {
      const pagination = paginationRef.current
      if (
        pagination.dataKey !== dataKey ||
        loading ||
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
    [beforeCursor, dataKey, loading, loadingMoreBefore, onLoadMoreBefore]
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
    paginationRef.current.userScrolled = true
    if (listRef.current?.getState().isAtStart) void loadEarlier(false)
  }, [diagnostics.reportUserScroll, listRef, loadEarlier])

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

  const activeStreaming = running || hasActiveMessage(messages)
  const maintainScrollAtEnd = useMemo(
    () => ({
      animated: false,
      on: {
        dataAppend: true,
        footerLayout: true,
        layout: true,
        itemLayout: activeStreaming,
      },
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
          if (paginationRef.current.dataKey !== dataKey) return
          paginationRef.current.ready = true
          reading.onReady()
          diagnostics.onReady?.()
          fillViewport()
        }}
        onScroll={diagnostics.onScroll}
        onItemSizeChanged={diagnostics.onItemSizeChanged}
        onLayout={
          beforeCursor
            ? event => {
                diagnostics.onLayout?.(event)
                fillViewport()
              }
            : diagnostics.onLayout
        }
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
        ref={listRef}
        renderItem={({ item }) =>
          'kind' in item ? (
            loading ? (
              <ActivityIndicator style={styles.center} />
            ) : (
              configuration
            )
          ) : (
            <Message
              key={`${dataKey}:${item.id}`}
              message={item}
              onLongPress={openMessageMenu}
              pendingInputKeys={pendingInputKeys}
              onRequestUserInputSubmit={onRequestUserInputSubmit}
              onRequestUserInputSkip={onRequestUserInputSkip}
            />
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
      const tokens = mobileTokens(theme.dark)
      const hasAttachments = Boolean(message.attachments?.length)
      const hasText =
        message.content.trim().length > 0 &&
        !(hasAttachments && isAttachmentFallbackMessage(message.content, message.attachments))
      const showBubble = hasText || !hasAttachments
      return (
        <View style={styles.userRow} testID={showBubble ? undefined : `message-${message.id}`}>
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
          <MessageAttachments
            align="end"
            compactTop={!showBubble}
            messageId={message.id}
            attachments={message.attachments}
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
        <MessageAttachments
          align="start"
          messageId={message.id}
          attachments={message.attachments}
        />
        {message.status === 'completed' && message.fileChanges ? (
          <FileChangesSummary summary={message.fileChanges} />
        ) : null}
        {message.status === 'completed' ? (
          <AssistantCopyAction
            content={extractCopyableAssistantText(message)}
            messageId={message.id}
            onCopied={recordOutputCopy}
          />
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

function extractCopyableAssistantText(message: ChatMessage): string {
  const direct = message.content.trim()
  if (direct) return direct
  const textParts = (message.blocks ?? []).flatMap(block =>
    block.type === 'text' && block.content.trim().length > 0 ? [block.content.trim()] : []
  )
  return textParts.join('\n\n')
}

function AssistantCopyAction({
  content,
  messageId,
  onCopied,
}: {
  content: string
  messageId: string
  onCopied?: (kind: 'assistant_message' | 'code_block') => void
}) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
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
        testID={`message-assistant-copy-${messageId}`}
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

function MessageAttachments({
  align = 'start',
  compactTop = false,
  messageId,
  attachments,
}: {
  align?: 'start' | 'end'
  compactTop?: boolean
  messageId: string
  attachments?: Attachment[]
}) {
  const preview = useMobileFilePreview()
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  if (!attachments?.length) return null
  const images = attachments.filter(item => item.mime_type.startsWith('image/'))
  const files = attachments.filter(item => !item.mime_type.startsWith('image/'))
  return (
    <View
      style={[
        styles.attachmentsWrap,
        compactTop && styles.attachmentsCompactTop,
        align === 'end' ? styles.attachmentsEnd : styles.attachmentsStart,
      ]}
      testID={`message-attachments-${messageId}`}
    >
      {images.length > 0 ? (
        <MessageImageStack align={align} images={images} messageId={messageId} />
      ) : null}
      {files.map(attachment => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览 ${attachment.filename}`}
          disabled={!preview}
          key={`${attachment.id}:${attachment.filename}`}
          onPress={() => preview?.openAttachment(attachment)}
          style={[styles.fileAttachmentPill, { backgroundColor: tokens.compactTagBg }]}
          testID={`message-attachment-${messageId}-${attachment.id}`}
        >
          <Ionicons color={theme.colors.onSurfaceVariant} name="document-outline" size={18} />
          <Text
            numberOfLines={1}
            ellipsizeMode="middle"
            variant="bodyMedium"
            style={{ flexShrink: 1 }}
          >
            {attachment.filename}
          </Text>
        </Pressable>
      ))}
    </View>
  )
}

function MessageImageStack({
  align,
  images,
  messageId,
}: {
  align: 'start' | 'end'
  images: Attachment[]
  messageId: string
}) {
  const preview = useMobileFilePreview()
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const [index, setIndex] = useState(0)
  const [failedUri, setFailedUri] = useState<string | null>(null)
  const [leasedUri, setLeasedUri] = useState<string | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [failedLoadKey, setFailedLoadKey] = useState<string | null>(null)
  useEffect(() => {
    setIndex(0)
  }, [messageId])
  const safeIndex = Math.min(index, Math.max(0, images.length - 1))
  const active = images[safeIndex]!
  const targetTaskId = preview?.target?.taskId
  const targetDeviceId = preview?.target?.deviceId
  const attachmentScope =
    preview?.attachmentScopeKey ?? `${targetDeviceId ?? ''}:${targetTaskId ?? ''}`
  const activeKey = `${attachmentScope}:${mobileFileKey({
    kind: 'attachment',
    attachment: active,
    taskId: targetTaskId,
  })}`
  const activeRef = useRef(active)
  activeRef.current = active
  const cachedAttachmentUri = preview?.cachedAttachmentUri
  const subscribeAttachmentCache = preview?.subscribeAttachmentCache
  const acquireCachedAttachment = preview?.acquireCachedAttachment
  const acquireAttachmentImage = preview?.acquireAttachmentImage
  const isAttachmentPreviewable = preview?.isAttachmentPreviewable
  const previewable = isAttachmentPreviewable ? isAttachmentPreviewable(active) : true
  const hasCacheLookup = Boolean(cachedAttachmentUri)
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribeAttachmentCache?.(activeRef.current, onStoreChange) ?? (() => {}),
    [activeKey, subscribeAttachmentCache]
  )
  const getSnapshot = useCallback(
    () => cachedAttachmentUri?.(activeRef.current) ?? null,
    [activeKey, cachedAttachmentUri]
  )
  const snapshotUri = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const uploaded = uploadedImagePreview(active)
  const localUri = uploaded && uploaded !== failedUri ? uploaded : null
  useLayoutEffect(() => {
    if (!acquireCachedAttachment || !snapshotUri || failedUri === snapshotUri) {
      setLeasedUri(null)
      return
    }
    const lease = acquireCachedAttachment(activeRef.current)
    setLeasedUri(lease?.document.uri ?? null)
    return () => {
      lease?.release()
    }
  }, [acquireCachedAttachment, activeKey, failedUri, snapshotUri])
  useEffect(() => {
    if (
      localUri ||
      !acquireAttachmentImage ||
      !previewable ||
      snapshotUri ||
      failedLoadKey === activeKey
    ) {
      setLoadingKey(current => (current === activeKey ? null : current))
      return
    }
    const controller = new AbortController()
    let lease: { release: () => void } | null = null
    setLoadingKey(activeKey)
    void acquireAttachmentImage(activeRef.current, controller.signal)
      .then(acquired => {
        if (controller.signal.aborted) {
          acquired.release()
          return
        }
        lease = acquired
        setLoadingKey(current => (current === activeKey ? null : current))
      })
      .catch(() => {
        if (controller.signal.aborted) return
        setFailedLoadKey(activeKey)
        setLoadingKey(current => (current === activeKey ? null : current))
      })
    return () => {
      controller.abort()
      lease?.release()
    }
  }, [acquireAttachmentImage, activeKey, failedLoadKey, localUri, previewable, snapshotUri])
  const candidateUri = acquireCachedAttachment
    ? leasedUri === snapshotUri
      ? leasedUri
      : null
    : snapshotUri
  const cachedUri = candidateUri && candidateUri !== failedUri ? candidateUri : localUri
  const isLoading = !cachedUri && loadingKey === activeKey
  const total = images.length
  const statusLabel = cachedUri
    ? '已缓存'
    : !previewable
      ? '仅桌面端可见'
      : isLoading
        ? '加载中'
        : '未加载'

  return (
    <View
      style={[
        styles.imageStackWrap,
        align === 'end' ? styles.attachmentsEnd : styles.attachmentsStart,
      ]}
      testID={`message-image-stack-${messageId}`}
    >
      <View style={styles.imageCardFrame}>
        {total > 1 ? (
          <View
            pointerEvents="none"
            style={[
              styles.imageBackCard,
              { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
            ]}
          />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览 ${active.filename}`}
          disabled={!preview}
          onPress={() => preview?.openAttachment(active)}
          style={[
            styles.imageCard,
            { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
          ]}
          testID={`message-attachment-${messageId}-${active.id}`}
        >
          {cachedUri ? (
            <Image
              onError={() => {
                setFailedUri(cachedUri)
                if (cachedUri === localUri) return
                setFailedLoadKey(activeKey)
                preview?.invalidateAttachmentCache?.(activeRef.current, cachedUri)
              }}
              resizeMode="cover"
              source={{ uri: cachedUri }}
              style={styles.imageCardPreview}
              testID={`message-image-cached-${messageId}-${active.id}`}
            />
          ) : (
            <View
              style={[styles.imagePlaceholder, { backgroundColor: tokens.compactTagBg }]}
              testID={`message-image-placeholder-${messageId}-${active.id}`}
            >
              {isLoading ? (
                <ActivityIndicator size="small" />
              ) : (
                <Ionicons color={theme.colors.onSurfaceVariant} name="image-outline" size={28} />
              )}
              <Text
                numberOfLines={1}
                style={[styles.imageFilename, { color: theme.colors.onSurface }]}
                variant="labelMedium"
              >
                {active.filename}
              </Text>
            </View>
          )}
          <View style={styles.imageCardFooter}>
            <Text
              numberOfLines={1}
              style={[styles.imageCaption, { color: theme.colors.onSurfaceVariant }]}
              variant="labelSmall"
            >
              {active.filename}
            </Text>
            {hasCacheLookup ? (
              <View
                style={[
                  styles.imageCacheChip,
                  {
                    backgroundColor: cachedUri ? tokens.accentTint : tokens.compactTagBg,
                  },
                ]}
                testID={`message-image-cache-state-${messageId}-${active.id}`}
              >
                <Text
                  style={[
                    styles.imageCacheText,
                    { color: cachedUri ? tokens.accentInk : theme.colors.onSurfaceVariant },
                  ]}
                >
                  {statusLabel}
                </Text>
              </View>
            ) : null}
          </View>
        </Pressable>
      </View>
      {total > 1 ? (
        <View style={styles.imagePagerRow} testID={`message-image-pager-${messageId}`}>
          <Pressable
            accessibilityLabel="上一张图片"
            accessibilityRole="button"
            disabled={safeIndex <= 0}
            hitSlop={9}
            onPress={() => setIndex(current => Math.max(0, current - 1))}
            style={[
              styles.imagePagerBtn,
              { backgroundColor: tokens.compactTagBg },
              safeIndex <= 0 && styles.imagePagerDisabled,
            ]}
            testID={`message-image-prev-${messageId}`}
          >
            <Ionicons color={theme.colors.onSurface} name="chevron-back" size={14} />
          </Pressable>
          <Text
            style={[styles.imagePagerLabel, { color: theme.colors.onSurfaceVariant }]}
            variant="labelSmall"
          >
            {`${safeIndex + 1} / ${total}`}
          </Text>
          <Pressable
            accessibilityLabel="下一张图片"
            accessibilityRole="button"
            disabled={safeIndex >= total - 1}
            hitSlop={9}
            onPress={() => setIndex(current => Math.min(total - 1, current + 1))}
            style={[
              styles.imagePagerBtn,
              { backgroundColor: tokens.compactTagBg },
              safeIndex >= total - 1 && styles.imagePagerDisabled,
            ]}
            testID={`message-image-next-${messageId}`}
          >
            <Ionicons color={theme.colors.onSurface} name="chevron-forward" size={14} />
          </Pressable>
        </View>
      ) : null}
    </View>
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
  userRow: { alignItems: 'flex-end' },
  fileAttachmentPill: {
    maxWidth: '100%',
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
  },
  userBubble: {
    maxWidth: '78%',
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
  attachmentsWrap: { gap: 8, paddingTop: 8 },
  attachmentsCompactTop: { paddingTop: 0 },
  attachmentsStart: { alignItems: 'flex-start' },
  attachmentsEnd: { alignItems: 'flex-end' },
  imageStackWrap: { gap: 8 },
  imageCardFrame: { position: 'relative', paddingTop: 4, paddingLeft: 4 },
  imageBackCard: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 6,
    bottom: 6,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  imageCard: {
    width: 216,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  imageCardPreview: { width: '100%', height: 152 },
  imagePlaceholder: {
    width: '100%',
    height: 120,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 14,
    gap: 8,
  },
  imageFilename: { textAlign: 'center' },
  imageCardFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  imageCaption: { flex: 1 },
  imageCacheChip: {
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 8,
  },
  imageCacheText: { fontSize: 11, fontWeight: '600' },
  imagePagerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  imagePagerBtn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
  },
  imagePagerDisabled: { opacity: 0.38 },
  imagePagerLabel: { minWidth: 34, textAlign: 'center', fontWeight: '600' },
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
