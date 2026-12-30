import Ionicons from '@expo/vector-icons/Ionicons'
import * as Clipboard from 'expo-clipboard'
import { useState } from 'react'
import {
  ActivityIndicator,
  Keyboard,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native'
import { Text } from 'react-native-paper'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { requestUserInputResponseText } from '../../../../packages/chat-core/src/runtime-user-input'
import type { PendingEntry } from '@/domain/pendingWork'
import { directApprovalKind } from '@/domain/requestUserInput'
import { mobileTokens } from '@/mobileTokens'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import type { PendingPerson } from '@/services/pendingAssignment'
import type { RequestUserInputResponse } from '@/types/runtime'
import { InterfaceIcon } from '../InterfaceIcon'
import { RequestUserInputCard } from '../RequestUserInputCard'
import { Hint, scroll, styles, usePalette } from '../collaboration/controls'
import { PendingAssignee } from './PendingAssignee'
import {
  confirmDismiss,
  formatNotificationTime,
  historyStatus,
  isApproval,
  sources,
  waitingTime,
} from './presentation'

interface DetailProps {
  row: PendingEntry | undefined
  busy: boolean
  draft: string
  setDraft: (value: string) => void
  reply: (value: string | RequestUserInputResponse) => Promise<boolean>
  assign?: (person: PendingPerson) => Promise<boolean>
  dismiss: () => void
  openOriginal: () => void
  openDiscussion?: () => void
  discardDraft: () => void
}

type ActiveDetail = DetailProps & { row: PendingEntry }

function Link({
  label,
  id,
  disabled,
  onPress,
  external,
  quiet,
}: {
  label: string
  id: string
  disabled?: boolean
  onPress: () => void
  external?: boolean
  quiet?: boolean
}) {
  const { accent, sub } = usePalette()
  return (
    <Pressable
      testID={'pending-' + id}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        local.link,
        { opacity: disabled || pressed ? 0.55 : 1 },
      ]}
    >
      <Text style={{ fontSize: 15, color: quiet ? sub : accent, flexShrink: 1 }}>{label}</Text>
      {external && <InterfaceIcon name="open-outline" size={16} color={accent} />}
    </Pressable>
  )
}

function SavedReply({
  draft,
  discardDraft,
  busy,
}: Pick<DetailProps, 'draft' | 'discardDraft' | 'busy'>) {
  const { colors, sub } = usePalette()
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      if (!(await Clipboard.setStringAsync(draft))) throw new Error('请检查剪贴板权限后重试。')
      setCopied(true)
    } catch (error) {
      showErrorAlert(error, { title: '未能复制回复' })
    }
  }
  return (
    <View style={[local.card, { backgroundColor: colors.surfaceVariant }]}>
      <Text variant="labelMedium" style={{ color: sub }}>
        未发送的回复
      </Text>
      <Text selectable variant="bodyLarge">
        {draft}
      </Text>
      <View style={styles.choices}>
        <Link label={copied ? '已复制' : '复制'} id="draft-copy" onPress={copy} />
        <Link
          label="丢弃草稿"
          id="draft-discard"
          disabled={busy}
          quiet
          onPress={() =>
            confirmNativeAction('丢弃草稿？', '此操作无法撤销。', {
              confirmLabel: '丢弃',
              destructive: true,
              onConfirm: discardDraft,
            })
          }
        />
      </View>
    </View>
  )
}

