import Ionicons from '@expo/vector-icons/Ionicons'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, View } from 'react-native'
import { ActivityIndicator, Text, useTheme } from 'react-native-paper'
import { mobileTokens } from '@/mobileTokens'
import {
  assistantDeviceWritable,
  canReadAssistantDevice,
  findAssistantDevice,
  type MobileAssistant,
} from '@/domain/mobileAssistant'
import {
  loadAssistantWorkOverview,
  type AssistantProposalRow,
  type AssistantWorkRow,
  type AssistantWorkState,
} from '@/services/assistantWorkOverview'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { ConversationItem, DeviceInfo } from '@/types/runtime'
import { AssistantAvatar } from './AssistantProfileForm'
import { ErrorNotice } from './errors/ErrorNotice'
import { WorkbenchGlassButton } from './WorkbenchGlassControls'

const states = { waiting: '待决', running: '推进中', completed: '已完成', idle: '暂无活跃执行' }
const counters = ['waiting', 'running', 'completed'] as const

interface Props {
  api: RuntimeApi
  assistants: MobileAssistant[]
  devices: DeviceInfo[]
  ready: boolean
  failure?: unknown
  top: number
  bottom: number
  avatarOf(assistant: MobileAssistant): number
  onBack(): void
  onOpenTask(item: ConversationItem): void
  onManage(assistant: MobileAssistant): void
  onRefresh(): void
}

