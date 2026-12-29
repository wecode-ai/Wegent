import { conversationBody } from './conversationLayout'
import { BottomSheet, type BottomSheetMethods } from '@expo/ui/community/bottom-sheet'
import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useRef, useState } from 'react'
import { FlatList, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import type { RuntimePaneQueuedMessage as Message } from '../../../packages/chat-core/src/conversation-queue'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { ErrorNotice } from './errors/ErrorNotice'

// Bound layout and VoiceOver work until the user asks for the complete message.
function preview(content: string) {
  const sample = content.slice(0, 48)
  const end = sample.search(/[\r\n]/)
  const line = end < 0 ? sample : sample.slice(0, end)
  if (line === content) return content
  return line.replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function status(item: Message) {
  if (item.status === 'failed') return '发送失败'
  if (item.status === 'sending') return '发送中'
  return ''
}

export const FollowUpSummary = memo(function FollowUpSummary({
  item,
  queue,
  running,
  stopping,
  canGuide,
  count,
  open,
  onPress,
}: {
  item: Message
  queue: Queue
  running: boolean
  stopping: boolean
  canGuide: boolean
  count: number
  open: boolean
  onPress: () => void
}) {
  const { colors, dark } = useTheme()
  const { fontScale, width } = useWindowDimensions()
  const stack = width < 380 || fontScale > 1.1 || item.status === 'failed'
  const actionable = item.status !== 'sending' && running && !stopping
  const accent = item.status === 'failed' ? colors.error : dark ? '#76baff' : '#005bbd'
  const snippet = preview(item.content || item.attachments?.[0]?.filename || '')

  return (
    <View
      testID="follow-up-panel"
      style={[styles.summary, !stack && styles.inline, { borderColor: colors.outlineVariant }]}
    >
      <Pressable
        testID={'follow-up-row-' + item.id}
        accessibilityLabel={`待发送 ${count} 条，${status(item)}${snippet}`}
        accessibilityHint="查看并管理待发消息"
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={onPress}
        style={({ pressed }) => [
          styles.row,
          !stack && styles.summaryText,
          pressed && styles.pressed,
        ]}
      >
        <Ionicons name="return-down-forward" size={16} color={accent} />
        {(count > 1 || Boolean(status(item))) && (
          <Text style={[styles.label, { color: accent }]}>{status(item) || count}</Text>
        )}
        <Text
          style={[styles.preview, { color: colors.onSurface }]}
          numberOfLines={fontScale > 1.3 ? 2 : 1}
        >
          {snippet}
        </Text>
      </Pressable>
      <View style={styles.quickActions}>
        {actionable && canGuide && (
          <QuickAction
            id="guide"
            title="引导"
            color={dark ? '#76baff' : '#005bbd'}
            onPress={() => send(queue, item, 'guide')}
          />
        )}
        {actionable && (
          <QuickAction
            id="interrupt"
            title="立即发送"
            color={colors.onSurface}
            onPress={() => send(queue, item, 'interrupt')}
          />
        )}
        {item.status !== 'sending' && (
          <QuickAction
            id="cancel"
            icon="trash-outline"
            title="撤回待发消息"
            color={colors.secondary}
            onPress={() => queue.cancel(item.id)}
          />
        )}
        <QuickAction
          id="more"
          icon="ellipsis-horizontal"
          title="更多待发操作"
          color={colors.secondary}
          onPress={onPress}
        />
      </View>
    </View>
  )
})

function QuickAction({
  id,
  title,
  icon,
  color,
  onPress,
}: {
  id: string
  title: string
  icon?: keyof typeof Ionicons.glyphMap
  color: string
  onPress: () => void
}) {
  return (
    <Pressable
      testID={'follow-up-quick-' + id}
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => [styles.quickAction, pressed && styles.pressed]}
    >
      {icon ? (
        <Ionicons name={icon} size={18} color={color} />
      ) : (
        <Text style={[styles.label, { color }]}>{title}</Text>
      )}
    </Pressable>
  )
}

function send(queue: Queue, item: Message, mode: 'interrupt' | 'queue' | 'guide') {
  const submit = () =>
    queue.expedite(item.id, mode).catch(cause => {
      showErrorAlert(cause, { title: '发送失败', copyMessage: true })
    })
  if (mode === 'interrupt') {
    confirmNativeAction('打断并发送？', '将停止当前回复，立即发送这条待发消息。', {
      confirmLabel: '打断并发送',
      destructive: true,
      onConfirm: submit,
    })
  } else void submit()
}
type Queue = NonNullable<MobileFollowUp['queue']>
type Props = {
  messages: readonly Message[]
  queue: Queue
  canGuide: boolean
  running: boolean
  stopping: boolean
  onEdit: (item: Message, index: number) => boolean
  onDismiss: () => void
}

export const FollowUpPanel = memo(function FollowUpPanel({
  messages,
  queue,
  canGuide,
  running,
  stopping,
  onEdit,
  onDismiss,
}: Props) {
  const { colors, dark } = useTheme()
  const sheet = useRef<BottomSheetMethods>(null)
  const [selected, setSelected] = useState<string | undefined>(messages[0]?.id)
  const [reading, setReading] = useState(false)
  const renderItem = ({ item, index }: { item: Message; index: number }) => {
    const failed = item.status === 'failed'
    const sending = item.status === 'sending'
    const expanded = !sending && selected === item.id
    const content = item.content || item.attachments?.[0]?.filename || ''
    const snippet = preview(content)
    const text = expanded && reading ? content : snippet
    const attachments = item.attachments?.length
    return (
      <View style={[styles.item, expanded && { backgroundColor: colors.surfaceVariant }]}>
        <Pressable
          testID={'follow-up-more-' + item.id}
          accessibilityRole="button"
          accessibilityLabel={[
            `管理待发消息，${text}`,
            status(item),
            attachments && `含 ${attachments} 个附件`,
          ]
            .filter(Boolean)
            .join('，')}
          accessibilityState={{ expanded, disabled: sending, busy: sending }}
          onPress={() => {
            setReading(false)
            setSelected(expanded ? undefined : item.id)
          }}
          disabled={sending}
          style={({ pressed }) => [styles.row, pressed && styles.pressed]}
        >
          <View style={styles.content}>
            <Text style={conversationBody} numberOfLines={expanded ? undefined : 2}>
              {text}
            </Text>
            {!!attachments && (
              <Text style={{ color: colors.secondary }}>含 {attachments} 个附件</Text>
            )}
          </View>
          {sending ? (
            <ActivityIndicator size="small" />
          ) : (
            <Ionicons
              name={expanded ? 'chevron-up' : 'chevron-down'}
              size={16}
              color={colors.secondary}
            />
          )}
        </Pressable>
        {failed && (
          <ErrorNotice
            testID={'follow-up-error-' + item.id}
            title="发送失败"
            error={item.error}
            copyMessage
          />
        )}
        {expanded && snippet !== content && (
          <Pressable
            testID="follow-up-full-text"
            onPress={() => setReading(!reading)}
            accessibilityRole="button"
            accessibilityState={{ expanded: reading }}
            style={({ pressed }) => [styles.fullText, pressed && styles.pressed]}
          >
            <Text style={{ color: dark ? '#84c3ff' : '#004faa' }}>
              {reading ? '收起全文' : '查看全文'}
            </Text>
          </Pressable>
        )}
        {expanded && (
          <View style={[styles.actions, { borderColor: colors.outlineVariant }]}>
            {running && !stopping && canGuide && (
              <Action
                id="guide"
                icon="paper-plane-outline"
                title="引导"
                color={dark ? '#84c3ff' : '#004faa'}
                onPress={() => send(queue, item, 'guide')}
              />
            )}
            {running && !stopping && (
              <Action
                id="interrupt"
                icon="flash-outline"
                title="立即发送"
                onPress={() => send(queue, item, 'interrupt')}
              />
            )}
            {failed && (
              <Action
                id="retry"
                icon="refresh"
                title={running ? '重新排队' : '重新发送'}
                onPress={() => send(queue, item, 'queue')}
              />
            )}
            <Action
              id="edit"
              icon="create-outline"
              title="修改"
              onPress={() => {
                if (onEdit(item, index)) sheet.current?.close()
              }}
            />
            <Action
              id="cancel"
              icon="arrow-undo-outline"
              title="撤回"
              color={colors.error}
              onPress={() => queue.cancel(item.id)}
            />
          </View>
        )}
      </View>
    )
  }

  return (
    <BottomSheet
      ref={sheet}
      enablePanDownToClose
      enableDynamicSizing={false}
      onDismiss={onDismiss}
      backgroundStyle={{ backgroundColor: colors.surface }}
    >
      <View style={styles.header}>
        <Pressable
          accessibilityLabel="关闭待发队列"
          accessibilityRole="button"
          testID="follow-up-close"
          onPress={() => sheet.current?.close()}
          style={({ pressed }) => [styles.close, pressed && styles.pressed]}
        >
          <View style={[styles.circle, { backgroundColor: colors.surfaceVariant }]}>
            <Ionicons name="close" size={19} color={colors.onSurface} />
          </View>
        </Pressable>
        <Text accessibilityRole="header" style={styles.title}>
          待发送 <Text style={{ color: colors.secondary }}>{messages.length}</Text>
        </Text>
      </View>
      <FlatList
        testID="follow-up-list"
        data={messages}
        keyExtractor={item => item.id}
        initialNumToRender={5}
        windowSize={3}
        nestedScrollEnabled
        contentContainerStyle={styles.list}
        renderItem={renderItem}
      />
    </BottomSheet>
  )
})

function Action({
  id,
  icon,
  title,
  color,
  onPress,
}: {
  id: string
  icon: keyof typeof Ionicons.glyphMap
  title: string
  color?: string
  onPress: () => void
}) {
  const { colors } = useTheme()
  const { fontScale } = useWindowDimensions()
  const tint = color ?? colors.onSurface
  return (
    <Pressable
      testID={'follow-up-' + id}
      accessibilityRole="button"
      accessibilityLabel={title}
      onPress={onPress}
      style={({ pressed }) => [
        styles.action,
        { flexBasis: 60 * fontScale },
        pressed && styles.pressed,
      ]}
    >
      <Ionicons name={icon} size={20} color={tint} />
      <Text style={[styles.caption, { color: tint }]}>{title}</Text>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  inline: { flexDirection: 'row', alignItems: 'center' },
  summaryText: { flex: 1, minWidth: 0 },
  quickActions: { flexDirection: 'row', justifyContent: 'flex-end', flexWrap: 'wrap' },
  quickAction: {
    minWidth: 48,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
  },
  summary: { marginHorizontal: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  row: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8 },
  label: { fontSize: 14, fontWeight: '600', flexShrink: 1 },
  preview: { flex: 1, ...conversationBody, marginLeft: 4 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 12,
    paddingRight: 60,
    marginBottom: 8,
  },
  title: { flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '600' },
  close: { height: 48, width: 48, alignItems: 'center', justifyContent: 'center' },
  circle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: { paddingHorizontal: 12, paddingBottom: 24, gap: 4 },
  item: { paddingHorizontal: 12, borderRadius: 18 },
  content: { flex: 1, gap: 4, paddingVertical: 4 },
  fullText: { minHeight: 48, justifyContent: 'center' },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: 6,
  },
  action: {
    flexGrow: 1,
    minWidth: 60,
    minHeight: 56,
    paddingHorizontal: 4,
    paddingVertical: 6,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  caption: { fontSize: 13, fontWeight: '500', textAlign: 'center' },
  pressed: { opacity: 0.55 },
})
