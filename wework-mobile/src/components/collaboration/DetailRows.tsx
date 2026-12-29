import { InterfaceIcon } from '../InterfaceIcon'
import { memo } from 'react'
import { ActivityIndicator, Pressable, StyleSheet, View } from 'react-native'
import { Text } from 'react-native-paper'
import type { IssueActivity } from '../../../../packages/collaboration/src/issue-detail/issueActivityTimeline'
import type { WorkspaceTaskBinding } from '../../../../packages/collaboration/src/ports/SharedWorkspaceApi'
import { styles, usePalette } from './controls'

export type DiscussionItem =
  | IssueActivity
  | {
      kind: 'reply'
      message: Extract<IssueActivity, { kind: 'comment' }>['card']['root']
      last: boolean
    }
export type DetailRow = WorkspaceTaskBinding | DiscussionItem
export type DetailSection = { key: 'tasks' | 'comments' | 'updates'; data: DetailRow[] }

export function displayTime(value: string) {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const prefix = date.getFullYear() === new Date().getFullYear() ? '' : date.getFullYear() + '年'
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return (
    prefix + (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + date.getHours() + ':' + minutes
  )
}

export function Disclosure({
  id,
  count,
  expanded,
  toggle,
}: {
  id: 'tasks' | 'updates'
  count?: number
  expanded: boolean
  toggle: () => void
}) {
  const { colors, sub } = usePalette()
  const tasks = id === 'tasks'
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      testID={'collab-' + id}
      onPress={toggle}
      style={({ pressed }) => [
        styles.row,
        {
          minHeight: 52,
          marginTop: 16,
          paddingVertical: 10,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderColor: colors.outlineVariant,
          opacity: pressed ? 0.55 : 1,
        },
      ]}
    >
      <InterfaceIcon name={tasks ? 'link-outline' : 'time-outline'} size={20} color={sub} />
      <Text style={[styles.fill, styles.label, { color: tasks ? colors.onSurface : sub }]}>
        {tasks ? '关联任务' : '事项历史'}
      </Text>
      {count != null && <Text style={{ color: sub }}>{count}</Text>}
      <InterfaceIcon name={expanded ? 'chevron-down' : 'chevron-forward'} size={17} color={sub} />
    </Pressable>
  )
}

export const TaskRow = memo(function TaskRow({
  item,
  available,
  owned,
  opening,
  device,
  open,
}: {
  item: WorkspaceTaskBinding
  available: boolean
  owned: boolean
  opening?: string
  device?: string
  open: (item: WorkspaceTaskBinding) => void
}) {
  const { colors, sub, accent } = usePalette()
  const busy = item.id === opening
  const title = owned ? item.taskTitle || '关联任务' : '关联任务不可用'
  const subtitle = available
    ? [device, displayTime(item.linkedAt)].filter(Boolean).join(' · ')
    : owned
      ? '设备不可用'
      : ''
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: !available || !!opening, busy }}
      disabled={!available || !!opening}
      testID={'collab-task-' + item.id}
      onPress={() => open(item)}
      style={({ pressed }) => [
        styles.item,
        {
          borderBottomColor: colors.outlineVariant,
          backgroundColor: pressed ? colors.surfaceVariant : undefined,
        },
      ]}
    >
      <InterfaceIcon
        name={available ? 'chatbubble-outline' : 'lock-closed-outline'}
        size={19}
        color={available ? accent : sub}
      />
      <View style={[styles.fill, { gap: 3 }]}>
        <Text style={[styles.label, { color: available ? colors.onSurface : sub }]}>{title}</Text>
        {!!subtitle && <Text style={[styles.caption, { color: sub }]}>{subtitle}</Text>}
      </View>
      {busy ? (
        <ActivityIndicator size="small" color={accent} />
      ) : (
        available && <InterfaceIcon name="chevron-forward" size={16} color={sub} />
      )}
    </Pressable>
  )
})