export function AssistantWorkOverviewScreen(props: Props) {
  const { api, assistants, devices, ready, avatarOf, onOpenTask, onManage } = props
  const { colors, dark } = useTheme()
  const tokens = mobileTokens(dark)
  const [snapshot, setSnapshot] = useState<Awaited<ReturnType<typeof loadAssistantWorkOverview>>>()
  const [filter, setFilter] = useState<AssistantWorkState>()
  const [expanded, setExpanded] = useState<string>()
  const [selected, setSelected] = useState<AssistantProposalRow>()
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [error, setError] = useState<unknown>()
  const refresh = props.onRefresh

  useEffect(() => {
    if (!ready) return
    let current = true
    void loadAssistantWorkOverview(api, assistants, devices).then(result => {
      if (current) setSnapshot(result)
    })
    return () => {
      current = false
    }
  }, [api, assistants, devices, ready])

  const failure = assistants.length === 0 ? props.failure : undefined
  const rows = snapshot?.rows ?? []
  const proposals = snapshot?.proposals ?? []
  const counts = { waiting: proposals.length, running: 0, completed: 0, idle: 0 }
  const teamStates = new Map<MobileAssistant, 'waiting' | 'running'>()
  for (const { assistant } of proposals) teamStates.set(assistant, 'waiting')
  for (const { assistant, state } of rows) {
    counts[state] += 1
    if (state === 'waiting' || (state === 'running' && !teamStates.has(assistant)))
      teamStates.set(assistant, state)
  }
  const closeProposal = () => {
    if (savingRef.current) return
    setSelected(undefined)
    setError(undefined)
  }
  const resolve = async (accept: boolean) => {
    if (!selected || savingRef.current || !canResolve) return
    const { assistant, proposal } = selected
    if (
      accept &&
      (proposal.settings.primary?.enabled === false ||
        (assistant.id === '@primary' && assistant.settings && !proposal.settings.primary))
    ) {
      setError(new Error('默认助理始终保留，不能删除或暂停'))
      return
    }
    setError(undefined)
    savingRef.current = true
    setSaving(true)
    try {
      await api.resolveAssistantProposal(assistant.ownerId, assistant.deviceId, proposal.id, accept)
      setSnapshot(
        value =>
          value && {
            ...value,
            proposals: value.proposals.filter(row => row.key !== selected.key),
          }
      )
      setSelected(undefined)
      refresh()
    } catch (cause) {
      setError(cause)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const renderTask = ({ key, state, item, assistant }: AssistantWorkRow, section = 'task') => (
    <OverviewRow
      key={key}
      title={item.title}
      subtitle={[states[state], item.projectName ?? assistant.name].join(' · ')}
      onPress={() => onOpenTask(item)}
      testID={`assistant-work-${section}-${key}`}
    />
  )
  const waiting = rows.filter(row => row.state === 'waiting')
  const progress = rows.filter(row => row.state !== 'waiting' && (!filter || row.state === filter))
  const decisionCount = proposals.length + waiting.length
  const decisionRows = [
    ...proposals.map(row => (
      <OverviewRow
        key={row.key}
        title={row.proposal.summary}
        subtitle={`配置提案 · ${row.assistant.name}`}
        onPress={() => setSelected(row)}
        testID={`assistant-work-proposal-${row.proposal.id}`}
      />
    )),
    ...waiting.map(row => renderTask(row)),
  ]
  const group = {
    backgroundColor: tokens.cardSurface,
    borderColor: tokens.cardBorder,
    borderWidth: StyleSheet.hairlineWidth,
  }
  const current = rows.find(row => row.state === 'running')
  const isPartial = Boolean(
    snapshot &&
    (snapshot.incomplete.size ||
      assistants.some(
        assistant => !canReadAssistantDevice(findAssistantDevice(devices, assistant.deviceId))
      ))
  )
  const canResolve =
    selected && assistantDeviceWritable(findAssistantDevice(devices, selected.assistant.deviceId))
  const proposed =
    selected &&
    (selected.assistant.id === '@primary'
      ? selected.proposal.settings.primary
      : selected.proposal.settings.roles.find(role => role.id === selected.assistant.id))

  return (
    <View
      style={[styles.page, { paddingTop: props.top, backgroundColor: tokens.canvasMist }]}
      testID="assistant-work-overview"
    >
      <View style={styles.header}>
        <WorkbenchGlassButton label="返回助理" onPress={props.onBack} testID="assistant-work-back">
          <Ionicons name="chevron-back" size={25} color={colors.onSurface} />
        </WorkbenchGlassButton>
        <Text variant="titleLarge">工作概览</Text>
        <WorkbenchGlassButton
          label="刷新工作概览"
          onPress={refresh}
          testID="assistant-work-refresh"
        >
          <Ionicons name="refresh-outline" size={22} color={colors.onSurface} />
        </WorkbenchGlassButton>
      </View>
      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: props.bottom }]}>
        {failure != null && (
          <ErrorNotice error={failure} title="无法读取助理列表" onRetry={refresh} />
        )}
        {!snapshot && !failure && <ActivityIndicator />}
        <View style={[styles.summary, group]}>
          <Text variant="titleMedium">当前工作</Text>
          {isPartial && (
            <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }}>
              仅统计可用来源
            </Text>
          )}
          {current ? renderTask(current, 'current') : snapshot && <Text>暂无活跃执行</Text>}
          <View style={styles.counters}>
            {counters.map(state => (
              <Pressable
                key={state}
                style={[
                  styles.counter,
                  filter === state && { backgroundColor: tokens.compactTagBg },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: filter === state }}
                onPress={() => setFilter(previous => (previous === state ? undefined : state))}
                testID={`assistant-work-filter-${state}`}
              >
                <Text
                  variant="headlineSmall"
                  style={{
                    color:
                      state === 'waiting' && counts.waiting
                        ? colors.error
                        : state === 'running' && counts.running
                          ? colors.primary
                          : colors.onSurface,
                  }}
                >
                  {snapshot ? counts[state] : '—'}
                </Text>
                <Text variant="labelMedium">{states[state]}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        {(!filter || filter === 'waiting') && (
          <View style={styles.section}>
            <SectionHeading
              title="待你决定"
              expand={
                decisionCount > 2
                  ? () => setExpanded(expanded === 'waiting' ? undefined : 'waiting')
                  : undefined
              }
              expanded={expanded === 'waiting'}
              testID="assistant-work-all-decisions"
            />
            <View style={[styles.rows, group]}>
              {decisionRows.slice(0, expanded === 'waiting' ? undefined : 2)}
            </View>
            {snapshot && !decisionCount && <Text>目前没有需要你决定的事项</Text>}
          </View>
        )}

        <View style={styles.section}>
          <SectionHeading title="助理状态" />
          <View style={[styles.rows, group]}>
            {assistants.map(assistant => {
              const key = JSON.stringify([assistant.ownerId, assistant.deviceId, assistant.id])
              const state = teamStates.get(assistant)
              const device = findAssistantDevice(devices, assistant.deviceId)
              const status = !canReadAssistantDevice(device)
                ? device?.status === 'offline'
                  ? '设备离线'
                  : '设备不可用'
                : assistant.settings?.enabled === false
                  ? '已暂停'
                  : state
                    ? states[state]
                    : snapshot?.incomplete.has(assistant)
                      ? '工作未完全同步'
                      : snapshot && assistant.settings
                        ? '待命'
                        : '状态尚未确认'
              return (
                <OverviewRow
                  key={key}
                  title={assistant.name}
                  subtitle={[status, device?.name].filter(Boolean).join(' · ')}
                  leading={<AssistantAvatar index={avatarOf(assistant)} size={38} />}
                  onPress={() => onManage(assistant)}
                  testID={`assistant-work-manage-${key}`}
                />
              )
            })}
          </View>
          {ready && !assistants.length && !failure && <Text>暂无助理</Text>}
        </View>

        {filter !== 'waiting' && (
          <View style={styles.section}>
            <SectionHeading
              title={filter ? states[filter] : '最近进展'}
              expand={
                progress.length > 4
                  ? () => setExpanded(expanded === 'progress' ? undefined : 'progress')
                  : undefined
              }
              expanded={expanded === 'progress'}
              testID="assistant-work-all-progress"
            />
            <View style={[styles.rows, group]}>
              {progress
                .slice(0, expanded === 'progress' ? undefined : 4)
                .map(row => renderTask(row))}
            </View>
            {snapshot && !progress.length && (
              <Text>暂无{filter ? states[filter] + '的工作' : '助理工作进展'}</Text>
            )}
          </View>
        )}
      </ScrollView>
      {selected && (
        <Modal
          visible
          animationType="slide"
          presentationStyle="pageSheet"
          onRequestClose={closeProposal}
          allowSwipeDismissal={!saving}
        >
          <View style={[styles.page, { backgroundColor: colors.background }]}>
            <View style={styles.header}>
              <WorkbenchGlassButton
                label="关闭提案"
                onPress={closeProposal}
                disabled={saving}
                testID="assistant-work-close-proposal"
              >
                <Ionicons name="close" size={24} color={colors.onSurface} />
              </WorkbenchGlassButton>
              <Text variant="titleLarge">配置提案</Text>
              <View style={styles.spacer} />
            </View>
            <ScrollView contentContainerStyle={[styles.content, { paddingBottom: props.bottom }]}>
              <Text variant="titleMedium">{selected.assistant.name}</Text>
              <Text>{selected.proposal.summary}</Text>
              {proposed && (
                <View style={[styles.summary, group]}>
                  <Text variant="titleMedium">提案中的配置</Text>
                  <Text>{proposed.enabled ? '接收工作' : '暂停接收工作'}</Text>
                  <Text>助理职责 · {proposed.prompt || '未设置'}</Text>
                  {proposed.preferences && <Text>私人偏好 · {proposed.preferences}</Text>}
                  <Text>工作区 · {proposed.workspace?.projectKey ?? '执行器默认'}</Text>
                  <Text>模型 · {proposed.model?.model_id ?? '执行器默认'}</Text>
                  {proposed.collaboration && (
                    <Text>接收项目事项 · {proposed.collaboration.enabled ? '开启' : '关闭'}</Text>
                  )}
                  {proposed.taskPermissions && (
                    <Text>处理权限 · {proposed.taskPermissions.permissionMode}</Text>
                  )}
                  {proposed.connections?.map((connection, index) => (
                    <Text key={index}>{connection.providerId}</Text>
                  ))}
                </View>
              )}
              {selected.proposal.training && (
                <View style={[styles.summary, group]}>
                  <Text variant="titleMedium">现有行为</Text>
                  <Text>{selected.proposal.training.before}</Text>
                  <Text variant="titleMedium">拟议行为</Text>
                  <Text>{selected.proposal.training.after}</Text>
                  {selected.proposal.training.evaluation.map(entry => (
                    <Text key={entry.caseId}>{entry.confirmationReason ?? entry.reason}</Text>
                  ))}
                </View>
              )}
              {canResolve ? (
                <View style={[styles.rows, group]}>
                  <OverviewRow
                    title="接受提案"
                    onPress={() => void resolve(true)}
                    disabled={saving}
                    testID="assistant-work-accept-proposal"
                  />
                  <OverviewRow
                    title="拒绝提案"
                    onPress={() => void resolve(false)}
                    disabled={saving}
                    testID="assistant-work-reject-proposal"
                  />
                </View>
              ) : (
                <Text>请在助理所属设备上处理此提案。</Text>
              )}
              {saving && <ActivityIndicator />}
              {error != null && <ErrorNotice error={error} title="无法处理配置提案" />}
            </ScrollView>
          </View>
        </Modal>
      )}
    </View>
  )
}

function SectionHeading({
  title,
  expand,
  expanded,
  testID,
}: {
  title: string
  expand?: () => void
  expanded?: boolean
  testID?: string
}) {
  const { colors } = useTheme()
  return (
    <View style={styles.sectionHeading}>
      <Text variant="titleMedium">{title}</Text>
      {expand && (
        <Pressable
          onPress={expand}
          testID={testID}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          style={styles.textButton}
        >
          <Text style={{ color: colors.primary }}>{expanded ? '收起' : '查看全部'}</Text>
        </Pressable>
      )}
    </View>
  )
}

function OverviewRow({
  title,
  subtitle,
  leading,
  onPress,
  testID,
  disabled,
}: {
  title: string
  subtitle?: string
  leading?: ReactNode
  onPress: () => void
  testID: string
  disabled?: boolean
}) {
  const { colors } = useTheme()
  return (
    <Pressable
      style={styles.row}
      onPress={onPress}
      testID={testID}
      accessibilityRole="button"
      disabled={disabled}
      accessibilityState={{ disabled }}
    >
      {leading}
      <View style={styles.rowBody}>
        <Text variant="bodyLarge" numberOfLines={2}>
          {title}
        </Text>
        {subtitle && (
          <Text variant="bodySmall" style={{ color: colors.onSurfaceVariant }} numberOfLines={1}>
            {subtitle}
          </Text>
        )}
      </View>
      <Ionicons name="chevron-forward" size={16} color={colors.onSurfaceVariant} />
    </Pressable>
  )
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 6,
  },
  spacer: { width: 44 },
  content: { gap: 20, paddingHorizontal: 16, paddingTop: 12 },
  summary: { borderRadius: 24, padding: 16, gap: 12 },
  counters: { flexDirection: 'row', gap: 8 },
  counter: {
    flex: 1,
    minHeight: 60,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 16,
  },
  section: { gap: 6 },
  sectionHeading: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    minHeight: 44,
  },
  textButton: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 8 },
  rows: { borderRadius: 22, overflow: 'hidden' },
  row: {
    minHeight: 58,
    paddingHorizontal: 14,
    paddingVertical: 10,
    gap: 12,
    flexDirection: 'row',
    alignItems: 'center',
  },
  rowBody: { flex: 1, gap: 3 },
})
