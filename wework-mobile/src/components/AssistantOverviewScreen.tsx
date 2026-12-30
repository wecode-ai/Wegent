import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useState } from 'react'
import { ScrollView, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import { findAssistantDevice, type MobileAssistant } from '@/domain/mobileAssistant'
import { allWorkspaces } from '@/domain/work'
import type { MobileRuntimeState } from '@/hooks/useMobileRuntime'
import { AssistantAvatar, GlassAction } from './AssistantProfileForm'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton, WorkbenchGlassDock } from './WorkbenchGlassControls'

interface Activity {
  id: string
  title: string
  complete: boolean
  status: string
  updatedAt: number
}

async function readActivity(
  runtime: MobileRuntimeState,
  assistant: MobileAssistant,
  deviceName: string
) {
  const work = await runtime.api.assistantRuntimeWork(assistant.deviceId, deviceName)
  const items: Activity[] = []
  for (const workspace of allWorkspaces(work)) {
    for (const task of workspace.tasks) {
      const origin = task.runtimeHandle?.origin as Record<string, unknown> | undefined
      if (
        origin?.initiatedBy !== 'stand_in' ||
        (origin.standInId ?? '@primary') !== assistant.id ||
        origin.userId !== assistant.ownerId ||
        workspace.deviceId !== assistant.deviceId ||
        !origin.cloudProjectId ||
        !origin.loopItemId
      )
        continue
      const status = task.status ?? ''
      const complete = ['completed', 'succeeded', 'archived', 'failed', 'cancelled'].includes(
        status
      )
      items.push({
        id: task.taskId,
        title: task.title,
        complete,
        status:
          status === 'failed'
            ? '失败'
            : status === 'cancelled'
              ? '已取消'
              : complete
                ? '已完成'
                : '处理中',
        updatedAt: new Date(task.updatedAt ?? 0).getTime() || 0,
      })
    }
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

export function AssistantOverviewScreen({
  assistant,
  avatar,
  runtime,
  top,
  bottom,
  onBack,
  onSettings,
}: {
  assistant: MobileAssistant
  avatar: number
  runtime: MobileRuntimeState
  top: number
  bottom: number
  onBack(): void
  onSettings(): void
}) {
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const device = findAssistantDevice(runtime.devices, assistant.deviceId)
  const [activities, setActivities] = useState<Activity[] | null>(null)
  const [failure, setFailure] = useState<unknown>(null)
  const [revision, retry] = useState(0)
  const [filter, setFilter] = useState<'all' | 'running' | 'completed'>('all')
  useEffect(() => {
    if (!assistant.deviceId) return
    let active = true
    void readActivity(runtime, assistant, device?.name ?? '').then(
      value => {
        if (active) {
          setFailure(null)
          setActivities(value)
        }
      },
      error => {
        if (active) setFailure(error)
      }
    )
    return () => {
      active = false
    }
  }, [runtime.api, assistant, device?.name, revision])
  const rows = activities?.filter(
    activity =>
      filter === 'all' || (filter === 'completed' ? activity.complete : !activity.complete)
  )

  return (
    <View
      style={[styles.page, { paddingTop: top, backgroundColor: tokens.canvasMist }]}
      testID="assistant-overview"
    >
      <View style={styles.header}>
        <WorkbenchGlassButton label="返回会话" onPress={onBack} testID="assistant-overview-back">
          <Ionicons name="chevron-back" size={25} color={colors.onBackground} />
        </WorkbenchGlassButton>
        <Text variant="titleLarge">助理概览</Text>
        <View style={styles.spacer} />
      </View>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottom }]}>
        <View style={styles.hero}>
          <AssistantAvatar index={avatar} size={88} />
          <Text variant="headlineSmall">{assistant.name}</Text>
          <Text style={{ color: colors.onSurfaceVariant }}>
            {assistant.settings
              ? assistant.settings.enabled
                ? '已开启接收工作'
                : '已暂停接收工作'
              : '未读取到接收状态'}
          </Text>
        </View>
        <View
          style={[
            styles.group,
            { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
          ]}
        >
          <Text variant="titleMedium">设备</Text>
          <Text>{device?.name ?? '未绑定或不可用'}</Text>
          {device && (
            <Text style={{ color: colors.onSurfaceVariant }}>
              {device.status === 'offline' ? '离线' : '在线'}
            </Text>
          )}
        </View>
        <WorkbenchGlassDock
          label="管理助理"
          placeholder="管理助理"
          onPress={onSettings}
          testID="assistant-overview-settings"
          leading={<Ionicons name="settings-outline" size={23} color={colors.onBackground} />}
        />
        <Text variant="titleMedium">近期活动</Text>
        <View style={styles.filters}>
          {(
            [
              ['all', '全部'],
              ['running', '处理中'],
              ['completed', '已完成'],
            ] as const
          ).map(([value, label]) => (
            <GlassAction
              key={value}
              onPress={() => setFilter(value)}
              selected={filter === value}
              testID={`assistant-activity-${value}`}
            >
              {label}
            </GlassAction>
          ))}
        </View>
        {failure != null && (
          <ErrorNotice
            error={failure}
            title="无法读取近期活动"
            onRetry={() => retry(value => value + 1)}
          />
        )}
        {assistant.deviceId && !activities && !failure && <ActivityIndicator />}
        {rows?.length === 0 && <Text style={{ color: colors.onSurfaceVariant }}>暂无处理记录</Text>}
        {rows?.map(activity => (
          <View
            key={activity.id}
            style={[
              styles.group,
              { backgroundColor: tokens.cardSurface, borderColor: tokens.cardBorder },
            ]}
          >
            <Text>{activity.title}</Text>
            <Text style={{ color: colors.onSurfaceVariant }}>{activity.status}</Text>
          </View>
        ))}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
  },
  spacer: { width: 44 },
  content: { padding: 22, gap: 14 },
  hero: { alignItems: 'center', gap: 10, paddingVertical: 12 },
  group: { borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, padding: 16, gap: 5 },
  filters: { flexDirection: 'row', gap: 10 },
})
