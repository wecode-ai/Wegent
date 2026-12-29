import { randomUUID } from 'expo-crypto'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { Platform, ScrollView, TextInput, View } from 'react-native'
import { Text, ActivityIndicator } from 'react-native-paper'
import {
  createAsyncResource,
  subscribeIdleResource,
} from '../../../../packages/chat-core/src/async-resource'
import {
  handoffPreview,
  progressPreview,
  handoffState,
  handoffSuggestions,
} from '../../../../wework/src/features/todo/standInHandoffModel'
import { useHandoffEdit } from '../../../../wework/src/features/todo/standInHandoffSession'
import type { ReportRow } from '../../../../wework/src/features/todo/standInReportModel'
import {
  assistantConversationItem,
  findAssistantDevice,
  canReadAssistantDevice,
} from '@/domain/mobileAssistant'
import { reportIssue, readReportPreview, type ReportIssueTarget } from '@/services/assistantReport'
import type { RuntimeApi } from '@/services/runtimeApi'
import type { ConversationItem, DeviceInfo, RuntimeTaskAddress } from '@/types/runtime'
import { ErrorNotice } from '../errors/ErrorNotice'
import { GlassAction } from '../AssistantProfileForm'
import {
  s,
  copy,
  retryDraft,
  sources,
  time,
  duration,
  Status,
  useReportTheme,
} from './presentation'

export interface ReportActions {
  api: RuntimeApi
  devices: DeviceInfo[]
  onOpenIssue(target: ReportIssueTarget): void
  onOpenTask(item: ConversationItem): void
}

function Handoff({
  row,
  api,
  content,
  onSent,
}: {
  row: ReportRow
  api: RuntimeApi
  content?: { text: string; truncated: boolean }
  onSent(): void
}) {
  const { item, latest } = row
  const { draft, later, delivery, update, submit } = useHandoffEdit(item.key, latest.end)
  const { tokens, colors, muted } = useReportTheme()
  const [error, setError] = useState<unknown>()
  const { choices } = useMemo(
    () => handoffSuggestions(content?.text ?? '', content?.truncated),
    [content]
  )
  const issue = (item.task.runtimeHandle?.origin as { type?: string })?.type === 'issue_dispatch'
  const send = async () => {
    const text = submit()
    if (!text) return
    try {
      setError(undefined)
      await api.continueAssistantWork(item.address, text, latest.end, randomUUID())
    } catch (cause) {
      update({ draft: text, delivery: 'failed' })
      setError(cause)
      return
    }
    update({ delivery: 'submitted' })
    onSent()
  }
  if (delivery === 'submitted') return <Text accessibilityRole="alert">已提交，等待执行</Text>
  if (delivery === 'sending')
    return (
      <View style={s.line}>
        <ActivityIndicator />
        <Text>正在提交</Text>
      </View>
    )
  if (later)
    return (
      <View style={{ gap: 8 }}>
        <Text variant="bodySmall" style={muted}>
          保留在工作报告中，不会自动催促。
        </Text>
        <GlassAction testID="report-resume" onPress={() => update({})}>
          继续处理
        </GlassAction>
      </View>
    )
  if (draft != null)
    return (
      <View style={{ gap: 10 }}>
        <Text variant="bodySmall" style={muted}>
          {issue
            ? '发送到原事项任务，助理的回复可能公开到事项。'
            : '核对指示后发送到原任务。涉及授权时仍需单独确认。'}
        </Text>
        <TextInput
          accessibilityLabel="补充指示"
          testID="report-draft"
          multiline
          placeholder="补充指示"
          placeholderTextColor={colors.onSurfaceVariant}
          value={draft}
          onChangeText={value => update({ draft: value })}
          style={{
            color: colors.onSurface,
            backgroundColor: tokens.compactTagBg,
            borderRadius: 16,
            minHeight: 96,
            padding: 14,
            textAlignVertical: 'top',
          }}
        />
        {delivery === 'failed' && (
          <ErrorNotice
            title="未能确认提交结果，请先到原任务核对"
            error={error}
            testID="report-send-error"
          />
        )}
        <View style={[s.line, { flexWrap: 'wrap' }]}>
          <GlassAction
            testID="report-confirm"
            selected
            disabled={!draft.trim()}
            onPress={() => void send()}
          >
            确认交给助理
          </GlassAction>
          <GlassAction testID="report-cancel" onPress={() => update({})}>
            取消
          </GlassAction>
        </View>
      </View>
    )
  return (
    <View style={[s.line, { flexWrap: 'wrap' }]}>
      {choices.map((choice, i) => (
        <GlassAction
          key={choice.label}
          testID={'report-suggestion-' + i}
          onPress={() => update({ draft: choice.draft })}
        >
          {choice.label}
        </GlassAction>
      ))}
      <GlassAction
        testID="report-edit"
        onPress={() => update({ draft: choices.length ? '' : retryDraft })}
      >
        补充指示
      </GlassAction>
      <GlassAction testID="report-later" onPress={() => update({ later: true })}>
        稍后处理
      </GlassAction>
    </View>
  )
}

