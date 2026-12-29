import type { TFunction } from 'i18next'
import type { RuntimeTaskAddress } from '@wegent/chat-core/runtime'
import {
  STAND_IN_DINGTALK_PROVIDER,
  EMAIL_PROVIDER,
  GIT_CONNECTION_PREFIX,
} from '../../api/standInProviders'
import { standInState } from '../notifications/standInTaskState'
import type { RuntimeTaskReminderItem } from '../workbench/runtimeTaskLifecycle/types'

export const reportSources = [
  'collaboration',
  'dingtalk',
  'email',
  'github',
  'gitlab',
  'calendar',
  'chat',
  'other',
] as const
type WorkSource = (typeof reportSources)[number]
export type SourceFilter = 'all' | WorkSource

export type Period = 'today' | 'yesterday' | 'week'
const ongoing = [
  'delegated',
  'waiting_person',
  'waiting_event',
  'waiting_reply',
  'tracking',
] as const
const outcomes = ['needs_owner', 'risk', 'unconfirmed', ...ongoing] as const
type Outcome = (typeof outcomes)[number]
type Status = ReturnType<typeof standInState>['status'] | 'queued' | 'sent' | Outcome
const isOutcome = (value: unknown): value is Outcome => outcomes.some(status => value === status)
export type ReportRun = {
  start?: number
  end: number
  wait?: number
  status: Status
  target?: string
  delegation?: RuntimeTaskAddress
  current?: boolean
}
export type ReportRow = {
  item: RuntimeTaskReminderItem
  source: WorkSource
  runs: ReportRun[]
  latest: ReportRun
  updated: number
  total?: number
  wait?: number
  truncated: boolean
  error?: string
}

export function reportWindow(period: Period, now: number) {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  const today = date.getTime()
  const start = date.setDate(
    date.getDate() - (period === 'week' ? 6 : period === 'yesterday' ? 1 : 0)
  )
  return { start, end: period === 'yesterday' ? today : new Date(now).setHours(24, 0, 0, 0) }
}

function validTime(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime())
}

function runTarget(status: Status, detail: unknown) {
  if (!detail || typeof detail !== 'object') return {}
  const { name, taskId, deviceId } = detail as Record<string, unknown>
  const target = typeof name === 'string' ? name.trim() : undefined
  const delegation =
    status === 'delegated' &&
    typeof taskId === 'string' &&
    taskId &&
    typeof deviceId === 'string' &&
    deviceId
      ? { taskId, deviceId }
      : undefined
  return { target, delegation }
}

export function runLabel(t: TFunction<'common'>, status: Status, name?: string) {
  if (name && (status === 'delegated' || status === 'waiting_person' || status === 'waiting_event'))
    return t(`standIn.report.${status}_named`, { name })
  return t(`standIn.report.${status}`)
}

export function activityLabel(
  t: TFunction<'common'>,
  item: RuntimeTaskReminderItem,
  outcome: Outcome
) {
  const last = item.task.runtimeHandle?.standInLastRun
  return runLabel(t, outcome, Array.isArray(last) ? runTarget(outcome, last[4]).target : undefined)
}

// Bounded [start, completion, blocking wait, outcome, optional target] rows.
function readRuns(value: unknown): ReportRun[] {
  if (!Array.isArray(value)) return []
  const runs: ReportRun[] = []
  for (const record of value) {
    if (!Array.isArray(record)) continue
    const [start, end, wait, outcome, detail] = record
    if (
      !validTime(start) ||
      !validTime(end) ||
      end < start ||
      typeof wait !== 'number' ||
      !(wait >= 0 && wait <= end - start)
    )
      continue
    if (outcome === 'done' || outcome === 'cancelled' || outcome === 'failed' || isOutcome(outcome))
      runs.push({
        start,
        end,
        wait,
        status: outcome === 'done' ? 'completed' : outcome,
        ...runTarget(outcome, detail),
      })
  }
  return runs
}

