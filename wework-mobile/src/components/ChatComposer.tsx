import { conversationBody } from './conversationLayout'
import { ComposerSurface } from './ComposerSurface'
import { primaryComposerSubmitOptions } from '../../../packages/collaboration/src/composer/composerInputTypes'
import { uploadAttachmentBatch } from '@/services/attachmentUploadBatch'
import { showErrorAlert } from '@/services/errorAlerts'
import Ionicons from '@expo/vector-icons/Ionicons'
import * as DocumentPicker from 'expo-document-picker'
import * as ImagePicker from 'expo-image-picker'
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  Image,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text as NativeText,
  TextInput,
  View,
} from 'react-native'
import { ActivityIndicator, Menu, Text, useTheme } from 'react-native-paper'

import { composerLogoUrl, composerMessage } from '@/domain/composerApps'
import { appendComposerAttachments } from '@/domain/composerAttachment'
import { chatComposerPresentation } from '@/domain/chatComposerPresentation'
import { predictionEdit } from '@/domain/replyPrediction'
import { useReplyPrediction } from '@/hooks/useReplyPrediction'
import type { ReplyPredictionTarget } from '@/services/replyPredictions'
import { useComposerDraft, type ComposerDraft } from '@/hooks/useComposerDraft'
import { useComposerVoiceInput } from '@/hooks/useComposerVoiceInput'
import { mobileTokens } from '@/mobileTokens'
import type {
  Attachment,
  RuntimeAttachment,
  RuntimeComposerApp,
  RuntimeUploadAsset,
} from '@/types/runtime'
import {
  imageUploadAsset,
  mimeTypeFromName,
  submittedAttachment,
} from '@/domain/mobileUploadPreview'
import { ComposerAttachmentStrip } from './ComposerAttachmentStrip'
import { ComposerContextMenu, type ComposerMenuAnchor } from './ComposerContextMenu'
import { VoiceGlyph, VoiceInputBar } from './VoiceInputBar'
import { useMobileFilePreview } from './files/FilePreviewContext'

export interface ComposerSendOptions {
  attachmentIds: number[]
  attachments: Attachment[]
  pursueGoal: boolean
}

interface ChatComposerProps {
  replyPrediction?: ReplyPredictionTarget | null
  active: boolean
  focusRequest?: number
  onFocusRequestHandled: (request: number) => void
  disabled: boolean
  emptyContextPlaceholder?: string
  modelLabel: string
  onLoadApps: () => Promise<RuntimeComposerApp[]>
  onClearPlanMode: () => void
  onSelectModel: () => void
  onSend: (message: string, options: ComposerSendOptions) => Promise<boolean>
  onStop: () => Promise<boolean>
  onSetPlanMode: () => void
  onUploadAttachment: (asset: RuntimeUploadAsset) => Promise<RuntimeAttachment>
  planModeActive: boolean
  conversationKey?: string
  draftEntry?: number
  composerDraft?: ComposerDraft
  attachmentScopeKey?: string
  followUp?: import('@/hooks/mobileRuntimeTypes').MobileRuntimeState['followUp']
  running: boolean
  secondaryLeadingAction?: ReactNode
  sendDisabled?: boolean
  stopping: boolean
  testIDs?: Partial<ChatComposerTestIDs>
}

interface ChatComposerTestIDs {
  attachment: string
  input: string
  model: string
  send: string
  stop: string
}

const defaultTestIDs: ChatComposerTestIDs = {
  attachment: 'composer-attachment',
  input: 'chat-input',
  model: 'composer-model',
  send: 'chat-send',
  stop: 'chat-stop',
}

const emptyMenuAnchor: ComposerMenuAnchor = { x: 12, y: 120, width: 320, height: 56 }

const COMPACT_COMPOSER_HEIGHT = 48
const MIN_INPUT_HEIGHT = 44
const MAX_INPUT_HEIGHT = 132
const compactInputVerticalInset = (COMPACT_COMPOSER_HEIGHT - conversationBody.lineHeight) / 2
const compactTextOpticalOffset = Platform.OS === 'ios' ? 2 : 0
let photoReorderHintDismissed = false
const photoHintListeners = new Set<() => void>()

