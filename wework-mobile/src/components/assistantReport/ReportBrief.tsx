import Ionicons from '@expo/vector-icons/Ionicons'
import { Pressable, StyleSheet, View, useWindowDimensions } from 'react-native'
import { Text } from 'react-native-paper'
import Svg, { Circle } from 'react-native-svg'
import type { Period } from '../../../../wework/src/features/todo/standInReportModel'
import { copy, clock, duration, day, s, useReportTheme, type Report } from './presentation'

function TimeSummary({ report }: { report: Report }) {
  const { tokens, active, wait, unknown, muted } = useReportTheme()
  const { total, wait: blocked, unknown: unsplit, measured } = report
  const { width, fontScale } = useWindowDimensions()
  const narrow = width / fontScale < 315
  const size = width < 370 ? 92 : 102
  const length = 2 * Math.PI * 45
  const done = total - blocked - unsplit
  const parts = [
    { label: copy.active, amount: done, color: active },
    { label: copy.wait, amount: blocked, color: wait },
    ...(unsplit ? [{ label: copy.unknown, amount: unsplit, color: unknown }] : []),
  ]
  return (
    <View
      style={[
        styles.time,
        { borderColor: tokens.separator, flexDirection: narrow ? 'column' : 'row' },
      ]}
    >
      <View
        style={{ width: size, height: size, justifyContent: 'center', alignItems: 'center' }}
        testID="assistant-report-duration"
      >
        <Svg
          width={size}
          height={size}
          viewBox="0 0 100 100"
          style={StyleSheet.absoluteFill}
          accessible={false}
        >
          <Circle
            cx={50}
            cy={50}
            r={45}
            stroke={measured ? unknown : tokens.compactTagBg}
            strokeWidth={8}
            fill="none"
          />
          {total > 0 &&
            [done + blocked, done].map((value, i) =>
              value > 0 ? (
                <Circle
                  key={i}
                  cx={50}
                  cy={50}
                  r={45}
                  fill="none"
                  stroke={i ? active : wait}
                  strokeWidth={8}
                  strokeDasharray={[(length * value) / total, length]}
                  transform="rotate(-90 50 50)"
                />
              ) : null
            )}
        </Svg>
        <Text variant="labelSmall" maxFontSizeMultiplier={1.2} style={muted}>
          {copy.total}
        </Text>
        <Text
          variant="labelLarge"
          style={{ width: '76%', textAlign: 'center', fontVariant: ['tabular-nums'] }}
          adjustsFontSizeToFit
          numberOfLines={1}
        >
          {measured ? clock(total) : '—'}
        </Text>
      </View>
      <View style={[narrow ? { width: '100%' } : s.grow, { gap: 8 }]}>
        {parts.map(p => (
          <View key={p.label} style={[s.pair, styles.wrap]}>
            <View style={s.line}>
              <View style={{ width: 9, height: 9, borderRadius: 3, backgroundColor: p.color }} />
              <Text variant="bodySmall" style={muted}>
                {p.label}
              </Text>
            </View>
            <Text variant="labelMedium">
              {measured && (!unsplit || unsplit !== total || p.label === copy.unknown)
                ? duration(p.amount)
                : '—'}
            </Text>
          </View>
        ))}
        <View
          style={[
            s.pair,
            styles.wrap,
            {
              borderTopWidth: StyleSheet.hairlineWidth,
              borderColor: tokens.separator,
              paddingTop: 8,
            },
          ]}
        >
          <Text variant="bodySmall" style={muted}>
            {copy.avg}
          </Text>
          <Text variant="labelMedium">{measured ? duration(total / measured) : '—'}</Text>
        </View>
      </View>
    </View>
  )
}

export function ReportBrief({
  report,
  period,
  onWaiting,
  loading,
  incomplete,
}: {
  report: Report
  period: Period
  onWaiting(): void
  loading: boolean
  incomplete: boolean
}) {
  const { tokens, colors, card, muted } = useReportTheme()
  const { counts, current, completed, range } = report
  const titles = completed.map(r => '「' + r.item.task.title + '」').join('和')
  const highlights = [
    current ? '正在处理「' + current.item.task.title + '」。' : '',
    titles ? '已完成' + titles + '。' : '',
    counts.failed ? '另有 ' + counts.failed + ' 项失败或取消。' : '',
  ].join('')
  const dates =
    period === 'week'
      ? day(range.start) + ' – ' + day(range.end - 1)
      : day(range.start) + ' 周' + '日一二三四五六'[new Date(range.start).getDay()]
  return (
    <View style={[card, s.pad]} testID="assistant-report-brief">
      <View style={[s.pair, styles.wrap]}>
        <View style={s.line}>
          <Ionicons name="sparkles-outline" size={19} color={colors.onSurface} />
          <Text variant="titleMedium" style={s.bold}>
            {copy[`brief_${period}`]}
          </Text>
        </View>
        <Text variant="bodySmall" style={muted}>
          {dates}
        </Text>
      </View>
      {counts.all ? (
        <View style={{ gap: 4 }}>
          <Text variant="titleMedium" style={s.bold}>
            共处理 {counts.all} 项工作，完成 {counts.completed} 项。
          </Text>
          {!!highlights && (
            <Text variant="bodyMedium" style={muted}>
              {highlights}
            </Text>
          )}
        </View>
      ) : (
        <Text style={[muted, s.center]}>
          {loading ? copy.loading : incomplete ? '暂无可统计的记录' : copy.none}
        </Text>
      )}
      {counts.waiting > 0 && (
        <Pressable
          accessibilityRole="button"
          onPress={onWaiting}
          style={[s.line, s.choice, { backgroundColor: tokens.accentTint }]}
          testID="assistant-report-waiting"
        >
          <Ionicons name="alert-circle-outline" size={19} color={tokens.accentInk} />
          <Text variant="titleSmall" style={[s.grow, { color: tokens.accentInk }]}>
            {counts.waiting} 项工作需要你处理
          </Text>
          <Ionicons name="chevron-forward" size={17} color={tokens.accentInk} />
        </Pressable>
      )}
      {!!counts.all && <TimeSummary report={report} />}
    </View>
  )
}
const styles = StyleSheet.create({
  time: {
    gap: 18,
    alignItems: 'center',
    marginTop: 4,
    paddingTop: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  wrap: { flexWrap: 'wrap', rowGap: 2 },
})
