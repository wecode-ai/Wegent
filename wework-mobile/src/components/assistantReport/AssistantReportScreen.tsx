import Ionicons from '@expo/vector-icons/Ionicons'
import { useDeferredValue, useMemo, useRef, useState } from 'react'
import { FlatList, Keyboard, Platform, Pressable, TextInput, View } from 'react-native'
import { Text, ActivityIndicator } from 'react-native-paper'
import {
  assistantConversationItem,
  canReadAssistantDevice,
  indexAssistantDevices,
} from '@/domain/mobileAssistant'
import type { ReportSnapshot } from '@/services/assistantReport'
import {
  groupReportRows,
  activityOutcome,
  reportTaskStatus,
  type SourceFilter,
  type ReportFilter,
  type Period,
  type ReportRow,
} from '../../../../wework/src/features/todo/standInReportModel'
import { standInState } from '../../../../wework/src/features/notifications/standInTaskState'
import {
  HandoffContext,
  type createHandoffSession,
} from '../../../../wework/src/features/todo/standInHandoffSession'
import { WorkbenchGlassButton } from '../WorkbenchGlassControls'
import { ChoiceSheet } from '../ChoiceSheet'
import { ErrorNotice } from '../errors/ErrorNotice'
import { assistantKey } from '../AssistantSession'
import { useReport, type ReportProps } from './useReport'
import { ReportBrief } from './ReportBrief'
import { ReportDetail } from './ReportDetail'
import { ReportContext, ReportOptions, AssistantPicker, StatusFilters } from './ReportControls'
import {
  copy,
  s,
  sources,
  sorts,
  orderedRows,
  useReportTheme,
  WorkRow,
  statusText,
  time,
} from './presentation'

const sheetTitles = {
  assistant: '切换助理',
  options: '筛选与排序',
  activity: copy.openAll,
  detail: '工作详情',
  carry: copy.carry,
}
type Sheet = keyof typeof sheetTitles
const keyOf = (row: ReportRow) => row.item.key

export default function AssistantReportScreen(
  props: ReportProps & { handoffs: ReturnType<typeof createHandoffSession> }
) {
  const cache = useMemo(() => new Map<string, ReportSnapshot>(), [props.api])
  const scope = assistantKey(props.assistant)
  const { handoffs } = props
  const session = useMemo(
    () => (key: string, end: number) => handoffs(scope + '\0' + key, end),
    [handoffs, scope]
  )
  return (
    <HandoffContext.Provider value={session}>
      <Report key={scope} {...props} cache={cache} />
    </HandoffContext.Provider>
  )
}