function History({ row }: { row: PendingEntry }) {
  const { dark, sub, colors } = usePalette()
  const tokens = mobileTokens(dark)
  const color = row.dismissed || row.closure ? sub : tokens.additions
  const closure =
    row.closure === 'completed'
      ? '事项已完成'
      : row.closure === 'cancelled'
        ? '事项已取消'
        : row.closure === 'archived'
          ? '事项已归档'
          : undefined
  const content = row.dismissed
    ? '仅在本机收起提醒，没有发送回复、批准操作或更改事项状态。'
    : (closure ?? row.answer)
  return (
    <View style={[local.card, { backgroundColor: colors.surfaceVariant }]}>
      <View style={styles.row}>
        <Ionicons
          name={row.dismissed ? 'remove-circle-outline' : 'checkmark-circle-outline'}
          color={color}
          size={18}
        />
        <Text variant="labelLarge" style={{ color }}>
          {historyStatus(row)}
        </Text>
      </View>
      {!!content && (
        <Text variant="bodyLarge" selectable>
          {content}
        </Text>
      )}
    </View>
  )
}

function QuickReply({ row, draft, setDraft, reply, busy }: ActiveDetail) {
  const { colors, dark, sub, accent } = usePalette()
  const tokens = mobileTokens(dark)
  const [focused, setFocused] = useState(false)
  const question = (row.sharedRequest?.questions ?? row.block?.renderPayload.questions)?.[0]
  const choices = question?.options?.filter(option => option.label || option.value) ?? []
  const custom = !choices.length || question?.is_other || question?.isOther || !!draft
  const owner = row.replyTarget === 'owner'
  const discussion = row.replyTarget === 'thread' || row.replyTarget === 'shared'
  const destination = owner
    ? '仅回复给助理，不会发到项目讨论。'
    : discussion
      ? '回复会发到事项讨论，对参与者可见。'
      : '回复后，AI 将继续这项任务。'
  const placeholder = owner ? '私下回复助理…' : discussion ? '回复到事项讨论…' : '补充你的判断…'
  const backgroundColor = dark ? tokens.cardSurface : tokens.inactivePillBg
  return (
    <View style={{ gap: 10 }}>
      <View style={[styles.row, local.route]}>
        <InterfaceIcon
          name={
            owner ? 'lock-closed-outline' : discussion ? 'people-outline' : 'chatbubble-outline'
          }
          size={17}
          color={sub}
        />
        <Text variant="bodySmall" style={[styles.fill, { color: sub }]}>
          {destination}
          {choices.length > 0 ? '点击选项直接回复。' : ''}
        </Text>
      </View>
      {choices.map((option, i) => (
        <Pressable
          key={i}
          testID={'pending-choice-' + i}
          accessibilityRole="button"
          accessibilityHint="直接发送此选项"
          accessibilityState={{ disabled: busy }}
          disabled={busy}
          onPress={() => void reply(option.value ?? option.label!)}
          style={({ pressed }) => [
            styles.row,
            local.card,
            {
              opacity: busy || pressed ? 0.6 : 1,
              borderColor: tokens.cardBorder,
              borderWidth: StyleSheet.hairlineWidth,
              backgroundColor,
            },
          ]}
        >
          <View style={[styles.fill, { gap: 3 }]}>
            <Text variant="titleMedium">{option.label || option.value}</Text>
            {!!option.description && (
              <Text variant="bodySmall" style={{ color: sub }}>
                {option.description}
              </Text>
            )}
          </View>
          <InterfaceIcon name="arrow-up" size={17} color={accent} />
        </Pressable>
      ))}
      {custom && (
        <View
          style={[
            styles.row,
            local.composer,
            { backgroundColor, borderColor: focused ? accent : colors.outlineVariant },
          ]}
        >
          <TextInput
            testID="pending-reply"
            accessibilityLabel={placeholder}
            value={draft}
            onChangeText={setDraft}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            multiline
            editable={!busy}
            placeholder={placeholder}
            placeholderTextColor={sub}
            selectionColor={accent}
            style={[styles.fill, local.input, { color: colors.onSurface }]}
          />
          <Pressable
            testID="pending-send"
            accessibilityRole="button"
            accessibilityLabel="发送回复"
            accessibilityState={{ disabled: busy || !draft.trim(), busy }}
            disabled={busy || !draft.trim()}
            onPress={() => void reply(draft.trim())}
            style={({ pressed }) => [
              local.send,
              {
                backgroundColor: tokens.primaryFill,
                opacity: pressed || (!busy && !draft.trim()) ? 0.4 : 1,
              },
            ]}
          >
            {busy ? (
              <ActivityIndicator color={tokens.primaryInk} />
            ) : (
              <InterfaceIcon name="arrow-up" size={22} color={tokens.primaryInk} />
            )}
          </Pressable>
        </View>
      )}
      {busy && !custom && <ActivityIndicator accessibilityLabel="正在发送回复" />}
    </View>
  )
}

