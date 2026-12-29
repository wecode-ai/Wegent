import Ionicons from '@expo/vector-icons/Ionicons'
import { useMemo, useState } from 'react'
import { Pressable, ScrollView, View, useWindowDimensions } from 'react-native'
import { Text } from 'react-native-paper'
import {
  type Period,
  type SourceFilter,
  reportSources,
  reportFilters,
  type ReportFilter,
} from '../../../../wework/src/features/todo/standInReportModel'
import {
  indexAssistantDevices,
  findAssistantDevice,
  canReadAssistantDevice,
} from '@/domain/mobileAssistant'
import { AssistantAvatar, GlassAction } from '../AssistantProfileForm'
import { useAssistantSession, assistantKey } from '../AssistantSession'
import { s, sources, sorts, periods, copy, type Report, useReportTheme } from './presentation'
import type { ReportProps } from './useReport'

export function ReportContext({
  assistant,
  devices,
  period,
  onPeriod,
  onChoose,
}: Pick<ReportProps, 'assistant' | 'devices'> & {
  period: Period
  onPeriod(p: Period): void
  onChoose(): void
}) {
  const { avatarOf } = useAssistantSession()
  const { width, fontScale } = useWindowDimensions()
  const { tokens, muted, colors } = useReportTheme()
  const device = findAssistantDevice(devices, assistant.deviceId)
  const narrow = width / fontScale < 345
  return (
    <View
      style={[
        s.pair,
        { paddingHorizontal: 16, paddingTop: 4, paddingBottom: 13 },
        narrow && { flexDirection: 'column', alignItems: 'stretch' },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={'切换助理，当前为' + assistant.name}
        testID="assistant-report-switch"
        onPress={onChoose}
        style={[s.line, !narrow && s.grow, { minHeight: 48 }]}
      >
        <AssistantAvatar index={avatarOf(assistant)} size={40} />
        <View style={s.grow}>
          <View style={s.line}>
            <Text variant="titleSmall" numberOfLines={1} style={{ flexShrink: 1 }}>
              {assistant.name}
            </Text>
            <Ionicons name="chevron-down" size={14} color={colors.onSurface} />
          </View>
          <View style={[s.line, { gap: 4 }]}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 4,
                backgroundColor: canReadAssistantDevice(device)
                  ? tokens.onlineDot
                  : tokens.offlineDot,
              }}
            />
            <Text variant="labelSmall" numberOfLines={1} style={[s.grow, muted]}>
              {device?.name || '设备不可用'}
            </Text>
          </View>
        </View>
      </Pressable>
      <View
        style={[
          s.line,
          {
            borderRadius: 25,
            paddingHorizontal: 3,
            backgroundColor: tokens.inactivePillBg,
            gap: 0,
          },
        ]}
      >
        {periods.map(p => (
          <Pressable
            key={p}
            testID={'assistant-report-' + p}
            accessibilityRole="button"
            accessibilityState={{ selected: period === p }}
            onPress={() => onPeriod(p)}
            style={[s.icon, narrow && s.grow]}
          >
            <View
              style={{
                borderRadius: 22,
                paddingVertical: 8,
                paddingHorizontal: 10,
                backgroundColor: period === p ? tokens.cardSurface : undefined,
              }}
            >
              <Text variant="labelMedium" style={period === p ? s.bold : muted}>
                {copy[p]}
              </Text>
            </View>
          </Pressable>
        ))}
      </View>
    </View>
  )
}