function subscribePhotoHintDismissed(listener: () => void) {
  photoHintListeners.add(listener)
  return () => {
    photoHintListeners.delete(listener)
  }
}

function getPhotoHintDismissed() {
  return photoReorderHintDismissed
}

function dismissPhotoReorderHint() {
  if (photoReorderHintDismissed) return
  photoReorderHintDismissed = true
  for (const listener of [...photoHintListeners]) listener()
}

export function resetComposerPhotoHintForTest() {
  photoReorderHintDismissed = false
  for (const listener of [...photoHintListeners]) listener()
}

export function ChatComposer({
  active,
  replyPrediction,
  focusRequest = 0,
  onFocusRequestHandled,
  disabled: sending,
  conversationKey,
  draftEntry,
  composerDraft,
  attachmentScopeKey = conversationKey,
  followUp,
  emptyContextPlaceholder = '跟进',
  modelLabel,
  onLoadApps,
  onClearPlanMode,
  onSelectModel,
  onSend,
  onStop,
  onSetPlanMode,
  onUploadAttachment,
  planModeActive,
  running,
  secondaryLeadingAction,
  sendDisabled = false,
  testIDs,
  stopping,
}: ChatComposerProps) {
  const [pending, setPending] = useState(false)
  const submitting = useRef<symbol | null>(null)
  const [receipt, setReceipt] = useState('')
  const [modeAnchor, setModeAnchor] = useState<{ x: number; y: number } | null>(null)
  const disabled = sending || pending
  useEffect(() => {
    submitting.current = null
    setPending(false)
  }, [conversationKey])
  useEffect(() => {
    setReceipt('')
  }, [conversationKey, running])
  useEffect(() => {
    setModeAnchor(null)
  }, [conversationKey, running, active])
  const {
    message,
    setMessage,
    attachments,
    setAttachments,
    selectedApps,
    setSelectedApps,
    goalDraftActive,
    setGoalDraftActive,
    captureSubmission,
  } = useComposerDraft(composerDraft, attachmentScopeKey)
  const [focused, setFocused] = useState(false)
  const [contentHeight, setContentHeight] = useState(MIN_INPUT_HEIGHT)
  const [reorderingAttachmentId, setReorderingAttachmentId] = useState<number | null>(null)
  const photoHintDismissed = useSyncExternalStore(
    subscribePhotoHintDismissed,
    getPhotoHintDismissed,
    getPhotoHintDismissed
  )
  const [uploading, setUploading] = useState(false)
  // A picker can finish after leaving and reopening the same conversation.
  const entry = useRef({ draftEntry, conversationKey })
  useLayoutEffect(() => {
    if (
      entry.current.draftEntry !== draftEntry &&
      (entry.current.conversationKey !== conversationKey || conversationKey?.startsWith('new:'))
    ) {
      setMessage('')
      setSelectedApps([])
      setGoalDraftActive(false)
    }
    entry.current = { draftEntry, conversationKey }
  }, [draftEntry, conversationKey])
  const draft = useMemo(
    () => ({ controller: null as AbortController | null }),
    [attachmentScopeKey, composerDraft?.selections]
  )
  useLayoutEffect(() => {
    draft.controller = new AbortController()
    setMenuVisible(false)
    setReorderingAttachmentId(null)
    setUploading(false)
    return () => {
      draft.controller?.abort()
      draft.controller = null
    }
  }, [draft])
  const [menuVisible, setMenuVisible] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState(emptyMenuAnchor)
  const wrapperRef = useRef<View>(null)
  const inputRef = useRef<TextInput>(null)
  const consumedFocusRequest = useRef(0)
  const keyboardWasVisibleRef = useRef(false)
  useEffect(() => {
    if (!active) {
      inputRef.current?.blur()
      setFocused(false)
      setMenuVisible(false)
    }
  }, [active])
  useEffect(() => {
    if (focusRequest <= consumedFocusRequest.current) return
    consumedFocusRequest.current = focusRequest
    // Navigation owns pending requests. Once delivered, an unavailable input must
    // expire the request instead of replaying it after a modal or send completes.
    onFocusRequestHandled(focusRequest)
    if (active && !disabled) inputRef.current?.focus()
  }, [active, disabled, focusRequest, onFocusRequestHandled])
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const filePreview = useMobileFilePreview()
  const outgoingMessage = composerMessage(message, selectedApps)
  const behavior = followUp?.canGuide ? (followUp.behavior ?? 'queue') : 'queue'
  const primaryMode = primaryComposerSubmitOptions(running, behavior)?.guideWhenBusy
    ? 'guide'
    : 'queue'
  const canFollowUp = running && followUp && !goalDraftActive && !stopping
  const chooseMode = canFollowUp && followUp.canGuide && behavior !== 'send-only'
  const hasFiles = attachments.length > 0 && !goalDraftActive
  const hasSendContent = Boolean(outgoingMessage) || hasFiles
  const canSend =
    hasSendContent && !disabled && (!running || canFollowUp) && !sendDisabled && !uploading
  const hasStructuredSelection =
    planModeActive || goalDraftActive || attachments.length > 0 || selectedApps.length > 0
  const hasExpandedContext = hasStructuredSelection || uploading
  const expanded =
    Boolean(receipt) ||
    chatComposerPresentation(active && focused, hasExpandedContext) === 'expanded'
  const resolvedTestIDs = { ...defaultTestIDs, ...testIDs }
  const selectedMode = planModeActive
    ? {
        accessibilityLabel: '退出计划模式',
        icon: 'list-outline' as const,
        label: '计划',
        onRemove: onClearPlanMode,
        testID: 'composer-plan',
      }
    : goalDraftActive
      ? {
          accessibilityLabel: '退出追求目标模式',
          icon: 'locate-outline' as const,
          label: '追求目标',
          onRemove: () => setGoalDraftActive(false),
          testID: 'composer-goal',
        }
      : null
  const placeholder = goalDraftActive
    ? 'Wework 应该往哪个方向努力？'
    : hasStructuredSelection && !message
      ? ''
      : emptyContextPlaceholder

  const submit = async (
    override?: string,
    mode: 'queue' | 'guide' | 'interrupt' | undefined = running ? primaryMode : undefined
  ) => {
    const value = composerMessage(override ?? message, selectedApps)
    if (!value && !hasFiles) return
    if (!draft.controller || disabled || sendDisabled || uploading || submitting.current) return
    const clearSubmittedDraft = captureSubmission()
    const files = attachments.map(submittedAttachment)
    if (mode && canFollowUp) {
      const request = Symbol()
      submitting.current = request
      setPending(true)
      try {
        const status = await followUp.submit(mode, value, files)
        if (submitting.current !== request) {
          if (composerDraft) clearSubmittedDraft()
          return
        }
        setReceipt(mode === 'queue' ? '' : value ? status + ' · ' + value : status)
      } catch (cause) {
        if (submitting.current !== request) return
        showErrorAlert(cause, {
          copyMessage: true,
          title:
            mode === 'guide'
              ? '引导失败'
              : mode === 'interrupt'
                ? '打断并发送失败'
                : '加入队列失败',
        })
        return
      } finally {
        if (submitting.current === request) {
          submitting.current = null
          setPending(false)
        }
      }
    } else if (
      mode ||
      running ||
      !(await onSend(value, {
        attachmentIds: files.map(file => file.id),
        attachments: files,
        pursueGoal: goalDraftActive,
      }))
    )
      return
    if (draft.controller || composerDraft) clearSubmittedDraft()
    if (!draft.controller) return
    setReorderingAttachmentId(null)
  }

  const attachmentStrip = useMemo(() => {
    const moveImageAttachment = (attachmentId: number, direction: -1 | 1) => {
      dismissPhotoReorderHint()
      setAttachments(current => {
        const imageIndices = current
          .map((item, idx) => (item.previewUri ? idx : -1))
          .filter(idx => idx >= 0)
        const pos = imageIndices.findIndex(idx => current[idx]?.id === attachmentId)
        const targetPos = pos + direction
        if (pos < 0 || targetPos < 0 || targetPos >= imageIndices.length) return current
        const next = [...current]
        const fromIndex = imageIndices[pos]!
        const toIndex = imageIndices[targetPos]!
        const temp = next[fromIndex]!
        next[fromIndex] = next[toIndex]!
        next[toIndex] = temp
        return next
      })
    }

    return attachments.length || uploading ? (
      <ComposerAttachmentStrip
        attachments={attachments}
        canPreview={Boolean(filePreview)}
        reorderingAttachmentId={reorderingAttachmentId}
        showPhotoReorderHint={!photoHintDismissed}
        uploading={uploading}
        onDismissPhotoHint={dismissPhotoReorderHint}
        onLongPressPhoto={attachmentId => {
          dismissPhotoReorderHint()
          setReorderingAttachmentId(current => (current === attachmentId ? null : attachmentId))
        }}
        onMoveImage={moveImageAttachment}
        onOpenAttachment={attachment => filePreview?.openAttachment(attachment)}
        onRemoveAttachment={attachmentId => {
          setReorderingAttachmentId(null)
          setAttachments(current => current.filter(item => item.id !== attachmentId))
        }}
        onStopReorder={() => setReorderingAttachmentId(null)}
      />
    ) : null
  }, [
    attachments,
    setAttachments,
    uploading,
    filePreview,
    reorderingAttachmentId,
    photoHintDismissed,
  ])

  const voice = useComposerVoiceInput({
    onTranscript: (text, send) => {
      const next = appendTranscript(message, text)
      setMessage(next)
      if (send) void submit(next)
    },
  })
  const voiceActive = voice.state !== 'idle'
  const voiceDraft = useRef(draft)
  useLayoutEffect(() => {
    if (voiceDraft.current === draft) return
    voiceDraft.current = draft
    if (voiceActive) voice.cancel()
  }, [draft, voiceActive, voice.cancel])
  const prediction = useReplyPrediction(
    !disabled && !running && !stopping && !sendDisabled ? replyPrediction : null,
    active && !message && !voiceActive && !hasExpandedContext && !menuVisible
  )
  const suggestion = prediction?.text
  const measureInput = Platform.OS === 'ios' && expanded && !!message
  useLayoutEffect(() => {
    setContentHeight(MIN_INPUT_HEIGHT)
  }, [measureInput, conversationKey])
  const acceptSuggestion = () => {
    if (!suggestion) return
    prediction.accept()
    setMessage(suggestion)
    inputRef.current?.focus()
  }
  const changeMessage = (value: string) => {
    setReceipt('')
    const next = predictionEdit(message, value, suggestion ?? undefined)
    if (next !== value) prediction?.accept?.()
    setMessage(next)
  }
  useEffect(() => {
    if (!keyboardWasVisibleRef.current) return
    if (active && !disabled && (voice.state === 'starting' || voice.state === 'recording')) {
      inputRef.current?.focus()
    }
  }, [active, disabled, voice.state])

  const openMenu = () => {
    wrapperRef.current?.measureInWindow((x, y, width, height) => {
      setMenuAnchor({ x, y, width, height })
      setMenuVisible(true)
    })
  }

  const uploadAssets = async (assets: RuntimeUploadAsset[]) => {
    if (!draft.controller || !assets.length) return
    const batch = draft.controller
    const { signal } = batch
    setUploading(true)
    try {
      await uploadAttachmentBatch(assets, signal, onUploadAttachment, uploaded => {
        setAttachments(current => appendComposerAttachments(current, uploaded, assets))
      })
    } catch (cause) {
      if (!signal.aborted) {
        batch.abort()
        showErrorAlert(cause, { title: '无法添加附件' })
      }
    } finally {
      if (draft.controller === batch) {
        draft.controller = new AbortController()
        setUploading(false)
      }
    }
  }

  const pickDocument = async () => {
    const result = await DocumentPicker.getDocumentAsync({
      copyToCacheDirectory: true,
      multiple: true,
      type: '*/*',
    })
    if (result.canceled) return
    await uploadAssets(
      result.assets.map(asset => ({
        uri: asset.uri,
        name: asset.name,
        mimeType: asset.mimeType || mimeTypeFromName(asset.name),
        size: asset.size,
      }))
    )
  }

  const takePhoto = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync()
    if (!permission.granted) {
      showErrorAlert('请在系统设置中允许 Wegent 使用相机。', { title: '无法打开相机' })
      return
    }
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      quality: 1,
    })
    if (result.canceled) return
    await uploadAssets(result.assets.map(imageUploadAsset))
  }

  const pickPhoto = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      allowsMultipleSelection: true,
      mediaTypes: ['images'],
      orderedSelection: true,
      preferredAssetRepresentationMode:
        ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
      quality: 1,
      selectionLimit: 0,
    })
    if (result.canceled) return
    await uploadAssets(result.assets.map(imageUploadAsset))
  }

  const selectApp = (app: RuntimeComposerApp) => {
    setSelectedApps(current =>
      current.some(item => item.reference === app.reference) ? current : [...current, { ...app }]
    )
  }

  const attachmentButton = (
    <Pressable
      accessibilityLabel="添加"
      accessibilityRole="button"
      disabled={disabled || uploading}
      onPress={openMenu}
      accessibilityState={{ disabled: disabled || uploading }}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      testID={resolvedTestIDs.attachment}
    >
      {uploading ? (
        <ActivityIndicator color={theme.colors.onSurface} size={20} />
      ) : (
        <Ionicons color={theme.colors.onSurface} name="add" size={27} />
      )}
    </Pressable>
  )
  const stopButton = (
    <Pressable
      accessibilityLabel="停止当前回复"
      accessibilityRole="button"
      accessibilityState={{ disabled: sending || stopping }}
      disabled={sending || stopping}
      onPress={() => void onStop()}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      testID={resolvedTestIDs.stop}
    >
      <View
        style={[
          styles.sendButton,
          { backgroundColor: theme.colors.onSurface },
          stopping && styles.stopping,
        ]}
      >
        <View style={[styles.stopGlyph, { backgroundColor: theme.colors.surface }]} />
      </View>
    </Pressable>
  )
  const sendButton = (
    <Pressable
      accessibilityLabel={
        running ? (primaryMode === 'guide' ? '引导当前回复' : '回复结束后发送') : '发送'
      }
      accessibilityHint={chooseMode ? '长按选择发送方式' : undefined}
      onLongPress={
        chooseMode
          ? ({ nativeEvent }) => setModeAnchor({ x: nativeEvent.pageX, y: nativeEvent.pageY })
          : undefined
      }
      accessibilityRole="button"
      accessibilityState={{ disabled: !canSend }}
      disabled={!canSend}
      onPress={() => submit()}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      testID={resolvedTestIDs.send}
    >
      <View
        style={[
          styles.sendButton,
          { backgroundColor: canSend ? tokens.primaryFill : theme.colors.surfaceVariant },
        ]}
      >
        <Ionicons
          color={canSend ? tokens.primaryInk : theme.colors.onSurfaceVariant}
          name="arrow-up"
          size={20}
        />
      </View>
    </Pressable>
  )
  const startVoice = () => {
    if (disabled || running) return
    keyboardWasVisibleRef.current = Keyboard.isVisible()
    if (keyboardWasVisibleRef.current && active) {
      inputRef.current?.focus()
    } else {
      inputRef.current?.blur()
      setFocused(false)
    }
    void voice.start()
  }
  const voiceStartButton = (
    <Pressable
      accessibilityLabel="语音输入"
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || running }}
      disabled={disabled || running}
      onPress={startVoice}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      testID="composer-voice-start"
    >
      <View style={[styles.voicePrimaryButton, { backgroundColor: tokens.primaryFill }]}>
        <VoiceGlyph color={tokens.primaryInk} />
      </View>
    </Pressable>
  )
  const micButton = (
    <Pressable
      accessibilityLabel="语音输入"
      accessibilityRole="button"
      accessibilityState={{ disabled: disabled || running }}
      disabled={disabled || running}
      onPress={startVoice}
      style={({ pressed }) => [styles.actionButton, pressed && styles.pressed]}
      testID="composer-voice-mic"
    >
      <Ionicons color={theme.colors.onSurface} name="mic-outline" size={24} />
    </Pressable>
  )
  const primaryAction =
    running && (!hasSendContent || !canFollowUp || pending)
      ? stopButton
      : hasSendContent
        ? sendButton
        : voiceStartButton

  return (
    <View collapsable={false} ref={wrapperRef}>
      <ComposerSurface
        queue={active && !voiceActive ? followUp?.queue : undefined}
        canGuide={!!followUp?.canGuide}
        running={running}
        stopping={stopping}
        expanded={expanded}
        voiceActive={voiceActive}
      >
        <View
          pointerEvents={voiceActive ? 'none' : 'auto'}
          style={voiceActive ? styles.voiceHiddenContent : styles.composerBody}
        >
          {running && receipt && !outgoingMessage ? (
            <Text
              accessibilityLiveRegion="polite"
              testID="chat-follow-up-receipt"
              numberOfLines={1}
              style={{ color: theme.colors.onSurfaceVariant }}
            >
              {receipt}
            </Text>
          ) : null}
          {selectedMode ? (
            <View style={styles.modeRow}>
              <View style={styles.selectionChip} testID={`${selectedMode.testID}-selection`}>
                <Ionicons
                  color={theme.colors.onSurfaceVariant}
                  name={selectedMode.icon}
                  size={18}
                />
                <Text style={{ color: theme.colors.onSurfaceVariant }} variant="labelLarge">
                  {selectedMode.label}
                </Text>
                <Pressable
                  accessibilityLabel={selectedMode.accessibilityLabel}
                  hitSlop={6}
                  onPress={selectedMode.onRemove}
                  testID={`${selectedMode.testID}-remove`}
                >
                  <Ionicons color={theme.colors.onSurfaceVariant} name="close" size={17} />
                </Pressable>
              </View>
            </View>
          ) : null}
          {attachmentStrip}
          {selectedApps.length ? (
            <View style={styles.selectedApps}>
              {selectedApps.map(app => {
                const logoUrl = composerLogoUrl(app.logoUrl)
                return (
                  <Pressable
                    accessibilityHint="轻点移除"
                    accessibilityLabel={`已选择技能 ${app.name}`}
                    accessibilityRole="button"
                    key={app.reference}
                    onPress={() =>
                      setSelectedApps(current =>
                        current.filter(item => item.reference !== app.reference)
                      )
                    }
                    style={({ pressed }) => [styles.selectedAppRow, pressed && styles.pressed]}
                    testID={`composer-selected-app-${app.id}`}
                  >
                    {logoUrl ? (
                      <Image source={{ uri: logoUrl }} style={styles.selectedAppLogo} />
                    ) : (
                      <Ionicons color="#81c7b4" name="extension-puzzle-outline" size={21} />
                    )}
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.selectedAppName,
                        { color: theme.dark ? '#81c7b4' : '#267a69' },
                      ]}
                      variant="titleMedium"
                    >
                      {app.name}
                    </Text>
                  </Pressable>
                )
              })}
            </View>
          ) : null}
          <View
            style={[styles.inputRow, expanded ? styles.expandedInputRow : styles.compactInputRow]}
          >
            {expanded ? null : attachmentButton}
            <View style={styles.inputContainer}>
              <TextInput
                accessibilityLabel="消息"
                editable={!disabled}
                multiline
                onBlur={() => setFocused(false)}
                onChangeText={changeMessage}
                onFocus={() => setFocused(true)}
                accessibilityHint={suggestion ? '按空格采纳建议，采纳后可编辑' : undefined}
                placeholder={suggestion ? '' : prediction?.pending ? '正在生成建议…' : placeholder}
                placeholderTextColor={theme.colors.onSurfaceVariant}
                ref={inputRef}
                scrollEnabled={expanded}
                textAlignVertical={expanded ? 'top' : 'center'}
                style={[
                  styles.input,
                  suggestion && expanded && styles.predictionInput,
                  expanded ? styles.expandedInput : styles.compactInput,
                  measureInput && { minHeight: contentHeight },
                  { color: theme.colors.onSurface },
                ]}
                testID={resolvedTestIDs.input}
                value={message}
              />
              {/* Measure independently of the editor's previous minimum height. */}
              {measureInput ? (
                <NativeText
                  key={conversationKey}
                  accessible={false}
                  accessibilityElementsHidden
                  numberOfLines={8}
                  pointerEvents="none"
                  testID="composer-draft-measure"
                  style={[styles.input, styles.expandedInput, styles.draftMeasure]}
                  onLayout={({ nativeEvent: { layout } }) =>
                    setContentHeight(
                      Math.max(
                        MIN_INPUT_HEIGHT,
                        Math.min(MAX_INPUT_HEIGHT, Math.ceil(layout.height))
                      )
                    )
                  }
                >
                  {message.endsWith('\n') ? message + '\u200b' : message}
                </NativeText>
              ) : null}
              {suggestion ? (
                <Text
                  pointerEvents="none"
                  accessible={false}
                  numberOfLines={expanded ? 4 : 1}
                  style={[
                    conversationBody,
                    expanded ? styles.expandedPrediction : styles.compactPrediction,
                    { color: theme.colors.onSurfaceVariant },
                  ]}
                  testID="composer-prediction"
                >
                  {suggestion}
                </Text>
              ) : null}
            </View>
            {suggestion ? (
              <Pressable
                accessibilityLabel={`采纳建议，${suggestion}`}
                accessibilityHint="填入输入框，可编辑后发送"
                accessibilityRole="button"
                onPress={acceptSuggestion}
                style={({ pressed }) => [styles.acceptPrediction, pressed && styles.pressed]}
                testID="composer-accept-prediction"
              >
                <View
                  style={[
                    styles.spaceKeycap,
                    {
                      backgroundColor: theme.colors.surfaceVariant,
                      borderColor: theme.colors.outline,
                    },
                  ]}
                >
                  <View
                    style={[styles.spaceKeyGlyph, { borderColor: theme.colors.onSurfaceVariant }]}
                  />
                </View>
              </Pressable>
            ) : expanded ? null : (
              micButton
            )}
            {expanded ? null : primaryAction}
          </View>
          {expanded ? (
            <View style={styles.actions}>
              <View style={styles.leadingActions}>
                {attachmentButton}
                {secondaryLeadingAction}
                <Pressable
                  accessibilityLabel={`选择模型，当前 ${modelLabel}`}
                  accessibilityRole="button"
                  hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                  onPress={onSelectModel}
                  style={({ pressed }) => [styles.modelButton, pressed && styles.pressed]}
                  testID={resolvedTestIDs.model}
                >
                  <Text
                    numberOfLines={1}
                    style={[styles.modelButtonLabel, { color: theme.colors.onSurfaceVariant }]}
                  >
                    {modelLabel}
                  </Text>
                  <Ionicons color={theme.colors.onSurfaceVariant} name="chevron-down" size={13} />
                </Pressable>
              </View>
              {micButton}
              {primaryAction}
            </View>
          ) : null}
        </View>
        {voiceActive ? (
          <VoiceInputBar
            errorMessage={voice.errorMessage}
            levels={voice.levels}
            onCancel={voice.cancel}
            onRetry={() => {
              keyboardWasVisibleRef.current = Keyboard.isVisible()
              void voice.retry()
            }}
            onSend={voice.requestSend}
            onStop={() => voice.stop(false)}
            state={voice.state === 'idle' ? 'starting' : voice.state}
          />
        ) : null}
      </ComposerSurface>

      {modeAnchor && chooseMode && canSend && (
        <Menu visible anchor={modeAnchor} onDismiss={() => setModeAnchor(null)}>
          {(['queue', 'guide', 'interrupt'] as const).map(mode => (
            <Menu.Item
              key={mode}
              testID={`chat-${mode}`}
              title={
                mode === 'queue'
                  ? '回复结束后发送'
                  : mode === 'interrupt'
                    ? '打断并发送'
                    : '引导当前回复'
              }
              onPress={() => {
                setModeAnchor(null)
                return submit(undefined, mode)
              }}
            />
          ))}
        </Menu>
      )}
      <ComposerContextMenu
        key={attachmentScopeKey}
        anchor={menuAnchor}
        goalDraftActive={goalDraftActive}
        onDismiss={() => setMenuVisible(false)}
        onLoadApps={onLoadApps}
        onPickDocument={() => void pickDocument()}
        onPickPhoto={() => void pickPhoto()}
        onSelectApp={selectApp}
        onSetGoal={() => {
          if (planModeActive) onClearPlanMode()
          setGoalDraftActive(true)
          if (active && !disabled) inputRef.current?.focus()
        }}
        onSetPlanMode={() => {
          setGoalDraftActive(false)
          onSetPlanMode()
        }}
        onTakePhoto={() => void takePhoto()}
        planModeActive={planModeActive}
        visible={active && menuVisible}
      />
    </View>
  )
}

