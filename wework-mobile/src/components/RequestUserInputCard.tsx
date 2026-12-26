import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AccessibilityInfo,
  Keyboard,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  View,
  findNodeHandle,
} from 'react-native'
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller'
import { Text, useTheme } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { ErrorNotice } from './errors/ErrorNotice'

import {
  directApprovalKind,
  implementationPlanQuestion,
  isPendingRequestUserInputBlock,
  requestUserInputPayloadKey,
  userInputQuestions,
  userInputResponse,
} from '@/domain/requestUserInput'
import { mobileTokens } from '@/mobileTokens'
import type {
  ChatToolBlock,
  RequestUserInputPayload,
  RequestUserInputResponse,
} from '@/types/runtime'

export interface RequestUserInputHandlers {
  onRequestUserInputSubmit?: (response: RequestUserInputResponse) => Promise<boolean>
  onRequestUserInputSkip?: (payload: RequestUserInputPayload) => Promise<boolean>
}

interface Props extends RequestUserInputHandlers {
  block: ChatToolBlock & { renderPayload: RequestUserInputPayload }
  active: boolean
}

export function RequestUserInputCard({
  block,
  active,
  onRequestUserInputSubmit,
  onRequestUserInputSkip,
}: Props) {
  const theme = useTheme()
  const tokens = mobileTokens(theme.dark)
  const insets = useSafeAreaInsets()
  const payload = block.renderPayload
  const questions = userInputQuestions(payload)
  const approval = directApprovalKind(payload)
  const implementation = approval ? undefined : implementationPlanQuestion(questions)
  const [open, setOpen] = useState(false)
  const [activeQuestionId, setActiveQuestionId] = useState(
    () => implementation?.id ?? questions[0]?.id ?? null
  )
  const [customQuestionIds, setCustomQuestionIds] = useState<Set<string>>(() => new Set())
  const defaults = approval
    ? {}
    : Object.fromEntries(questions.map(question => [question.id, question.options[0]?.value ?? '']))
  const [answers, setAnswers] = useState<Record<string, string>>(defaults)
  const selectedAnswers: Record<string, string> = approval ? {} : { ...defaults, ...answers }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [localResponse, setLocalResponse] = useState<RequestUserInputResponse | null>(null)
  const [skipped, setSkipped] = useState(false)
  const [, refreshDeadline] = useState(0)
  const busyRef = useRef(false)
  const answerButtonRef = useRef<View>(null)
  const summaryHeadingRef = useRef<View>(null)
  const sheetHeadingRef = useRef<View>(null)
  const wasVisible = useRef(false)
  const response =
    localResponse ??
    payload.response ??
    payload.requestUserInputResponse ??
    payload.request_user_input_response
  const pending = active && !response && !skipped && isPendingRequestUserInputBlock(block)
  const singleQuestion = questions.length === 1 ? questions[0]! : null
  const hasHiddenCustomDraft = Boolean(singleQuestion && customQuestionIds.has(singleQuestion.id))
  const supportsForm =
    (payload.interactionKind ?? payload.interaction_kind) !== 'mcp_url' &&
    (!approval || Boolean(singleQuestion?.options.length))
  const canAnswer =
    pending &&
    supportsForm &&
    questions.length > 0 &&
    Boolean(requestUserInputPayloadKey(payload)) &&
    Boolean(onRequestUserInputSubmit)
  const status =
    skipped ||
    payload.interactionStatus === 'cancelled' ||
    (response && Object.keys(response.answers).length === 0)
      ? '已跳过'
      : response || payload.interactionStatus === 'answered'
        ? '已回答'
        : payload.interactionStatus === 'expired' ||
            (payload.expiresAtUnixMs != null && payload.expiresAtUnixMs <= Date.now())
          ? '已过期'
          : block.status === 'error'
            ? '请求失败'
            : active
              ? '问题'
              : '历史问题'

  const restoreFocus = () => {
    const target = findNodeHandle(answerButtonRef.current ?? summaryHeadingRef.current)
    if (target != null) AccessibilityInfo.setAccessibilityFocus(target)
  }

  useEffect(() => {
    const visible = open && pending && !approval
    const closing = wasVisible.current && !visible
    wasVisible.current = visible
    if (!closing || Platform.OS !== 'android') return
    const frame = requestAnimationFrame(restoreFocus)
    return () => cancelAnimationFrame(frame)
  }, [open, pending, approval])

  useEffect(() => {
    if (payload.expiresAtUnixMs == null) return
    const remaining = payload.expiresAtUnixMs - Date.now()
    if (remaining <= 0) return
    const timer = setTimeout(
      () => refreshDeadline(value => value + 1),
      Math.min(remaining, 2_147_483_647)
    )
    return () => clearTimeout(timer)
  }, [payload.expiresAtUnixMs])

  const submit = async (skip: boolean, decision?: string) => {
    if (busyRef.current || !pending) return
    if (approval && (skip || !decision || !canAnswer)) return
    if (!skip && !approval && !open && hasHiddenCustomDraft) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    const submitted = userInputResponse(
      payload,
      approval && singleQuestion && decision ? { [singleQuestion.id]: decision } : selectedAnswers,
      activeQuestionId
    )
    try {
      const accepted = skip
        ? await onRequestUserInputSkip?.(payload)
        : await onRequestUserInputSubmit?.(submitted)
      if (!accepted) {
        setError('操作未完成，请重试')
        return
      }
      if (skip) setSkipped(true)
      else setLocalResponse(submitted)
      setOpen(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const singleTextQuestion =
    singleQuestion && singleQuestion.options.length === 0 ? singleQuestion : null
  const canInlineAnswer = canAnswer && Boolean(singleQuestion && singleQuestion.options.length > 0)
  const sheetTitle = singleQuestion?.header?.trim()
    ? singleQuestion.header.trim()
    : singleTextQuestion
      ? '请回复问题'
      : '请确认以下问题'
  const showSheetSubtitle = Boolean(
    singleTextQuestion && singleTextQuestion.question.trim() !== sheetTitle
  )
  const badgeBg = theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(15, 23, 42, 0.06)'
  const showInlineStatusBadge = !pending

  return (
    <>
      <View
        style={[
          styles.summary,
          {
            backgroundColor: tokens.cardSurface,
            borderColor: tokens.cardBorder,
          },
        ]}
        testID="request-user-input-card"
      >
        {singleQuestion ? (
          <View
            ref={summaryHeadingRef}
            accessible
            accessibilityLabel={
              showInlineStatusBadge
                ? `${status}：${singleQuestion.question}`
                : singleQuestion.question
            }
            style={styles.inlineTitleRow}
          >
            <Ionicons
              color={theme.colors.onSurface}
              name="chatbubble-ellipses-outline"
              size={20}
              style={styles.inlineTitleIcon}
            />
            <Text style={[styles.inlineTitleText, { color: theme.colors.onSurface }]}>
              {singleQuestion.question}
            </Text>
            {showInlineStatusBadge ? (
              <View style={[styles.statusChip, { backgroundColor: tokens.compactTagBg }]}>
                <Text style={[styles.statusChipText, { color: theme.colors.onSurfaceVariant }]}>
                  {status}
                </Text>
              </View>
            ) : null}
          </View>
        ) : (
          <View
            ref={summaryHeadingRef}
            accessible
            accessibilityLabel={status}
            style={styles.summaryHeader}
          >
            <View style={[styles.summaryIconBadge, { backgroundColor: badgeBg }]}>
              <Ionicons
                color={theme.colors.onSurface}
                name="chatbubble-ellipses-outline"
                size={15}
              />
            </View>
            <Text style={[styles.summaryStatus, { color: theme.colors.onSurfaceVariant }]}>
              {status}
            </Text>
          </View>
        )}

        {approval && canInlineAnswer && singleQuestion ? (
          <View style={styles.inlineOptionsBlock}>
            {singleQuestion.options.map((option, index) => (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ disabled: busy }}
                disabled={busy}
                onPress={() => void submit(false, option.value)}
                style={({ pressed }) => [
                  styles.approvalAction,
                  { backgroundColor: tokens.compactTagBg },
                  busy && styles.disabled,
                  pressed && styles.pressed,
                ]}
                testID={`request-user-input-inline-option-${singleQuestion.id}-${index}`}
              >
                <Text style={[styles.inlineOptionLabel, { color: theme.colors.onSurface }]}>
                  {option.label}
                </Text>
                {option.description ? (
                  <Text
                    style={[styles.optionDescription, { color: theme.colors.onSurfaceVariant }]}
                  >
                    {option.description}
                  </Text>
                ) : null}
              </Pressable>
            ))}
            {error ? (
              <ErrorNotice
                error={error}
                title="未能提交审批"
                testID="request-user-input-inline-error"
              />
            ) : null}
          </View>
        ) : canInlineAnswer && singleQuestion ? (
          <View style={styles.inlineOptionsBlock}>
            <View accessibilityRole="radiogroup" style={styles.inlineOptionsList}>
              {singleQuestion.options.map((option, index) => {
                const selected =
                  !customQuestionIds.has(singleQuestion.id) &&
                  selectedAnswers[singleQuestion.id] === option.value
                return (
                  <Pressable
                    key={`${option.value}:${index}`}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected, disabled: busy }}
                    disabled={busy}
                    onPress={() => {
                      setActiveQuestionId(singleQuestion.id)
                      setCustomQuestionIds(current => {
                        const next = new Set(current)
                        next.delete(singleQuestion.id)
                        return next
                      })
                      setAnswers(current => ({
                        ...current,
                        [singleQuestion.id]: option.value,
                      }))
                    }}
                    style={({ pressed }) => [styles.inlineOptionRow, pressed && styles.pressed]}
                    testID={`request-user-input-inline-option-${singleQuestion.id}-${index}`}
                  >
                    <View
                      style={[
                        styles.codexRadio,
                        selected
                          ? {
                              borderWidth: 6,
                              borderColor: tokens.primaryFill,
                              backgroundColor: tokens.cardSurface,
                            }
                          : {
                              borderWidth: 1.5,
                              borderColor: tokens.cardBorder,
                              backgroundColor: 'transparent',
                            },
                      ]}
                    />
                    <View style={styles.optionText}>
                      <Text style={[styles.inlineOptionLabel, { color: theme.colors.onSurface }]}>
                        {option.label}
                      </Text>
                      {option.description ? (
                        <Text
                          style={[
                            styles.optionDescription,
                            { color: theme.colors.onSurfaceVariant },
                          ]}
                        >
                          {option.description}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>
                )
              })}
            </View>
            {error && !open ? (
              <ErrorNotice
                error={error}
                title="未能提交回答"
                testID="request-user-input-inline-error"
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ disabled: busy || hasHiddenCustomDraft }}
              disabled={busy || hasHiddenCustomDraft}
              onPress={() => {
                if (busy || hasHiddenCustomDraft) return
                void submit(false)
              }}
              style={({ pressed }) => [
                styles.answerButton,
                { backgroundColor: tokens.primaryFill },
                (busy || hasHiddenCustomDraft) && styles.disabled,
                pressed && !busy && !hasHiddenCustomDraft && styles.pressed,
              ]}
              testID="request-user-input-inline-submit"
            >
              {busy ? (
                <ActivityIndicator color={tokens.primaryInk} size={18} />
              ) : (
                <Text style={[styles.buttonLabel, { color: tokens.primaryInk }]}>
                  {error && !hasHiddenCustomDraft ? '重试提交' : '提交答案'}
                </Text>
              )}
            </Pressable>
            <View style={styles.inlineFooterLinks}>
              <Pressable
                ref={answerButtonRef}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => {
                  Keyboard.dismiss()
                  setOpen(true)
                }}
                style={({ pressed }) => [styles.inlineFooterLink, pressed && styles.pressed]}
                testID="request-user-input-open"
              >
                <Text
                  style={[styles.inlineFooterLinkText, { color: theme.colors.onSurfaceVariant }]}
                >
                  {singleQuestion.allowCustom
                    ? hasHiddenCustomDraft
                      ? '继续编辑自定义回复'
                      : '自定义回复'
                    : '展开详情'}
                </Text>
              </Pressable>
              {onRequestUserInputSkip ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => void submit(true)}
                  style={({ pressed }) => [styles.inlineFooterLink, pressed && styles.pressed]}
                  testID="request-user-input-inline-skip"
                >
                  <Text
                    style={[styles.inlineFooterLinkText, { color: theme.colors.onSurfaceVariant }]}
                  >
                    跳过
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : (
          <>
            {questions.map(question => (
              <View key={question.id} style={styles.summaryQuestion}>
                {!singleQuestion ? (
                  <Text style={[styles.summaryQuestionText, { color: theme.colors.onSurface }]}>
                    {question.question}
                  </Text>
                ) : null}
                {response?.answers[question.id]?.answers.length ? (
                  <View
                    style={[
                      styles.summaryAnswerBox,
                      { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
                    ]}
                  >
                    <Text
                      style={[styles.summaryAnswerText, { color: theme.colors.onSurfaceVariant }]}
                    >
                      {response.answers[question.id]!.answers.map(
                        answer =>
                          question.options.find(option => option.value === answer)?.label ?? answer
                      ).join('\n')}
                    </Text>
                  </View>
                ) : null}
              </View>
            ))}
            {!supportsForm ? (
              <Text style={{ color: theme.colors.onSurfaceVariant }}>请在电脑端完成此授权请求</Text>
            ) : null}
            {canAnswer ? (
              <Pressable
                ref={answerButtonRef}
                accessibilityRole="button"
                onPress={() => {
                  Keyboard.dismiss()
                  setOpen(true)
                }}
                style={({ pressed }) => [
                  styles.answerButton,
                  { backgroundColor: tokens.primaryFill },
                  pressed && styles.pressed,
                ]}
                testID="request-user-input-open"
              >
                <Text style={[styles.buttonLabel, { color: tokens.primaryInk }]}>回答问题</Text>
              </Pressable>
            ) : null}
          </>
        )}
      </View>
      <Modal
        animationType="fade"
        navigationBarTranslucent
        statusBarTranslucent
        transparent
        visible={open && pending && !approval}
        onShow={() => {
          const target = findNodeHandle(sheetHeadingRef.current)
          if (target != null) AccessibilityInfo.setAccessibilityFocus(target)
        }}
        onDismiss={restoreFocus}
        onRequestClose={() => setOpen(false)}
      >
        <KeyboardAwareScrollView
          bounces={false}
          bottomOffset={200}
          extraKeyboardSpace={120}
          contentContainerStyle={[
            styles.modalContent,
            { paddingTop: insets.top + 16, paddingBottom: Math.max(insets.bottom, 12) },
          ]}
          keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          style={styles.modal}
          testID="request-user-input-form-scroll"
        >
          <Pressable
            accessible={false}
            accessibilityLabel="收起问题"
            accessibilityRole="button"
            onPress={() => setOpen(false)}
            style={[styles.backdrop, { backgroundColor: tokens.sheetBackdrop }]}
            testID="request-user-input-backdrop"
          />
          <View
            accessibilityViewIsModal
            onAccessibilityEscape={() => setOpen(false)}
            style={[
              styles.sheet,
              {
                backgroundColor: tokens.cardSurface,
                borderColor: tokens.cardBorder,
              },
            ]}
            testID="request-user-input-sheet"
          >
            <View style={styles.sheetContent}>
              <View style={styles.sheetHeader}>
                <View style={[styles.sheetIconBadge, { backgroundColor: badgeBg }]}>
                  <Ionicons
                    color={theme.colors.onSurface}
                    name="chatbubble-ellipses-outline"
                    size={24}
                  />
                </View>
                <View
                  ref={sheetHeadingRef}
                  accessible
                  accessibilityLabel={sheetTitle}
                  accessibilityRole="header"
                  testID="request-user-input-sheet-heading"
                >
                  <Text style={[styles.sheetTitle, { color: theme.colors.onSurface }]}>
                    {sheetTitle}
                  </Text>
                </View>
                {showSheetSubtitle && singleTextQuestion ? (
                  <Text style={[styles.sheetSubtitle, { color: theme.colors.onSurfaceVariant }]}>
                    {singleTextQuestion.question}
                  </Text>
                ) : null}
              </View>
              <View style={styles.questions}>
                {questions.map(question => (
                  <View key={question.id} style={styles.questionGroup}>
                    {questions.length > 1 && question.header ? (
                      <Text
                        style={[
                          styles.questionSectionTitle,
                          { color: theme.colors.onSurfaceVariant },
                        ]}
                      >
                        {question.header}
                      </Text>
                    ) : null}
                    {!singleTextQuestion ? (
                      <Text style={[styles.question, { color: theme.colors.onSurface }]}>
                        {question.question}
                      </Text>
                    ) : null}
                    {question.options.length > 0 ? (
                      <View
                        accessibilityRole="radiogroup"
                        style={[
                          styles.optionsGroup,
                          { backgroundColor: tokens.compactTagBg, borderColor: tokens.cardBorder },
                        ]}
                      >
                        {question.options.map((option, index) => {
                          const selected =
                            !customQuestionIds.has(question.id) &&
                            selectedAnswers[question.id] === option.value
                          return (
                            <Pressable
                              key={`${option.value}:${index}`}
                              accessibilityRole="radio"
                              accessibilityState={{ checked: selected, disabled: busy }}
                              disabled={busy}
                              onPress={() => {
                                setActiveQuestionId(question.id)
                                setCustomQuestionIds(current => {
                                  const next = new Set(current)
                                  next.delete(question.id)
                                  return next
                                })
                                setAnswers(current => ({
                                  ...current,
                                  ...(implementation
                                    ? Object.fromEntries(
                                        questions
                                          .filter(item => item.allowCustom && !item.options.length)
                                          .map(item => [item.id, ''])
                                      )
                                    : {}),
                                  [question.id]: option.value,
                                }))
                              }}
                              style={({ pressed }) => [
                                styles.option,
                                index > 0 && {
                                  borderTopWidth: StyleSheet.hairlineWidth,
                                  borderTopColor: tokens.separator,
                                },
                                pressed && styles.pressed,
                              ]}
                              testID={`request-user-input-option-${question.id}-${index}`}
                            >
                              <View
                                style={[
                                  styles.radio,
                                  {
                                    borderColor: selected
                                      ? tokens.primaryFill
                                      : theme.colors.outline,
                                    backgroundColor: selected ? tokens.primaryFill : 'transparent',
                                  },
                                ]}
                              >
                                {selected ? (
                                  <Ionicons color={tokens.primaryInk} name="checkmark" size={14} />
                                ) : null}
                              </View>
                              <View style={styles.optionText}>
                                <Text
                                  style={[styles.optionLabel, { color: theme.colors.onSurface }]}
                                >
                                  {option.label}
                                </Text>
                                {option.description ? (
                                  <Text
                                    style={[
                                      styles.optionDescription,
                                      { color: theme.colors.onSurfaceVariant },
                                    ]}
                                  >
                                    {option.description}
                                  </Text>
                                ) : null}
                              </View>
                            </Pressable>
                          )
                        })}
                      </View>
                    ) : null}
                    {question.allowCustom ? (
                      <TextInput
                        accessibilityLabel={`${question.question}，自定义回答`}
                        editable={!busy}
                        multiline
                        onChangeText={value => {
                          setActiveQuestionId(question.id)
                          setCustomQuestionIds(current => new Set(current).add(question.id))
                          setAnswers(current => ({ ...current, [question.id]: value }))
                        }}
                        placeholder={
                          question.options.length > 0 ? '或输入自定义回复…' : '输入你的回复…'
                        }
                        placeholderTextColor={theme.colors.onSurfaceVariant}
                        style={[
                          styles.customInput,
                          {
                            color: theme.colors.onSurface,
                            backgroundColor: tokens.compactTagBg,
                            borderColor: tokens.cardBorder,
                          },
                        ]}
                        testID={`request-user-input-custom-${question.id}`}
                        value={
                          customQuestionIds.has(question.id) || !question.options.length
                            ? (selectedAnswers[question.id] ?? '')
                            : ''
                        }
                      />
                    ) : null}
                  </View>
                ))}
              </View>
              {error ? (
                <ErrorNotice error={error} title="未能提交回答" testID="request-user-input-error" />
              ) : null}
              <View style={styles.actions}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ disabled: busy || !canAnswer }}
                  disabled={busy || !canAnswer}
                  onPress={() => void submit(false)}
                  style={({ pressed }) => [
                    styles.primaryActionButton,
                    { backgroundColor: tokens.primaryFill },
                    (busy || !canAnswer) && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                  testID="request-user-input-submit"
                >
                  {busy ? (
                    <ActivityIndicator color={tokens.primaryInk} size={18} />
                  ) : (
                    <Text style={[styles.primaryButtonLabel, { color: tokens.primaryInk }]}>
                      {error ? '重试' : '发送'}
                    </Text>
                  )}
                </Pressable>
                <View style={styles.secondaryActionRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: busy || !onRequestUserInputSkip }}
                    disabled={busy || !onRequestUserInputSkip}
                    onPress={() => void submit(true)}
                    style={({ pressed }) => [
                      styles.secondaryActionButton,
                      { backgroundColor: tokens.compactTagBg },
                      (busy || !onRequestUserInputSkip) && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="request-user-input-skip"
                  >
                    <Text style={[styles.secondaryButtonLabel, { color: theme.colors.onSurface }]}>
                      跳过
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityLabel="收起问题"
                    accessibilityRole="button"
                    onPress={() => setOpen(false)}
                    style={({ pressed }) => [
                      styles.secondaryActionButton,
                      { backgroundColor: tokens.compactTagBg },
                      pressed && styles.pressed,
                    ]}
                    testID="request-user-input-close"
                  >
                    <Text
                      style={[
                        styles.secondaryButtonLabel,
                        { color: theme.colors.onSurfaceVariant },
                      ]}
                    >
                      稍后回答
                    </Text>
                  </Pressable>
                </View>
              </View>
            </View>
          </View>
        </KeyboardAwareScrollView>
      </Modal>
    </>
  )
}

const styles = StyleSheet.create({
  summary: {
    borderWidth: 1,
    borderRadius: 22,
    padding: 16,
    gap: 12,
    marginVertical: 8,
    shadowColor: '#000000',
    shadowOpacity: 0.05,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  summaryHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  inlineTitleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
  },
  inlineTitleIcon: { marginTop: 2 },
  inlineTitleText: {
    flex: 1,
    fontSize: 16.5,
    lineHeight: 23,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  statusChip: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 10,
    alignSelf: 'center',
  },
  statusChipText: { fontSize: 12, fontWeight: '600' },
  inlineOptionsBlock: { gap: 12 },
  approvalAction: { minHeight: 48, justifyContent: 'center', padding: 12, borderRadius: 12 },
  inlineOptionsList: { gap: 2 },
  inlineOptionRow: {
    minHeight: 42,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  codexRadio: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  inlineOptionLabel: { fontSize: 16, lineHeight: 22, fontWeight: '400' },
  inlineFooterLinks: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 4,
    marginTop: -2,
  },
  inlineFooterLink: {
    paddingVertical: 6,
    paddingHorizontal: 4,
  },
  inlineFooterLinkText: { fontSize: 13.5, fontWeight: '500' },
  summaryIconBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  summaryStatus: { fontSize: 13.5, fontWeight: '600' },
  summaryQuestion: { gap: 8 },
  summaryQuestionText: { fontSize: 15.5, lineHeight: 23, fontWeight: '500' },
  summaryAnswerBox: {
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  summaryAnswerText: { fontSize: 14, lineHeight: 20 },
  answerButton: {
    height: 44,
    borderRadius: 22,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  buttonLabel: { fontSize: 15, fontWeight: '600' },
  modal: { flex: 1 },
  modalContent: { flexGrow: 1, justifyContent: 'flex-end' },
  backdrop: { position: 'absolute', inset: 0 },
  sheet: {
    marginHorizontal: 12,
    borderRadius: 34,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: '#000000',
    shadowOpacity: 0.16,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 10,
  },
  sheetContent: { paddingHorizontal: 20, paddingTop: 22, paddingBottom: 20 },
  sheetHeader: { alignItems: 'center', marginBottom: 16 },
  sheetIconBadge: {
    width: 52,
    height: 52,
    borderRadius: 26,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  sheetTitle: {
    fontSize: 20,
    lineHeight: 26,
    fontWeight: '700',
    letterSpacing: -0.3,
    textAlign: 'center',
  },
  sheetSubtitle: {
    marginTop: 6,
    fontSize: 15,
    lineHeight: 22,
    textAlign: 'center',
  },
  questions: { gap: 18, paddingBottom: 6 },
  questionGroup: { gap: 10 },
  questionSectionTitle: { fontSize: 12.5, fontWeight: '600', paddingHorizontal: 4 },
  question: { fontSize: 15.5, lineHeight: 23, fontWeight: '600', paddingHorizontal: 2 },
  optionsGroup: {
    borderRadius: 18,
    borderWidth: 1,
    overflow: 'hidden',
  },
  option: {
    minHeight: 52,
    paddingVertical: 12,
    paddingHorizontal: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optionText: { flex: 1, gap: 2 },
  optionLabel: { fontSize: 15.5, lineHeight: 21, fontWeight: '600' },
  optionDescription: { fontSize: 13, lineHeight: 18 },
  radio: {
    width: 22,
    height: 22,
    borderWidth: 2,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
  },
  customInput: {
    minHeight: 52,
    maxHeight: 128,
    borderWidth: 1,
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 13,
    fontSize: 15.5,
    lineHeight: 22,
    textAlignVertical: 'top',
  },
  actions: {
    gap: 10,
    paddingTop: 14,
  },
  primaryActionButton: {
    height: 48,
    borderRadius: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryButtonLabel: { fontSize: 16, fontWeight: '600' },
  secondaryActionRow: {
    flexDirection: 'row',
    gap: 10,
  },
  secondaryActionButton: {
    flex: 1,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryButtonLabel: { fontSize: 15, fontWeight: '600' },
  pressed: { opacity: 0.7 },
  disabled: { opacity: 0.5 },
})