function Report(props: ReportProps & { cache: Map<string, ReportSnapshot> }) {
  const { assistant, devices, api, top, bottom, onBack, onOpenTask, onOpenIssue } = props
  const { colors, tokens, muted, card } = useReportTheme()
  const [period, setPeriod] = useState<Period>('today')
  const [source, setSource] = useState<SourceFilter>('all')
  const [filter, setFilter] = useState<ReportFilter>('all')
  const [sort, setSort] = useState(0)
  const [query, setQuery] = useState<string>()
  const [sheet, setSheet] = useState<Sheet>()
  const [selected, select] = useState<ReportRow>()
  const list = useRef<FlatList<ReportRow>>(null)
  const aboveTable = useRef(0)
  const { report, items, offline, refresh, history, loading, failure, hasSnapshot } = useReport(
    props,
    period,
    props.cache
  )
  const ordered = useMemo(() => orderedRows(report.rows, sort), [report.rows, sort])
  const search = useDeferredValue(query ?? '')
  const groups = useMemo(() => groupReportRows(ordered, filter, search), [ordered, filter, search])
  const rows = groups.get(source) ?? []
  const counts = source === 'all' ? report.counts : report.sourceCounts.get(source)!
  const showTable = !!report.rows.length
  const incomplete = !!failure || history.failed || report.missingHistory
  const dismiss = () => {
    setSheet(undefined)
    select(undefined)
  }
  const toTable = () =>
    list.current?.scrollToOffset({ offset: aboveTable.current, animated: false })
  const changePeriod = (p: Period) => {
    if (p === period) return
    setPeriod(p)
    setQuery(undefined)
    setSort(0)
    setFilter('all')
    list.current?.scrollToOffset({ offset: 0, animated: false })
  }
  const clear = () => {
    setQuery(undefined)
    setSource('all')
    setFilter('all')
    setSort(0)
  }
  const pending = () => {
    setSource('all')
    setFilter('waiting')
    setQuery(undefined)
    toTable()
  }
  const open = (row: ReportRow) => {
    Keyboard.dismiss()
    select(row)
    setSheet('detail')
  }
  const activity = () => {
    Keyboard.dismiss()
    setSheet('activity')
  }
  const carry = report.carried
  const byId = useMemo(() => indexAssistantDevices(devices), [devices])
  const device = byId.get(assistant.deviceId)
  const activityItems = sheet === 'activity' ? items : emptyItems
  const header = (
    <View>
      <View
        onLayout={event => {
          aboveTable.current = event.nativeEvent.layout.height
        }}
        style={{ gap: 12 }}
      >
        {offline && (
          <Text accessibilityRole="alert" style={muted}>
            {hasSnapshot && device?.status === 'offline'
              ? copy.offline
              : device?.status === 'offline'
                ? '执行设备离线，暂无上次记录。'
                : '执行设备不可用，请检查助理设置。'}
          </Text>
        )}
        {!offline && failure != null && (
          <ErrorNotice
            testID="report-read-error"
            title={hasSnapshot ? copy.source : '无法读取工作报告'}
            error={failure}
            onRetry={refresh}
          />
        )}
        {loading && (
          <View style={s.line}>
            <ActivityIndicator />
            <Text style={muted}>{copy.loading}</Text>
          </View>
        )}
        {hasSnapshot && (
          <>
            {history.failed && !loading && (
              <ErrorNotice
                testID="report-history-error"
                retryTestID="report-history-retry"
                title="无法读取历史执行记录，统计可能不完整"
                error={history.error}
                onRetry={history.retry}
              />
            )}
            {report.missingHistory && !history.failed && !failure && !loading && (
              <View style={s.pair}>
                <Text style={[s.grow, muted]}>{copy.source}</Text>
                {!offline && (
                  <Pressable
                    accessibilityRole="button"
                    testID="report-history-retry"
                    style={s.icon}
                    onPress={() => void history.retry()}
                  >
                    <Text style={{ color: tokens.accentInk }}>{copy.retry}</Text>
                  </Pressable>
                )}
              </View>
            )}
            <ReportBrief
              report={report}
              period={period}
              onWaiting={pending}
              loading={loading}
              incomplete={incomplete}
            />
            {carry.length > 0 && (
              <Pressable
                accessibilityRole="button"
                style={[s.pair, s.choice, card]}
                testID="assistant-report-carry"
                onPress={() => (carry.length === 1 ? open(carry[0]) : setSheet('carry'))}
              >
                <Text variant="titleSmall">
                  {copy.carry} {carry.length}
                </Text>
                <Text variant="bodySmall" numberOfLines={1} style={[s.grow, muted]}>
                  {carry[0].item.task.title}
                </Text>
                <Text variant="labelSmall" style={muted}>
                  {dayHint(carry[0].updated)}
                </Text>
                <Ionicons name="chevron-forward" color={colors.onSurfaceVariant} size={16} />
              </Pressable>
            )}
          </>
        )}
      </View>
      {showTable && (
        <>
          <View style={[s.pair, s.section]}>
            <Text variant="titleMedium" style={s.bold}>
              {copy.details}
            </Text>
            <View style={s.line}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={query == null ? copy.search : '关闭搜索'}
                testID="assistant-report-search"
                style={s.icon}
                onPress={() => {
                  setQuery(query == null ? '' : undefined)
                  toTable()
                }}
              >
                <Ionicons
                  name={query == null ? 'search' : 'close'}
                  color={colors.onSurfaceVariant}
                  size={20}
                />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={'来源与排序，' + sources[source]}
                testID="assistant-report-options"
                style={[s.line, s.icon]}
                onPress={() => {
                  Keyboard.dismiss()
                  setSheet('options')
                }}
              >
                <Ionicons name="options-outline" size={18} color={colors.onSurfaceVariant} />
                <Text
                  variant="labelMedium"
                  style={{
                    color: source === 'all' && !sort ? colors.onSurfaceVariant : tokens.accentInk,
                  }}
                >
                  {sources[source]}
                </Text>
              </Pressable>
            </View>
          </View>
          {query != null && (
            <TextInput
              testID="assistant-report-query"
              accessibilityLabel="搜索工作或项目"
              placeholder="搜索工作或项目"
              placeholderTextColor={colors.onSurfaceVariant}
              value={query}
              onChangeText={setQuery}
              clearButtonMode="while-editing"
              style={[
                card,
                { color: colors.onSurface, minHeight: 46, paddingHorizontal: 14, marginBottom: 8 },
              ]}
            />
          )}
          <StatusFilters
            counts={counts}
            filter={filter}
            onFilter={value => {
              setFilter(value)
              toTable()
            }}
          />
          {!!sort && (
            <Text
              variant="labelSmall"
              style={[
                muted,
                { paddingHorizontal: 15, paddingBottom: 7, backgroundColor: tokens.cardSurface },
              ]}
            >
              {sorts[sort]}
            </Text>
          )}
        </>
      )}
    </View>
  )
  return (
    <View
      style={[s.grow, { paddingTop: top, backgroundColor: tokens.canvasMist }]}
      testID="assistant-report"
    >
      <View style={[s.pair, { paddingHorizontal: 16, paddingBottom: 8 }]}>
        <WorkbenchGlassButton label={copy.back} testID="assistant-report-back" onPress={onBack}>
          <Ionicons name="chevron-back" size={25} color={colors.onSurface} />
        </WorkbenchGlassButton>
        <Text variant="titleLarge">{copy.title}</Text>
        <WorkbenchGlassButton
          label={copy.openAll}
          testID="assistant-report-activity"
          disabled={!hasSnapshot}
          onPress={activity}
        >
          <Ionicons name="time-outline" size={23} color={colors.onSurface} />
        </WorkbenchGlassButton>
      </View>
      <ReportContext
        assistant={assistant}
        devices={devices}
        period={period}
        onPeriod={changePeriod}
        onChoose={() => {
          Keyboard.dismiss()
          setSheet('assistant')
        }}
      />
      <FlatList
        ref={list}
        data={rows}
        keyExtractor={keyOf}
        initialNumToRender={8}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        contentContainerStyle={{ paddingHorizontal: 15, paddingBottom: bottom }}
        onRefresh={offline ? undefined : () => void refresh()}
        refreshing={loading && hasSnapshot}
        ListHeaderComponent={header}
        ListEmptyComponent={
          showTable ? (
            <View style={{ backgroundColor: tokens.cardSurface }}>
              <Text style={[s.center, muted]}>
                {source !== 'all' && !counts.all
                  ? '这段时间没有来自「' + sources[source] + '」的工作记录'
                  : '没有匹配的工作'}
              </Text>
              <Pressable
                accessibilityRole="button"
                testID="report-clear"
                style={s.icon}
                onPress={clear}
              >
                <Text style={{ color: tokens.accentInk }}>清除筛选</Text>
              </Pressable>
            </View>
          ) : null
        }
        renderItem={({ item }) => (
          <WorkRow row={item} max={report.max} onPress={() => open(item)} />
        )}
        ListFooterComponent={
          hasSnapshot ? (
            <View style={{ gap: 10 }}>
              {showTable && (
                <View
                  style={{
                    height: 12,
                    borderBottomLeftRadius: 20,
                    borderBottomRightRadius: 20,
                    backgroundColor: tokens.cardSurface,
                  }}
                />
              )}
              {report.truncated && (
                <Text style={muted} variant="bodySmall">
                  {copy.partial}
                </Text>
              )}
              {showTable && (
                <Text style={muted} variant="labelSmall">
                  {copy.coverage
                    .replace('{{measured}}', String(report.measured))
                    .replace('{{all}}', String(report.rows.length))}
                </Text>
              )}
              <Pressable
                accessibilityRole="button"
                style={s.icon}
                onPress={activity}
                testID="report-footer-activity"
              >
                <Text style={{ color: tokens.accentInk }}>{copy.openAll}</Text>
              </Pressable>
            </View>
          ) : null
        }
      />
      <ChoiceSheet
        visible={!!sheet}
        choices={[]}
        title={sheet ? sheetTitles[sheet] : ''}
        onDismiss={dismiss}
        testIDPrefix="report-sheet"
      >
        {sheet === 'assistant' && (
          <AssistantPicker
            assistant={assistant}
            devices={devices}
            onSwitch={next => {
              dismiss()
              props.onSwitch(next)
            }}
          />
        )}
        {sheet === 'options' && (
          <ReportOptions
            report={report}
            sort={sort}
            source={source}
            apply={(order, src) => {
              setSort(order)
              setSource(src)
              dismiss()
              toTable()
            }}
          />
        )}
        {sheet === 'detail' && selected && (
          <ReportDetail
            api={api}
            devices={devices}
            row={selected}
            carried={selected.latest.end < report.range.start && !selected.latest.current}
            onOpenTask={item => {
              dismiss()
              onOpenTask(item)
            }}
            onOpenIssue={target => {
              dismiss()
              onOpenIssue(target)
            }}
            onActivity={activity}
            onSent={() => void refresh()}
          />
        )}
        {sheet === 'carry' && (
          <FlatList
            data={carry}
            keyExtractor={keyOf}
            renderItem={({ item }) => <WorkRow row={item} max={0} onPress={() => open(item)} />}
          />
        )}
        {sheet === 'activity' && (
          <FlatList
            data={activityItems}
            keyExtractor={item => item.key}
            ListEmptyComponent={<Text style={s.center}>暂无工作记录</Text>}
            renderItem={({ item }) => {
              const state = standInState(item)
              const origin = item.task.runtimeHandle?.origin as { inboxStatus?: string }
              const host = byId.get(item.address.deviceId)
              const status =
                activityOutcome(item, state) ?? reportTaskStatus(origin?.inboxStatus, state.status)
              const unavailable =
                !canReadAssistantDevice(host) || item.workspace.available === false
              return (
                <Pressable
                  testID={'report-activity-' + item.address.deviceId + '-' + item.address.taskId}
                  accessibilityRole="button"
                  style={[s.item, { borderColor: tokens.separator }]}
                  disabled={unavailable || !!origin?.inboxStatus}
                  onPress={() => {
                    dismiss()
                    onOpenTask({
                      ...assistantConversationItem(item.address, item.task.title, host?.name ?? ''),
                      projectName: item.projectName,
                    })
                  }}
                >
                  <Text variant="titleSmall">{item.task.title}</Text>
                  <Text style={muted} variant="bodySmall">
                    {statusText({ status })} · {time(Date.parse(state.updatedAt))}
                    {unavailable ? ' · 设备不可用' : origin?.inboxStatus ? ' · 暂无原任务' : ''}
                  </Text>
                </Pressable>
              )
            }}
          />
        )}
      </ChoiceSheet>
    </View>
  )
}
const emptyItems: ReportSnapshot['items'] = []
function dayHint(ms: number) {
  const d = new Date(ms)
  return d.getMonth() + 1 + '/' + d.getDate()
}
