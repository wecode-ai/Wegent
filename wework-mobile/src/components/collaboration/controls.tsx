import { InterfaceIcon } from '../InterfaceIcon'
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { ErrorNotice } from '../errors/ErrorNotice'
import { pendingIssueHumanRequests } from '../../../../packages/collaboration/src/issueParticipation'
import type { AsyncResourceSnapshot } from '../../../../packages/chat-core/src/async-resource'
import {
  configuredStatuses,
  projectStatusIds,
} from '../../../../packages/collaboration/src/projectStatuses'
import type { Project, Issue } from '@/services/collaboration'

export const scroll = {
  keyboardShouldPersistTaps: 'handled',
  keyboardDismissMode: Platform.OS === 'ios' ? 'interactive' : 'on-drag',
} as const
export const styles = StyleSheet.create({
  page: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  fill: { flex: 1, minWidth: 0 },
  body: { paddingHorizontal: 18, paddingBottom: 30 },
  title: { fontSize: 22, fontWeight: '600' },
  heading: { fontSize: 15, fontWeight: '600', marginTop: 18, marginBottom: 6 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 62,
    paddingVertical: 13,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  button: {
    minWidth: 44,
    paddingHorizontal: 8,
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 24,
    maxWidth: '100%',
  },
  caption: { fontSize: 13, lineHeight: 19 },
  label: { fontSize: 17, fontWeight: '500', lineHeight: 23 },
  field: {
    fontSize: 17,
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    minHeight: 48,
  },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
})
export function listScroll(top: number, bottom = 0) {
  return {
    ...scroll,
    contentContainerStyle: [
      styles.body,
      { paddingTop: top },
      bottom > 0 && { paddingBottom: bottom },
    ],
    scrollIndicatorInsets: { top, bottom },
    automaticallyAdjustsScrollIndicatorInsets: false,
    progressViewOffset: top,
  }
}

export function usePalette() {
  const { colors, dark } = useTheme()
  return {
    colors,
    dark,
    accent: dark ? '#69b5ff' : '#0061c8',
    sub: dark ? '#b6b6be' : '#63636b',
    field: [styles.field, { backgroundColor: colors.surfaceVariant, color: colors.onSurface }],
  }
}
export function Action({
  label,
  onPress,
  id,
  solid,
  disabled,
  expanded,
}: {
  label: string
  onPress: () => void
  id: string
  solid?: boolean
  disabled?: boolean
  expanded?: boolean
}) {
  const { accent } = usePalette()
  return (
    <Pressable
      accessibilityRole="button"
      testID={'collab-' + id}
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        {
          opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
          backgroundColor: solid ? '#0061c8' : 'transparent',
          minHeight: solid ? 50 : 44,
        },
      ]}
    >
      <Text
        style={{
          fontSize: 17,
          fontWeight: solid ? '600' : '400',
          color: solid ? 'white' : accent,
          flexShrink: 1,
        }}
      >
        {label}
      </Text>
      {expanded != null && (
        <InterfaceIcon name={expanded ? 'chevron-up' : 'chevron-down'} color={accent} size={13} />
      )}
    </Pressable>
  )
}
export { Segments } from './Segments'
export function Hint({ text }: { text: string }) {
  const { sub } = usePalette()
  return (
    <Text
      style={{ textAlign: 'center', marginVertical: 22, color: sub, fontSize: 15, lineHeight: 22 }}
    >
      {text}
    </Text>
  )
}
export function ResourceState({
  state,
  retry,
  id,
}: {
  state: AsyncResourceSnapshot<unknown>
  retry: () => void
  id: string
}) {
  if (state.status === 'error')
    return <ErrorNotice testID={'collab-error-' + id} error={state.error} onRetry={retry} />
  return state.status === 'loading' && !state.settled ? (
    <ActivityIndicator style={{ marginVertical: 22 }} />
  ) : null
}
const names: Record<string, string> = {
  inbox: '收件箱',
  pending: '待处理',
  in_progress: '进行中',
  in_review: '待确认',
  completed: '已完成',
  cancelled: '已取消',
  archived: '已归档',
}
export const statusName = (id: string, project: Project | null) =>
  (project && configuredStatuses(project)?.find(option => option.id === id)?.name) ||
  names[id] ||
  id
export const statuses = (project: Project | null) =>
  project ? projectStatusIds(project) : ['pending', 'in_progress', 'completed']
export const assignee = (issue: Issue) =>
  issue.assignee_agent_name ||
  issue.assignee_team_name ||
  issue.assignee_group_name ||
  issue.assignee_name ||
  (issue.assignee_user_id != null ? '用户 ' + issue.assignee_user_id : '未分配')
export function IssueRow({
  issue,
  project,
  open,
  subtitle,
  count,
}: {
  issue: Issue
  project: Project | null
  open: () => void
  subtitle?: string
  count?: number
}) {
  const { colors, accent, dark, sub } = usePalette()
  const waiting = pendingIssueHumanRequests(issue).length > 0
  const done = issue.status === 'completed',
    review = waiting || issue.status === 'in_review',
    progress = issue.status === 'in_progress'
  const color = done
    ? dark
      ? '#64cf98'
      : '#168251'
    : review
      ? dark
        ? '#fcbc7b'
        : '#a65700'
      : progress
        ? accent
        : sub
  const restricted = issue.can_view_detail === false
  return (
    <Pressable
      testID={'collab-issue-' + issue.id}
      accessibilityRole="button"
      disabled={restricted}
      accessibilityState={{ disabled: restricted }}
      onPress={open}
      style={({ pressed }) => [
        styles.item,
        {
          borderColor: colors.outlineVariant,
          opacity: pressed ? 0.55 : 1,
          alignItems: 'flex-start',
        },
      ]}
    >
      <InterfaceIcon
        style={{ marginTop: 2 }}
        name={
          restricted
            ? 'lock-closed-outline'
            : done
              ? 'checkmark-circle-outline'
              : review
                ? 'chatbubble-ellipses-outline'
                : progress
                  ? 'time-outline'
                  : 'ellipse-outline'
        }
        size={20}
        color={color}
      />
      <View style={[styles.fill, { gap: 5 }]}>
        <Text style={styles.label} numberOfLines={2}>
          {restricted ? '受限事项' : issue.title}
        </Text>
        {!restricted && (
          <View style={[styles.row, { flexWrap: 'wrap', rowGap: 3 }]}>
            <Text style={[styles.caption, { color }]}>
              {waiting ? '待确认' : statusName(issue.status, project)}
            </Text>
            {!!issue.sequence_number && !!issue.cloud_project_id && (
              <Text style={[styles.caption, { color: sub }]}>#{issue.sequence_number}</Text>
            )}
            {!!subtitle && <Text style={[styles.caption, { color: sub }]}>{subtitle}</Text>}
            {!!count && (
              <View style={[styles.row, { gap: 4 }]}>
                <InterfaceIcon name="document-text-outline" size={13} color={sub} />
                <Text style={[styles.caption, { color: sub }]}>{count}</Text>
              </View>
            )}
          </View>
        )}
      </View>
      {!restricted && <InterfaceIcon name="chevron-forward" size={15} color={sub} />}
    </Pressable>
  )
}