// Execution state still governs approvals and available actions. Only a settled
// task can show its latest business outcome in activity lists.
export function activityOutcome(
  item: RuntimeTaskReminderItem,
  state?: ReturnType<typeof standInState>
) {
  const last = item.task.runtimeHandle?.standInLastRun
  const status = Array.isArray(last) ? last[3] : undefined
  if (!isOutcome(status) || item.task.status === 'archived') return
  if ((state ?? standInState(item)).status === 'completed') return status
}

function activeRun(
  item: RuntimeTaskReminderItem,
  status: Status,
  now: number,
  updated: number,
  offline: boolean
): ReportRun {
  const timing = item.task.runtimeHandle?.standInTiming as
    | { start?: number; wait?: number; waitingSince?: number }
    | undefined
  const start = timing?.start ?? item.task.executionState?.startedAt
  const live = !offline && item.workspace.available !== false
  const end = live ? Math.max(now, updated) : updated
  if (!validTime(start) || end < start || status === 'queued')
    return { end: updated, current: true, status }
  const waiting = validTime(timing?.waitingSince) ? Math.max(0, end - timing.waitingSince) : 0
  const wait =
    typeof timing?.wait === 'number'
      ? Math.min(end - start, Math.max(0, timing.wait) + waiting)
      : undefined
  return { start, end, wait, status, current: true }
}

export function reportSource(item: RuntimeTaskReminderItem): WorkSource | undefined {
  const origin = item.task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (!origin || origin.roleDelegation) return
  // Only the account-filtered inbox may contribute connection work.
  if (origin.inboxWorkId) {
    // Early inbox records predate provider IDs and were all DingTalk.
    switch (origin.sourceProvider ?? STAND_IN_DINGTALK_PROVIDER) {
      case STAND_IN_DINGTALK_PROVIDER:
        return 'dingtalk'
      case EMAIL_PROVIDER:
        return 'email'
      case GIT_CONNECTION_PREFIX + 'github':
        return 'github'
      case GIT_CONNECTION_PREFIX + 'gitlab':
        return 'gitlab'
      default:
        return 'other'
    }
  }
  switch (origin.type) {
    case 'issue_dispatch':
      return 'collaboration'
    case 'stand_in_task':
      return 'chat'
    case 'stand_in_schedule':
      return 'calendar'
  }
}

export function reportTaskStatus(
  inbox: unknown,
  status: ReturnType<typeof standInState>['status']
): Status {
  return inbox === 'failed'
    ? 'failed'
    : inbox === 'sent'
      ? 'sent'
      : inbox === 'pending' || inbox === 'needs_grouping'
        ? 'queued'
        : inbox === 'sending'
          ? 'running'
          : status
}

function reportRow(
  item: RuntimeTaskReminderItem,
  source: WorkSource,
  range: ReturnType<typeof reportWindow>,
  now: number,
  history: unknown,
  offline: boolean,
  carryOver: boolean
): ReportRow | undefined {
  const { task } = item
  const handle = task.runtimeHandle
  const origin = handle?.origin as Record<string, unknown> | undefined
  const state = standInState(item)
  const status = reportTaskStatus(origin?.inboxStatus, state.status)
  const updated = new Date(state.updatedAt).getTime()
  const runs = readRuns(history)
  runs.push(...readRuns([handle?.standInLastRun]))
  const active = status === 'running' || status === 'waiting' || status === 'queued'
  if (active && range.end > now) runs.push(activeRun(item, status, now, updated, offline))
  else if (!active && !runs.length && validTime(updated)) {
    const native = task.executionState
    const end = native?.completedAt ?? updated
    const start =
      native?.startedAt ?? (native?.durationMs != null ? end - native.durationMs : undefined)
    runs.push({ start: validTime(start) && start <= end ? start : undefined, end, status })
  }
  const selected = runs.filter(
    run => run.current || (run.end >= range.start && run.end < range.end)
  )
  if (carryOver && !active && !selected.length && item.task.status !== 'archived') {
    const last = runs.at(-1)
    const failed =
      status === 'failed' &&
      last?.status === 'failed' &&
      Array.isArray(handle?.standInLastRun) &&
      handle.standInLastRun[1] === last.end
    if (last && last.end < range.start && (isOutcome(last.status) || failed)) selected.push(last)
  }
  const latest = selected.at(-1)
  if (!latest) return
  const total = selected.every(run => run.start != null)
    ? selected.reduce((sum, run) => sum + run.end - run.start!, 0)
    : undefined
  const wait = selected.every(run => run.wait != null)
    ? selected.reduce((sum, run) => sum + run.wait!, 0)
    : undefined
  const truncated =
    validTime(handle?.standInTruncatedAt) && handle.standInTruncatedAt >= range.start
  return {
    item,
    source,
    runs: selected,
    latest,
    updated: latest.current && validTime(updated) ? updated : latest.end,
    total,
    wait,
    truncated,
    error:
      !active && latest.status === 'failed' && latest === runs.at(-1) ? state.summary : undefined,
  }
}