function requestStatus(row: PendingEntry) {
  if (row.answeredAt != null) return
  const deadline = row.block?.renderPayload.expiresAtUnixMs
  if (deadline != null && deadline <= Date.now()) return '请求已过期，请返回列表刷新。'
  if (row.cached) return '这是上次待处理的问题。请在设备恢复连接后刷新，再继续回应。'
  if (row.sharedRequest?.delivery_error === 'uncertain')
    return '正在核对回答是否送达，请勿重复发送。'
  if (row.sharedRequest?.status === 'answering') return '回复已提交，正在等待确认。'
  if (row.sharedRequest && row.sharedRequest.status !== 'pending')
    return '问题状态已更新，请返回列表刷新。'
  if (row.projectItem) return '查看讨论或发表评论不会自动完成事项。'
  if (row.sharedRequest?.recipient_user_id === null) return '指派处理人后，对方即可回复。'
  if (row.sharedRequest && (!row.replyTarget || row.sharedRequest.can_reply === false))
    return '当前无法直接回复此问题。'
  if (
    isApproval(row) &&
    (row.replyTarget !== 'native' || !row.block || !directApprovalKind(row.block.renderPayload))
  )
    return '请打开原会话核对审批请求。'
  if (!row.replyTarget) return '请打开原界面完成此操作。'
}

function NativeReply({ row, reply, busy }: ActiveDetail) {
  if (!row.block) return <Hint text="请打开原界面完成此操作。" />
  const shared = row.replyTarget === 'shared'
  return (
    <>
      {shared && <Text variant="bodySmall">回复会发到事项讨论，对参与者可见。</Text>}
      <RequestUserInputCard
        key={row.id}
        block={row.block}
        active
        onRequestUserInputSubmit={response =>
          busy
            ? Promise.resolve(false)
            : reply(shared ? requestUserInputResponseText(response) : response)
        }
      />
    </>
  )
}