function appendTranscript(base: string, addition: string): string {
  const existing = base.trimEnd()
  return existing ? `${existing} ${addition}` : addition
}

const styles = StyleSheet.create({
  composerBody: { width: '100%' },
  voiceHiddenContent: {
    position: 'absolute',
    zIndex: -1,
    width: '100%',
    height: '100%',
    opacity: 0,
    overflow: 'hidden',
  },
  modeRow: { paddingHorizontal: 8, paddingTop: 6 },
  selectionChip: {
    alignSelf: 'flex-start',
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderRadius: 17,
    paddingLeft: 10,
    paddingRight: 8,
    backgroundColor: 'rgba(128,128,128,0.18)',
  },
  inputRow: { flexDirection: 'row', alignItems: 'center' },
  compactInputRow: { height: COMPACT_COMPOSER_HEIGHT },
  expandedInputRow: { minHeight: MIN_INPUT_HEIGHT },
  inputContainer: { flex: 1, justifyContent: 'center' },
  input: { width: '100%', ...conversationBody },
  predictionInput: { position: 'absolute', top: 0, height: '100%' },
  draftMeasure: { position: 'absolute', top: 0, opacity: 0 },
  compactPrediction: { position: 'absolute', left: 4, right: 4 },
  expandedPrediction: { marginHorizontal: 9, marginVertical: 6, minHeight: 32 },
  compactInput: {
    height: COMPACT_COMPOSER_HEIGHT,
    paddingHorizontal: 4,
    paddingTop: compactInputVerticalInset - compactTextOpticalOffset,
    paddingBottom: compactInputVerticalInset + compactTextOpticalOffset,
  },
  expandedInput: {
    minHeight: MIN_INPUT_HEIGHT,
    maxHeight: MAX_INPUT_HEIGHT,
    paddingHorizontal: 9,
    paddingVertical: 6,
  },
  acceptPrediction: {
    minWidth: 44,
    minHeight: 44,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spaceKeycap: {
    width: 32,
    height: 24,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spaceKeyGlyph: {
    width: 14,
    height: 5,
    borderLeftWidth: 1.6,
    borderRightWidth: 1.6,
    borderBottomWidth: 1.6,
    borderBottomLeftRadius: 1.5,
    borderBottomRightRadius: 1.5,
    marginTop: 2,
  },
  actionButton: {
    width: 44,
    height: 44,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actions: { height: 44, flexDirection: 'row', alignItems: 'center', gap: 4 },
  leadingActions: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  modelButton: {
    minHeight: 36,
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: 8,
    borderRadius: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  modelButtonLabel: { fontSize: 13.5, fontWeight: '500', flexShrink: 1 },
  voiceMicButton: {
    width: 34,
    height: 34,
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voicePrimaryButton: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendButton: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stopGlyph: { width: 11, height: 11, borderRadius: 2 },
  stopping: { opacity: 0.55 },
  selectedApps: { paddingHorizontal: 12, paddingTop: 8 },
  selectedAppRow: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    minHeight: 30,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 8,
    paddingHorizontal: 2,
  },
  selectedAppLogo: { width: 22, height: 22, borderRadius: 5 },
  selectedAppName: { flexShrink: 1 },
  pressed: { transform: [{ scale: 0.96 }] },
})