export function AssistantPicker({
  assistant,
  devices,
  onSwitch,
}: Pick<ReportProps, 'assistant' | 'devices' | 'onSwitch'>) {
  const { directory, avatarOf } = useAssistantSession()
  const byId = useMemo(() => indexAssistantDevices(devices), [devices])
  const { colors, tokens, muted } = useReportTheme()
  return (
    <ScrollView contentContainerStyle={s.sheet}>
      {directory.assistants.map(a => {
        const selected = assistantKey(a) === assistantKey(assistant)
        const device = byId.get(a.deviceId)
        return (
          <Pressable
            key={assistantKey(a)}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            testID={'report-person-' + a.deviceId + '-' + a.id}
            onPress={() => onSwitch(a)}
            style={[s.line, s.choice, selected && { backgroundColor: tokens.compactTagBg }]}
          >
            <AssistantAvatar index={avatarOf(a)} size={40} />
            <View style={s.grow}>
              <Text variant="titleSmall">{a.name}</Text>
              <Text variant="bodySmall" style={muted}>
                {[
                  a.id === '@primary' ? '默认助理' : '',
                  device?.name,
                  !canReadAssistantDevice(device) ? '设备不可用' : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
            {selected && <Ionicons name="checkmark" size={20} color={colors.onSurface} />}
          </Pressable>
        )
      })}
    </ScrollView>
  )
}

export function StatusFilters({
  counts,
  filter,
  onFilter,
}: {
  counts: Report['counts']
  filter: ReportFilter
  onFilter(value: ReportFilter): void
}) {
  const { colors, muted, card } = useReportTheme()
  return (
    <View
      style={[
        s.line,
        card,
        { gap: 0, borderBottomLeftRadius: 0, borderBottomRightRadius: 0, borderBottomWidth: 0 },
      ]}
    >
      {reportFilters.map(key => {
        const selected = filter === key
        return (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onFilter(key)}
            testID={'assistant-report-filter-' + key}
            style={[s.icon, s.grow, { minHeight: 66, paddingTop: 7 }]}
          >
            <Text variant="titleMedium" style={[s.bold, !selected && muted]}>
              {counts[key]}
            </Text>
            <Text variant="labelSmall" style={[{ textAlign: 'center' }, selected ? s.bold : muted]}>
              {key === 'failed' ? copy.exceptions : copy[key]}
            </Text>
            <View
              style={{
                marginTop: 6,
                borderRadius: 4,
                width: 28,
                height: 3,
                backgroundColor: selected ? colors.onSurface : undefined,
              }}
            />
          </Pressable>
        )
      })}
    </View>
  )
}

export function ReportOptions({
  report,
  sort,
  source,
  apply,
}: {
  report: Report
  sort: number
  source: SourceFilter
  apply(sort: number, source: SourceFilter): void
}) {
  const { tokens, colors, muted } = useReportTheme()
  const [nextOrder, order] = useState(sort)
  const [nextSource, choose] = useState(source)
  const choices: SourceFilter[] = ['all', ...reportSources]
  return (
    <ScrollView contentContainerStyle={s.sheet}>
      <Text variant="titleSmall">排序方式</Text>
      <View style={[s.line, { flexWrap: 'wrap' }]}>
        {sorts.map((label, i) => (
          <Pressable
            key={i}
            accessibilityRole="button"
            accessibilityState={{ selected: i === nextOrder }}
            testID={'report-sort-' + i}
            onPress={() => order(i)}
            style={[
              s.icon,
              {
                borderRadius: 14,
                backgroundColor: i === nextOrder ? tokens.primaryFill : tokens.compactTagBg,
                width: '48%',
                padding: 6,
              },
            ]}
          >
            <Text
              variant="labelMedium"
              style={{ color: i === nextOrder ? tokens.primaryInk : colors.onSurface }}
            >
              {label}
            </Text>
          </Pressable>
        ))}
      </View>
      <Text variant="titleSmall">工作来源</Text>
      <View style={{ backgroundColor: tokens.compactTagBg, borderRadius: 16 }}>
        {choices.map(key => {
          const count = key === 'all' ? report.counts.all : report.sourceCounts.get(key)!.all
          if (key === 'other' && !count && nextSource !== key) return null
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected: key === nextSource }}
              testID={'report-source-' + key}
              onPress={() => choose(key)}
              style={[s.line, s.choice]}
            >
              <Text style={s.grow}>{sources[key]}</Text>
              <Text style={muted}>{count}</Text>
              {nextSource === key && (
                <Ionicons name="checkmark" size={18} color={colors.onSurface} />
              )}
            </Pressable>
          )
        })}
      </View>
      <View style={s.line}>
        <GlassAction
          testID="report-options-reset"
          onPress={() => {
            order(0)
            choose('all')
          }}
        >
          重置
        </GlassAction>
        <View style={s.grow}>
          <GlassAction
            selected
            testID="report-options-apply"
            onPress={() => apply(nextOrder, nextSource)}
          >
            确定
          </GlassAction>
        </View>
      </View>
    </ScrollView>
  )
}