export function PendingDetail(props: DetailProps) {
  const { row, draft, busy, dismiss, openOriginal, openDiscussion } = props
  const { bottom } = useSafeAreaInsets()
  const { sub, dark, colors } = usePalette()
  if (!row) return <Hint text="这个问题已被回应或已失效。" />
  const source = sources[row.source]
  const history = row.answeredAt != null
  const time = formatNotificationTime(row.answeredAt ?? row.timestamp)
  const wait = waitingTime(row)
  const discussion = openDiscussion ?? (row.issue && !row.conversation ? openOriginal : undefined)
  const showIssue = !history && row.projectItem && discussion
  const status = requestStatus(row)
  const multi = row.replyTarget === 'shared' && (row.sharedRequest?.questions?.length ?? 0) > 1
  const native = !history && !status && (row.replyTarget === 'native' || multi)
  return (
    <ScrollView
      {...scroll}
      testID="pending-detail"
      style={styles.page}
      contentContainerStyle={[styles.body, { paddingTop: 14, paddingBottom: bottom + 24, gap: 14 }]}
    >
      <Pressable
        accessible={false}
        onPress={Keyboard.dismiss}
        testID="pending-body"
        style={{ gap: 11 }}
      >
        <View style={styles.row}>
          <Ionicons name={source.icon} size={18} color={dark ? source.dark : source.light} />
          <Text style={[styles.fill, { color: sub }]}>
            {[source.label, row.title !== row.question && row.title].filter(Boolean).join(' · ')}
          </Text>
          {!!time && <Text style={{ color: sub }}>{time}</Text>}
        </View>
        {!!wait && <Text style={[styles.caption, { color: sub }]}>{wait}</Text>}
        {!native && !!row.question && (
          <Text selectable accessibilityRole="header" style={local.question}>
            {row.question}
          </Text>
        )}
        {native && isApproval(row) && <Text style={local.question}>请核对审批请求</Text>}
        {!!row.detail && row.detail !== row.question && (
          <Text selectable style={local.body}>
            {row.detail}
          </Text>
        )}
      </Pressable>
      {!history &&
        !row.cached &&
        row.issue &&
        row.sharedRequest?.status === 'pending' &&
        row.sharedRequest.delivery_error !== 'uncertain' &&
        !isApproval(row) && (
          <PendingAssignee
            key={[
              row.sharedRequest.id,
              row.sharedRequest.version,
              row.sharedRequest.can_assign,
            ].join(':')}
            request={row.sharedRequest}
            target={row.issue}
            busy={busy}
            assign={props.assign}
          />
        )}
      {!history && row.sharedRequest?.delivery_error === 'rejected' && (
        <Text accessibilityRole="alert" style={{ color: colors.error }}>
          AI 未接收回答，请修复执行问题后重试。
        </Text>
      )}
      {history ? (
        <History row={row} />
      ) : status ? (
        <Hint text={status} />
      ) : native ? (
        <NativeReply {...props} row={row} />
      ) : (
        <QuickReply {...props} row={row} />
      )}
      {!!draft && (history || status || native) && <SavedReply {...props} />}
      {!!showIssue && (
        <Pressable
          accessibilityRole="button"
          onPress={discussion}
          testID="pending-discussion"
          style={({ pressed }) => [
            styles.button,
            local.primary,
            { opacity: pressed ? 0.65 : 1, backgroundColor: colors.primary },
          ]}
        >
          <Text variant="labelLarge" style={{ color: colors.onPrimary }}>
            查看事项讨论
          </Text>
          <InterfaceIcon name="open-outline" size={17} color={colors.onPrimary} />
        </Pressable>
      )}
      <View style={[styles.choices, local.foot, { borderColor: colors.outlineVariant }]}>
        {!!row.conversation && (
          <Link id="original" label="查看原会话" onPress={openOriginal} external />
        )}
        {!!discussion && !showIssue && (
          <Link
            id="discussion"
            label={row.projectItem ? '查看事项讨论' : '查看原讨论'}
            onPress={discussion}
            external
          />
        )}
        {!history && (
          <Link
            id="dismiss"
            label="暂不处理"
            quiet
            disabled={busy}
            onPress={() => confirmDismiss(dismiss)}
          />
        )}
      </View>
    </ScrollView>
  )
}

const local = StyleSheet.create({
  question: { fontSize: 21, lineHeight: 30, fontWeight: '600' },
  body: { fontSize: 16, lineHeight: 25 },
  card: { borderRadius: 16, paddingHorizontal: 14, paddingVertical: 12, minHeight: 48, gap: 7 },
  route: { alignItems: 'flex-start', gap: 7 },
  composer: {
    borderWidth: 1,
    borderRadius: 22,
    padding: 6,
    paddingLeft: 13,
    alignItems: 'flex-end',
  },
  input: { fontSize: 16, minHeight: 44, maxHeight: 128, paddingVertical: 10, paddingHorizontal: 0 },
  send: { borderRadius: 22, width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  link: { minHeight: 48, paddingHorizontal: 2 },
  primary: { minHeight: 48 },
  foot: {
    marginTop: 2,
    paddingTop: 4,
    borderTopWidth: StyleSheet.hairlineWidth,
    justifyContent: 'space-between',
  },
})
