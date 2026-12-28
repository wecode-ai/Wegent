import { conversationBody } from './conversationLayout'
import Ionicons from '@expo/vector-icons/Ionicons'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { Keyboard, Pressable, StyleSheet, TextInput, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import type { RuntimePaneQueuedMessage } from '../../../packages/chat-core/src/conversation-queue'
import type { MobileFollowUp } from '@/hooks/mobileFollowUp'
import { FollowUpPanel, FollowUpSummary } from './FollowUpPanel'
import { LiquidGlassGroup, LiquidGlassSurface } from './LiquidGlass'

type Queue = NonNullable<MobileFollowUp['queue']>
const noQueue = () => undefined
const noSubscription = () => () => {}

export function ComposerSurface({
  queue,
  canGuide,
  running,
  stopping,
  expanded,
  voiceActive,
  children,
}: {
  queue?: Queue
  canGuide: boolean
  running: boolean
  stopping: boolean
  expanded: boolean
  voiceActive: boolean
  children: ReactNode
}) {
  const { colors, dark } = useTheme()
  const messages = useSyncExternalStore(
    queue?.subscribe ?? noSubscription,
    queue?.getSnapshot ?? noQueue
  )
  const first = messages?.[0]
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<RuntimePaneQueuedMessage>()
  // Claim before dismissing the sheet. A turn may finish during the native transition.
  const claimed = useRef<RuntimePaneQueuedMessage | undefined>(undefined)
  useLayoutEffect(() => {
    setEditing(undefined)
    setOpen(false)
  }, [queue, !!first])

  // The parent invalidates the old account's registry during layout cleanup.
  // Releasing the edit can dispatch immediately, so wait until that cleanup has run.
  useEffect(() => {
    return () => {
      if (claimed.current) queue?.finishEdit(claimed.current.id)
      claimed.current = undefined
    }
  }, [queue, !!first])

  const openQueue = useCallback(() => {
    Keyboard.dismiss()
    setOpen(true)
  }, [])
  const beginEdit = useCallback(
    (item: RuntimePaneQueuedMessage, index: number) => {
      if (claimed.current || !queue?.startEdit(item.id, index)) return false
      claimed.current = item
      return true
    },
    [queue]
  )
  const dismissQueue = useCallback(() => {
    setOpen(false)
    setEditing(claimed.current)
  }, [])
  const finish = (content?: string) => {
    const item = claimed.current
    if (!item) return
    claimed.current = undefined
    setEditing(undefined)
    queue?.finishEdit(item.id, content)
  }

  return (
    <>
      <LiquidGlassGroup spacing={8} style={styles.group}>
        <LiquidGlassSurface
          colorScheme={dark ? 'dark' : 'light'}
          fallbackStyle={{ backgroundColor: colors.surface, borderColor: colors.outlineVariant }}
          style={
            voiceActive
              ? styles.voice
              : editing || expanded
                ? styles.expanded
                : first
                  ? styles.queued
                  : styles.compact
          }
        >
          {editing ? (
            <QueueEditor item={editing} onFinish={finish} />
          ) : (
            <>
              {first && messages && queue && (
                <FollowUpSummary
                  item={first}
                  queue={queue}
                  running={running}
                  stopping={stopping}
                  canGuide={canGuide}
                  count={messages.length}
                  open={open}
                  onPress={openQueue}
                />
              )}
              {children}
            </>
          )}
        </LiquidGlassSurface>
      </LiquidGlassGroup>
      {queue && messages && first && open && (
        <FollowUpPanel
          messages={messages}
          queue={queue}
          canGuide={canGuide}
          running={running}
          stopping={stopping}
          onEdit={beginEdit}
          onDismiss={dismissQueue}
        />
      )}
    </>
  )
}

function QueueEditor({
  item,
  onFinish,
}: {
  item: RuntimePaneQueuedMessage
  onFinish: (text?: string) => void
}) {
  const { colors, dark } = useTheme()
  const [value, setValue] = useState(item.content)
  const disabled = !value.trim() || value === item.content
  const files = item.attachments?.length
  return (
    <View testID="follow-up-editor">
      <View style={[styles.toolbar, { borderColor: colors.outlineVariant }]}>
        <Pressable
          testID="follow-up-edit-cancel"
          accessibilityRole="button"
          accessibilityLabel="取消修改"
          onPress={() => onFinish()}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        >
          <Ionicons name="close" size={23} color={colors.onSurface} />
        </Pressable>
        <View style={styles.heading}>
          <Text accessibilityRole="header" style={styles.title}>
            修改待发消息
          </Text>
          <Text style={[styles.detail, { color: colors.secondary }]}>
            {files ? `队列已暂停 · 保留 ${files} 个附件` : '队列已暂停'}
          </Text>
        </View>
        <Pressable
          testID="follow-up-edit-save"
          accessibilityRole="button"
          accessibilityLabel="保存修改"
          accessibilityState={{ disabled }}
          disabled={disabled}
          onPress={() => onFinish(value)}
          style={({ pressed }) => [styles.button, pressed && styles.pressed]}
        >
          <View
            style={[
              styles.save,
              { backgroundColor: disabled ? colors.surfaceVariant : dark ? '#0a84ff' : '#0064ce' },
            ]}
          >
            <Ionicons
              name="checkmark"
              size={21}
              color={disabled ? colors.onSurfaceVariant : '#fff'}
            />
          </View>
        </Pressable>
      </View>
      <TextInput
        testID="follow-up-edit-input"
        accessibilityLabel="修改待发消息"
        multiline
        autoFocus
        value={value}
        onChangeText={setValue}
        style={[styles.input, { color: colors.onSurface }]}
        textAlignVertical="top"
      />
    </View>
  )
}

const styles = StyleSheet.create({
  group: { position: 'relative' },
  compact: { marginHorizontal: 16, height: 48, borderRadius: 24, paddingHorizontal: 2 },
  queued: { marginHorizontal: 16, borderRadius: 28, paddingHorizontal: 6, paddingBottom: 2 },
  expanded: {
    marginHorizontal: 12,
    minHeight: 100,
    borderRadius: 28,
    paddingHorizontal: 6,
    paddingTop: 8,
    paddingBottom: 4,
  },
  voice: { marginHorizontal: 12, height: 48, borderRadius: 24 },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingBottom: 6,
    borderBottomWidth: StyleSheet.hairlineWidth,
    marginHorizontal: 4,
  },
  button: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
  heading: { flex: 1, alignItems: 'center' },
  title: { fontSize: 17, fontWeight: '600', textAlign: 'center' },
  detail: { fontSize: 13, textAlign: 'center' },
  save: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  pressed: { opacity: 0.6 },
  input: {
    ...conversationBody,
    minHeight: 72,
    maxHeight: 144,
    paddingVertical: 12,
    paddingHorizontal: 12,
  },
})