export const reportFilters = ['all', 'completed', 'running', 'waiting', 'failed'] as const
export type ReportFilter = (typeof reportFilters)[number]
export function reportGroup(status: Status): Exclude<ReportFilter, 'all'> {
  if (status === 'needs_owner' || status === 'risk' || status === 'unconfirmed') return 'waiting'
  if (isOutcome(status) || status === 'queued' || status === 'sent') return 'running'
  return status === 'cancelled' ? 'failed' : status
}

function emptyCounts() {
  return { all: 0, completed: 0, running: 0, waiting: 0, failed: 0 }
}

export function groupReportRows(ordered: ReportRow[], filter: ReportFilter, query: string) {
  const search = query.trim().toLowerCase()
  const groups = new Map<SourceFilter, ReportRow[]>()
  const all: ReportRow[] = []
  groups.set('all', all)
  for (const row of ordered) {
    if (filter !== 'all' && reportGroup(row.latest.status) !== filter) continue
    if (
      search &&
      !(row.item.task.title + ' ' + row.item.projectName).toLowerCase().includes(search)
    )
      continue
    all.push(row)
    const group = groups.get(row.source)
    if (group) group.push(row)
    else groups.set(row.source, [row])
  }
  return groups
}

export function buildReport(
  items: RuntimeTaskReminderItem[],
  period: Period,
  now: number,
  history?: ReadonlyMap<string, unknown>,
  offline = false
) {
  const completed: ReportRow[] = []
  const carried: ReportRow[] = []
  let current: ReportRow | undefined
  let missingHistory = false
  let live = false
  const range = reportWindow(period, now)
  const rows: ReportRow[] = []
  const counts = emptyCounts()
  const sourceCounts = new Map(reportSources.map(source => [source, emptyCounts()] as const))
  let total = 0,
    wait = 0,
    unknown = 0,
    measured = 0,
    max = 0,
    truncated = false
  for (const item of items) {
    const source = reportSource(item)
    if (!source) continue
    const previous = item.task.runtimeHandle?.standInPreviousAt
    const older = history?.get(item.key)
    if (validTime(previous) && previous >= range.start && !older) missingHistory = true
    const row = reportRow(item, source, range, now, older, offline, period === 'today')
    if (!row) continue
    // The last visible run is sufficient. Never charge earlier work to today.
    if (!row.latest.current && row.latest.end < range.start) {
      carried.push(row)
      continue
    }
    rows.push(row)
    if (
      !offline &&
      row.latest.current &&
      row.latest.start != null &&
      item.workspace.available !== false
    )
      live = true
    const status = reportGroup(row.latest.status)
    const bySource = sourceCounts.get(source)!
    counts.all++
    counts[status]++
    bySource.all++
    bySource[status]++
    if (row.latest.status === 'completed' && completed.length < 2) completed.push(row)
    if (row.latest.status === 'running' || row.latest.status === 'delegated') current ??= row
    truncated ||= row.truncated
    if (row.total == null) continue
    measured++
    total += row.total
    if (row.wait == null) unknown += row.total
    else wait += row.wait
    max = Math.max(max, row.total)
  }
  return {
    rows,
    carried,
    counts,
    sourceCounts,
    total,
    wait,
    unknown,
    measured,
    max,
    truncated,
    range,
    completed,
    current,
    missingHistory,
    live,
  }
}
