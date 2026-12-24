import Ionicons from '@expo/vector-icons/Ionicons'
import { memo, useEffect, useState, useSyncExternalStore } from 'react'
import { Pressable, FlatList, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Menu, Text, useTheme } from 'react-native-paper'
import type { RuntimePaneQueuedMessage } from '../../../packages/chat-core/src/conversation-queue'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import { confirmNativeAction, showErrorAlert } from '@/services/errorAlerts'
import { describeMobileError } from '@/domain/errorPresentation'
import { FollowUpEditor } from './FollowUpEditor'

export const FollowUpPanel = memo(function FollowUpPanel({
  queue,
  canGuide,
  running,
  stopping,
}: {
  queue: NonNullable<MobileFollowUp['queue']>
  canGuide: boolean
  running: boolean
  stopping: boolean
}) {
  const messages = useSyncExternalStore(queue.subscribe, queue.getSnapshot)
  const { colors } = useTheme()
  const [expanded, setExpanded] = useState(false)
  const [menu, setMenu] = useState<{
    index: number
    item: RuntimePaneQueuedMessage
    x: number
    y: number
  }>()
  const [editing, setEditing] = useState<RuntimePaneQueuedMessage>()
  useEffect(
    () => () => {
      if (editing) queue.finishEdit(editing.id)
    },
    [editing, queue]
  )
  const first = messages[0]
  if (!first) return null
  const selected = menu && messages[menu.index] === menu.item ? menu.item : null
  const send = (mode: 'interrupt' | 'queue' | 'guide') => {
    setMenu(undefined)
    if (!selected) return
    const submit = () =>
      queue.expedite(selected.id, mode).catch(cause => {
        showErrorAlert(cause, { title: '发送失败' })
      })
    if (mode === 'interrupt') {
      confirmNativeAction('打断并发送？', '将停止当前回复，立即发送这条待发消息。', {
        confirmLabel: '打断并发送',
        destructive: true,
        onConfirm: submit,
      })
    } else void submit()
  }
  const row = (item: RuntimePaneQueuedMessage, index: number) => {
    const failed = item.status === 'failed'
    const label = failed
      ? '发送失败'
      : item.status === 'sending'
        ? '发送中'
        : expanded
          ? String(index + 1)
          : '待发送 ' + messages.length
    return (
      <View key={item.id} style={styles.row}>
        <Pressable
          style={styles.summary}
          testID={'follow-up-row-' + item.id}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
        >
          <Text variant="labelMedium" style={{ color: failed ? colors.error : colors.primary }}>
            {label}
          </Text>
          <View style={styles.content}>
            <Text numberOfLines={expanded ? 3 : 1} variant="bodyMedium">
              {item.content}
            </Text>
            {failed && (
              <Text style={{ color: colors.error }} variant="bodySmall">
                {describeMobileError(item.error).message}
              </Text>
            )}
            {expanded && !!item.attachments?.length && (
              <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }}>
                含 {item.attachments.length} 个附件
              </Text>
            )}
          </View>
          <Ionicons
            name={expanded ? 'chevron-up' : 'chevron-down'}
            size={15}
            color={colors.onSurfaceVariant}
          />
        </Pressable>
        {item.status === 'sending' ? (
          <ActivityIndicator style={styles.more} size="small" />
        ) : (
          <Pressable
            accessibilityLabel="管理待发消息"
            accessibilityRole="button"
            testID={'follow-up-more-' + item.id}
            style={styles.more}
            onPress={({ nativeEvent }) =>
              setMenu({ index, item, x: nativeEvent.pageX, y: nativeEvent.pageY })
            }
          >
            <Ionicons name="ellipsis-horizontal" size={21} color={colors.onSurface} />
          </Pressable>
        )}
      </View>
    )
  }
  return (
    <View
      testID="follow-up-panel"
      style={[
        styles.panel,
        { backgroundColor: colors.surface, borderColor: colors.outlineVariant },
      ]}
    >
      {expanded ? (
        <FlatList
          data={messages}
          keyExtractor={item => item.id}
          initialNumToRender={5}
          windowSize={3}
          keyboardShouldPersistTaps="handled"
          style={styles.list}
          renderItem={({ item, index }) => row(item, index)}
        />
      ) : (
        row(first, 0)
      )}
      {selected && menu && (
        <Menu visible anchor={{ x: menu.x, y: menu.y }} onDismiss={() => setMenu(undefined)}>
          {running && !stopping && canGuide && (
            <Menu.Item testID="follow-up-guide" title="立即引导" onPress={() => send('guide')} />
          )}
          {running && !stopping && (
            <Menu.Item
              testID="follow-up-interrupt"
              title="打断并发送"
              onPress={() => send('interrupt')}
            />
          )}
          {selected.status === 'failed' && (
            <Menu.Item
              testID="follow-up-retry"
              title={running ? '重新排队' : '重新发送'}
              onPress={() => send('queue')}
            />
          )}
          <Menu.Item
            testID="follow-up-edit"
            title="修改"
            onPress={() => {
              setMenu(undefined)
              if (queue.startEdit(selected.id)) setEditing(selected)
            }}
          />
          <Menu.Item
            testID="follow-up-cancel"
            title="撤回"
            titleStyle={{ color: colors.error }}
            onPress={() => {
              setMenu(undefined)
              queue.cancel(selected.id)
            }}
          />
        </Menu>
      )}
      {editing && (
        <FollowUpEditor
          content={editing.content}
          title="修改待发消息"
          hint="编辑时暂停队列。保存或取消后继续，原附件会保留。"
          action="保存"
          onClose={() => setEditing(undefined)}
          onSave={text => queue.finishEdit(editing.id, text)}
        />
      )}
    </View>
  )
})
const styles = StyleSheet.create({
  panel: {
    marginBottom: 6,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  list: { maxHeight: 184 },
  row: { flexDirection: 'row', alignItems: 'center' },
  summary: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingLeft: 14,
    paddingVertical: 9,
    minHeight: 48,
  },
  content: { flex: 1 },
  more: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
})
