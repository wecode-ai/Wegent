import Ionicons from '@expo/vector-icons/Ionicons'
import { Pressable, StyleSheet, View } from 'react-native'
import { Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import messages from '../../../../wework/src/i18n/locales/zh-CN/common.json'
import {
  reportGroup,
  type ReportRun,
  type SourceFilter,
  type ReportRow,
  type Period,
  type buildReport,
} from '../../../../wework/src/features/todo/standInReportModel'
import { formatMobileDuration } from '@/domain/messagePresentation'

export type Report = ReturnType<typeof buildReport>
export const copy = messages.standIn.report
export const retryDraft = messages.standIn.handoff.retryDraft
export const sources: Record<SourceFilter, string> = {
  all: '全部来源',
  collaboration: '协作项目',
  dingtalk: '钉钉',
  email: '邮箱',
  github: 'GitHub',
  gitlab: 'GitLab',
  calendar: '日程',
  chat: copy.chat,
  other: copy.other,
}
export const periods: Period[] = ['today', 'yesterday', 'week']
export const sorts = ['最近更新', '最早更新', '耗时最长', '耗时最短']
export function orderedRows(rows: ReportRow[], sort: number) {
  return rows.slice().sort((a, b) => {
    if (sort < 2) return sort ? a.updated - b.updated : b.updated - a.updated
    if (a.total == null || b.total == null) return Number(a.total == null) - Number(b.total == null)
    return sort === 2 ? b.total - a.total : a.total - b.total
  })
}
export const duration = (ms?: number) => (ms == null ? '—' : formatMobileDuration(ms))
const pad = (n: number) => String(n).padStart(2, '0')
export function clock(ms: number) {
  const s = Math.floor(ms / 1000)
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60].map(pad).join(':')
}
export function day(ms: number) {
  const d = new Date(ms)
  return d.getMonth() + 1 + ' 月 ' + d.getDate() + ' 日'
}
export function time(ms: number, full = false) {
  const d = new Date(ms)
  return (
    d.getMonth() +
    1 +
    '/' +
    d.getDate() +
    ' ' +
    pad(d.getHours()) +
    ':' +
    pad(d.getMinutes()) +
    (full ? ':' + pad(d.getSeconds()) : '')
  )
}
export function statusText({ status, target }: Pick<ReportRun, 'status' | 'target'>) {
  if (
    target &&
    (status === 'delegated' || status === 'waiting_event' || status === 'waiting_person')
  )
    return copy[`${status}_named`].replace('{{name}}', () => target)
  return copy[status]
}
export function useReportTheme() {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  return {
    colors,
    tokens,
    muted: { color: colors.onSurfaceVariant },
    card: {
      backgroundColor: tokens.cardSurface,
      borderColor: tokens.cardBorder,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: 22,
    },
    active: tokens.primaryFill,
    wait: dark ? '#8996a7' : '#939fae',
    unknown: dark ? '#434852' : '#d7dce3',
  }
}
export function Status({
  run,
  compact = false,
}: {
  run: Pick<ReportRun, 'status' | 'target'>
  compact?: boolean
}) {
  const { tokens, colors } = useReportTheme()
  const group = reportGroup(run.status)
  const color =
    group === 'completed'
      ? tokens.additions
      : group === 'failed'
        ? tokens.danger
        : group === 'waiting'
          ? tokens.accentInk
          : colors.onSurfaceVariant
  const icon =
    group === 'completed'
      ? 'checkmark-circle-outline'
      : group === 'running'
        ? 'time-outline'
        : 'alert-circle-outline'
  return (
    <View style={[s.line, { maxWidth: compact ? '46%' : '100%', gap: 4, flexShrink: 1 }]}>
      <Ionicons name={icon} color={color} size={16} />
      <Text
        variant="labelMedium"
        numberOfLines={compact ? 1 : undefined}
        style={{ color, flexShrink: 1 }}
      >
        {statusText(run)}
      </Text>
    </View>
  )
}
export function WorkRow({ row, max, onPress }: { row: ReportRow; max: number; onPress(): void }) {
  const { tokens, muted, active, wait, unknown } = useReportTheme()
  const { item, total, latest } = row
  const source = [
    sources[row.source],
    item.projectName,
    row.runs.length > 1 ? row.runs.length + ' 轮' : '',
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <Pressable
      accessibilityRole="button"
      testID={'assistant-report-task-' + item.key.replace('\0', '-')}
      onPress={onPress}
      style={[s.item, { backgroundColor: tokens.cardSurface, borderColor: tokens.separator }]}
    >
      <View style={s.pair}>
        <Text variant="titleSmall" style={s.grow} numberOfLines={2}>
          {item.task.title}
        </Text>
        <Status compact run={latest} />
      </View>
      <View style={[s.pair, { flexWrap: 'wrap' }]}>
        <Text variant="labelSmall" numberOfLines={1} style={[s.grow, muted, { minWidth: 58 }]}>
          {source}
        </Text>
        {total != null && max > 0 && (
          <View style={[s.meter, { backgroundColor: tokens.compactTagBg }]}>
            <View
              style={{
                backgroundColor: row.wait == null ? unknown : active,
                width: `${((total - (row.wait ?? 0)) * 100) / max}%`,
              }}
            />
            <View style={{ backgroundColor: wait, width: `${((row.wait ?? 0) * 100) / max}%` }} />
          </View>
        )}
        <Text variant="labelSmall" style={muted}>
          {duration(total)}
        </Text>
        <Text variant="labelSmall" style={muted}>
          {time(row.updated)}
        </Text>
      </View>
    </Pressable>
  )
}
export const s = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  pair: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  section: { marginTop: 12, minHeight: 44 },
  pad: { padding: 16, gap: 10 },
  bold: { fontWeight: '600' },
  icon: { minWidth: 48, minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  choice: { minHeight: 50, paddingHorizontal: 10, paddingVertical: 9, borderRadius: 14 },
  item: {
    paddingHorizontal: 15,
    paddingVertical: 13,
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  meter: { width: 36, height: 5, borderRadius: 3, overflow: 'hidden', flexDirection: 'row' },
  sheet: { paddingHorizontal: 14, paddingBottom: 20, gap: 10 },
  center: { textAlign: 'center', margin: 16 },
})