export function ReportDetail({
  row,
  api,
  devices,
  onOpenTask,
  onOpenIssue,
  onSent,
  onActivity,
  carried,
}: ReportActions & { row: ReportRow; onSent(): void; onActivity(): void; carried: boolean }) {
  const { item, latest } = row
  const { tokens, muted } = useReportTheme()
  const { deviceId, taskId } = item.address
  const device = findAssistantDevice(devices, deviceId)
  const offline = !canReadAssistantDevice(device) || item.workspace.available === false
  const issue = reportIssue(item)
  const inbox = (item.task.runtimeHandle?.origin as { inboxStatus?: string })?.inboxStatus
  const preview = useMemo(
    () => createAsyncResource(item.key, () => readReportPreview(api, row)),
    [api, row]
  )
  const readable = !offline && !inbox && !latest.current && latest.start != null && !row.error
  const result = useSyncExternalStore(
    readable ? preview.subscribe : subscribeIdleResource,
    preview.getSnapshot
  )
  const pending = !offline && !inbox && handoffState(item, latest.end).pending
  const delegate = latest.delegation
  const open = (address: RuntimeTaskAddress) => {
    const target = findAssistantDevice(devices, address.deviceId)
    const original = address === item.address
    const conversation = assistantConversationItem(
      address,
      original ? item.task.title : latest.target || copy.openDelegation,
      target?.name ?? address.deviceId
    )
    onOpenTask({
      ...conversation,
      projectName: original ? item.projectName : null,
      updatedAt: row.updated,
      running: original && !!item.task.running,
    })
  }
  return (
    <ScrollView
      contentContainerStyle={s.sheet}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      testID={'assistant-report-detail-' + taskId}
    >
      <View style={[s.pad, { borderRadius: 16, backgroundColor: tokens.compactTagBg }]}>
        <Text variant="titleMedium" style={s.bold}>
          {item.task.title}
        </Text>
        <Text variant="bodySmall" style={muted}>
          {[sources[row.source], item.projectName, device?.name, time(row.updated)]
            .filter(Boolean)
            .join(' · ')}
        </Text>
        {carried && (
          <Text variant="bodySmall" style={muted}>
            持续跟进 · 不计入今日统计
          </Text>
        )}
        <Status run={latest} />
        {row.error ? <ErrorNotice error={row.error} title="任务执行失败" /> : null}
        {readable &&
          (result.status === 'error' ? (
            <ErrorNotice error={result.error} title="无法读取执行结果" onRetry={preview.reload} />
          ) : !result.settled ? (
            <ActivityIndicator />
          ) : (
            <Text variant="bodyMedium" selectable numberOfLines={6}>
              {(pending
                ? handoffPreview(result.data?.text ?? '')
                : progressPreview(result.data?.text ?? '')) || copy.notReady}
            </Text>
          ))}
      </View>
      <View style={[s.pair, { flexWrap: 'wrap' }]}>
        <Text variant="titleSmall">{row.runs.length} 轮执行</Text>
        <Text style={muted}>累计 {duration(row.total)}</Text>
      </View>
      {row.runs.map((run, index) => (
        <View
          key={index}
          style={{
            gap: 5,
            borderTopColor: tokens.separator,
            borderTopWidth: 1,
            paddingVertical: 8,
          }}
        >
          <View style={[s.pair, { flexWrap: 'wrap' }]}>
            <Text variant="bodySmall" style={muted}>
              {run.start != null ? time(run.start, true) + ' – ' : ''}
              {run.current && !offline ? copy.live : time(run.end, true)}
            </Text>
            <Status run={run} />
          </View>
          <Text variant="bodySmall">
            {run.start == null
              ? copy.missing
              : run.wait == null
                ? copy.unknown + ' ' + duration(run.end - run.start)
                : copy.active +
                  ' ' +
                  duration(run.end - run.start - run.wait) +
                  (run.wait ? ' · ' + copy.wait + ' ' + duration(run.wait) : '')}
          </Text>
        </View>
      ))}
      {pending && item.task.continuable !== false && item.task.status !== 'archived' && (
        <Handoff api={api} row={row} content={result.data} onSent={onSent} />
      )}
      {offline && (
        <Text variant="bodySmall" style={muted}>
          设备不可用，暂时无法打开原任务。
        </Text>
      )}
      <View style={[s.line, { flexWrap: 'wrap' }]}>
        {issue && (
          <GlassAction testID="report-issue" onPress={() => onOpenIssue(issue)}>
            打开事项
          </GlassAction>
        )}
        {!!delegate && !inbox && (
          <GlassAction
            testID="report-delegation"
            disabled={!canReadAssistantDevice(findAssistantDevice(devices, delegate.deviceId))}
            onPress={() => open(delegate)}
          >
            {copy.openDelegation}
          </GlassAction>
        )}
        {inbox ? (
          <GlassAction testID="report-all-activity" onPress={onActivity}>
            {copy.openAll}
          </GlassAction>
        ) : (
          <GlassAction
            testID="report-original"
            disabled={offline}
            onPress={() => open(item.address)}
          >
            {latest.status === 'waiting' ? '查看并处理' : copy.open}
          </GlassAction>
        )}
      </View>
    </ScrollView>
  )
}
