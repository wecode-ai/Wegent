import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ArrowUpRight,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Clock3,
  LoaderCircle,
  Search,
  Sparkles,
} from 'lucide-react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useClock } from '@wegent/collaboration/clock'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { SegmentedControl } from '@wegent/collaboration/controls/SegmentedControl'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { formatDuration } from '@wegent/collaboration/conversation/blocks/processingDuration'
import { standInIssueLink } from '@/features/notifications/standInNotifications'
import { openWeworkScheme } from '@/features/notifications/schemeEvents'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  buildReport,
  reportWindow,
  reportGroup,
  runLabel,
  reportFilters,
  reportSources,
  type SourceFilter,
  groupReportRows,
  type Period,
  type ReportFilter,
  type ReportRow,
} from './standInReportModel'

import { StandInHandoff } from './StandInHandoff'
import { handoffPreview, handoffState, handoffTextLimit } from './standInHandoffModel'
import { useStandInRunHistory } from './useStandInRunHistory'

type Props = {
  userId: number
  roleId: string
  standInApi?: WorkbenchServices['standInApi']
  items: RuntimeTaskReminderItem[]
  api?: WorkbenchServices['runtimeWorkApi']
  onOpenTask?(address: RuntimeTaskAddress): Promise<void> | void
  onStatus(): void
  onActivity(): void
  problem?: string
  offline: boolean
  loading: boolean
}
type Report = ReturnType<typeof buildReport>
const periods: Period[] = ['today', 'yesterday', 'week']
const pageSize = 40
const sourceLabels = {
  all: 'standIn.workspace.connection_show_all',
  collaboration: 'standIn.collaboration_project',
  dingtalk: 'standIn.workspace.connection_dingtalk',
  email: 'standIn.email.title',
  github: 'standIn.report.github',
  gitlab: 'standIn.report.gitlab',
  calendar: 'standIn.workspace.time_connection',
  chat: 'standIn.report.chat',
  other: 'standIn.report.other',
} as const satisfies Record<SourceFilter, string>
const grid =
  'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-3 md:grid-cols-[minmax(0,2fr)_minmax(6rem,1fr)_minmax(8rem,1.2fr)_6rem_1rem]'
const activeColor = 'rgb(var(--color-text-primary))'
const waitColor = 'rgb(var(--color-text-muted))'
const otherColor = 'rgb(var(--color-border))'

function durationClock(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0'))
    .join(':')
}

function TimeSummary({ report }: { report: Report }) {
  const { t, i18n } = useTranslation('common')
  const { total, wait, measured, unknown } = report
  const active = total - wait - unknown
  const percent = (ms: number) => (total ? (ms * 100) / total : 0)
  const time = (n: number) => (measured ? formatDuration(n, i18n.language) : '—')
  const parts = [
    [activeColor, t('standIn.report.active'), active],
    [waitColor, t('standIn.report.wait'), wait],
    ...(unknown ? [[otherColor, t('standIn.report.unknown'), unknown]] : []),
  ] as const
  return (
    <div className="flex items-center justify-evenly gap-4 border-border max-lg:border-t max-lg:pt-4 lg:border-l lg:pl-5">
      <div
        data-testid="stand-in-report-duration-ring"
        className="flex size-28 shrink-0 bg-muted p-2.5 [clip-path:circle(50%)]"
        style={
          total
            ? {
                background: `conic-gradient(${activeColor} ${percent(active)}%, ${waitColor} 0 ${percent(active + wait)}%, ${otherColor} 0)`,
              }
            : undefined
        }
      >
        <div className="flex size-full flex-col items-center justify-center bg-background text-center [clip-path:circle(50%)]">
          <span className="text-xs text-text-secondary">{t('standIn.report.total')}</span>
          <strong className="whitespace-nowrap text-sm tabular-nums" aria-label={time(total)}>
            {measured ? durationClock(total) : '—'}
          </strong>
        </div>
      </div>
      <dl className="min-w-0 flex-1 space-y-2 text-xs tabular-nums">
        {parts.map(([color, label, value]) => (
          <div key={label} className="flex flex-wrap justify-between gap-1">
            <dt className="flex items-center gap-1.5 text-text-secondary">
              <span className="size-2 rounded-sm" style={{ backgroundColor: String(color) }} />
              {label}
            </dt>
            <dd>
              {unknown && unknown === total && color !== otherColor ? '—' : time(Number(value))}
            </dd>
          </div>
        ))}
        <div className="flex flex-wrap justify-between gap-1 border-t border-border pt-2">
          <dt>{t('standIn.report.avg')}</dt>
          <dd>{time(measured ? total / measured : 0)}</dd>
        </div>
      </dl>
    </div>
  )
}

function ReportBrief({
  report,
  period,
  problem,
  loading,
  retry,
  onStatus,
  onWaiting,
}: {
  report: Report
  period: Period
  problem?: string
  loading: boolean
  retry?: () => void
  onStatus(): void
  onWaiting(): void
}) {
  const { t, i18n } = useTranslation('common')
  const { counts, completed, current } = report
  const titles = new Intl.ListFormat(i18n.language).format(
    completed.map(row => row.item.task.title)
  )
  const highlights = [
    current && t('standIn.report.ongoing', { title: current.item.task.title }),
    titles && t('standIn.report.focus', { titles }),
  ]
    .filter(Boolean)
    .join(' ')
  const summary = [
    counts.all
      ? t('standIn.report.brief', { ...counts })
      : !loading && !problem && t('standIn.report.none'),
    counts.failed > 0 && t('standIn.report.failedCount', { count: counts.failed }),
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <div
      data-testid="stand-in-report-brief"
      className="grid items-center gap-5 rounded-xl border border-border p-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(18rem,1fr)]"
    >
      <div className="flex min-w-0 flex-col gap-2">
        <h3 className="flex items-center gap-2 font-semibold">
          <Sparkles className="size-4" />
          {t(`standIn.report.brief_${period}`)}
        </h3>
        <div className="leading-relaxed">
          <Tooltip label={summary} onlyWhenTruncated>
            <p className="truncate">
              {summary || (loading ? t('standIn.report.loading') : '\u00a0')}
            </p>
          </Tooltip>
          <Tooltip label={highlights} onlyWhenTruncated>
            <p className="line-clamp-2 min-h-[2lh] break-words text-text-secondary">{highlights}</p>
          </Tooltip>
        </div>
        <div className="flex min-h-11 min-w-0 items-center gap-2 md:min-h-8">
          {counts.waiting > 0 && (
            <Button
              data-testid="stand-in-report-attention"
              size="sm"
              variant="secondary"
              onClick={onWaiting}
            >
              <CircleAlert />
              {t('standIn.report.attention', { count: counts.waiting })}
              <ChevronRight />
            </Button>
          )}
          {problem && (
            <Button
              data-testid="stand-in-report-status"
              variant="secondary"
              size="sm"
              className="min-w-0 text-left"
              onClick={onStatus}
            >
              <CircleAlert className="size-4 shrink-0 text-warning" />
              <Tooltip label={problem} onlyWhenTruncated>
                <span className="truncate">{problem}</span>
              </Tooltip>
              <ChevronRight className="size-4 shrink-0" />
            </Button>
          )}
          {loading && (
            <span role="status" className="shrink-0">
              <LoaderCircle
                className="size-4 animate-spin motion-reduce:animate-none"
                aria-hidden
              />
              <span className="sr-only">{t('standIn.report.loading')}</span>
            </span>
          )}
          {retry && (
            <Button
              size="sm"
              variant="outline"
              data-testid="stand-in-report-retry-history"
              onClick={retry}
            >
              {t('standIn.report.retry')}
            </Button>
          )}
        </div>
      </div>
      <TimeSummary report={report} />
    </div>
  )
}

// Status and actions come from the run record. Only remove duplicated display tags.
function progressPreview(content: string) {
  return content
    .trim()
    .slice(0, 480)
    .replace(
      /^【(?:AI处理中|等待对方|等待结果|等待(?:回复|事件)：[^】\r\n]{1,64})】|^\[(?:AI in progress|Waiting for reply|Awaiting result|Awaiting (?:reply|event): [^\]\r\n]{1,64})\]/u,
      ''
    )
    .trimStart()
}

function ResultPreview({
  row,
  api,
  handoff,
}: {
  row: ReportRow
  api: NonNullable<Props['api']>
  handoff?: Actions
}) {
  const { t } = useTranslation('common')
  const { deviceId, taskId } = row.item.address
  const { start, end } = row.latest
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([deviceId, taskId, start, end]), async signal => {
        const response = await api.getRuntimeTranscript({ deviceId, taskId, limit: 12 }, { signal })
        const reply = response.messages
          .slice()
          .reverse()
          .find(message => {
            if (
              message.role !== 'assistant' ||
              !message.content?.trim() ||
              !message.createdAt ||
              start == null
            )
              return false
            const at = new Date(message.createdAt).getTime()
            return at >= start && at <= end
          })
        const content = reply?.content ?? ''
        return {
          text: content.slice(0, handoffTextLimit),
          truncated: Boolean(
            reply?.contentTruncated || reply?.content_truncated || content.length > handoffTextLimit
          ),
        }
      }),
    [api, deviceId, taskId, start, end]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  return (
    <>
      {snapshot.status === 'error' ? (
        <Button
          variant="outline"
          size="sm"
          data-testid="stand-in-report-retry"
          onClick={() => void resource.reload()}
        >
          {t('standIn.report.retry')}
        </Button>
      ) : (
        <p className="line-clamp-4 whitespace-pre-wrap break-words" role="status">
          {snapshot.data == null
            ? t('standIn.loading')
            : (handoff
                ? handoffPreview(snapshot.data.text)
                : progressPreview(snapshot.data.text)) || t('standIn.report.notReady')}
        </p>
      )}
      {handoff && (
        <StandInHandoff
          key={end}
          item={row.item}
          expected={end}
          content={snapshot.data?.text ?? ''}
          truncated={snapshot.data?.truncated}
          onOpenTask={handoff.onOpenTask}
        />
      )}
    </>
  )
}

type Actions = Pick<Props, 'api' | 'onOpenTask' | 'onActivity' | 'offline'>
function RunDetails({ row, actions }: { row: ReportRow; actions: Actions }) {
  const { t, i18n } = useTranslation('common')
  const { item, latest } = row
  const issue = standInIssueLink(item)
  const offline = actions.offline || item.workspace.available === false
  const time = new Intl.DateTimeFormat(i18n.language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
  const duration = (ms: number) => formatDuration(ms, i18n.language)
  const pending = (item.task.runtimeHandle?.origin as Record<string, unknown> | undefined)
    ?.inboxStatus
  const [error, setError] = useState(false)
  const openTask = async (address: RuntimeTaskAddress) => {
    try {
      setError(false)
      await actions.onOpenTask?.(address)
    } catch {
      setError(true)
    }
  }
  const delegation = latest.delegation
  const handoff = !offline && !pending && handoffState(item, latest.end).pending
  const preview =
    actions.api && !offline && !latest.current && latest.start != null && !pending && !row.error
  return (
    <div
      className="space-y-3 rounded-b-lg bg-muted px-4 pb-4 pt-2 text-sm"
      data-testid="stand-in-report-details"
    >
      {row.error && <p role="alert">{row.error}</p>}
      {preview && actions.api ? (
        <ResultPreview api={actions.api} row={row} handoff={handoff ? actions : undefined} />
      ) : (
        handoff && (
          <StandInHandoff
            key={latest.end}
            item={item}
            expected={latest.end}
            content=""
            onOpenTask={actions.onOpenTask}
          />
        )
      )}
      <ol className="space-y-1 text-xs text-text-secondary">
        {row.runs.map((run, index) => (
          <li key={index} className="flex flex-wrap gap-x-4 gap-y-1">
            <span>
              {run.start != null ? time.format(run.start) + ' – ' : ''}
              {run.current && !offline ? t('standIn.report.live') : time.format(run.end)}
            </span>
            <span className="break-all">{runLabel(t, run.status, run.target)}</span>
            {run.start != null && run.wait != null ? (
              <>
                <span>
                  {t('standIn.report.active')} {duration(run.end - run.start - run.wait)}
                </span>
                {run.wait > 0 && (
                  <span>
                    {t('standIn.report.wait')} {duration(run.wait)}
                  </span>
                )}
              </>
            ) : (
              <span>
                {run.start == null ? t('standIn.report.missing') : duration(run.end - run.start)}
              </span>
            )}
          </li>
        ))}
      </ol>
      {!handoff && (
        <div className="flex flex-wrap gap-2">
          {issue && (
            <Button
              variant="outline"
              size="sm"
              data-testid="stand-in-report-issue"
              onClick={() => openWeworkScheme(issue)}
            >
              {t('standIn.workspace.open_issue')}
              <ArrowUpRight />
            </Button>
          )}
          {delegation && actions.onOpenTask && !pending && (
            <Button
              variant="outline"
              size="sm"
              data-testid="stand-in-report-delegation"
              onClick={() => openTask(delegation)}
            >
              {t('standIn.report.openDelegation')}
              <ArrowUpRight />
            </Button>
          )}
          {actions.onOpenTask && !pending ? (
            <Button
              variant={latest.status === 'waiting' ? 'primary' : 'outline'}
              size="sm"
              data-testid="stand-in-report-open"
              onClick={() => openTask(item.address)}
            >
              {t(latest.status === 'waiting' ? 'standIn.handoff.pending' : 'standIn.report.open')}
              <ArrowUpRight />
            </Button>
          ) : (
            <Button
              data-testid="stand-in-report-activity"
              size="sm"
              variant="outline"
              onClick={actions.onActivity}
            >
              {t('standIn.report.openAll')}
            </Button>
          )}
          {error && <span role="alert">{t('standIn.report.notReady')}</span>}
        </div>
      )}
    </div>
  )
}

function WorkRow({
  row,
  expanded,
  onToggle,
  max,
  actions,
  date,
}: {
  date: Intl.DateTimeFormat
  row: ReportRow
  expanded: boolean
  onToggle(): void
  max: number
  actions: Actions
}) {
  const { t, i18n } = useTranslation('common')
  const { item, latest, total, wait } = row
  const status = latest.status
  const StatusIcon =
    status === 'completed'
      ? CircleCheck
      : status === 'running' || status === 'delegated'
        ? LoaderCircle
        : reportGroup(status) === 'running'
          ? Clock3
          : CircleAlert
  return (
    <li>
      <Button
        variant="unstyled"
        className={
          grid +
          ' w-full rounded-lg py-2.5 text-left hover:bg-muted aria-expanded:rounded-b-none aria-expanded:bg-muted'
        }
        data-outcome={status}
        data-testid={`stand-in-report-row-${item.address.taskId}`}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="min-w-0">
          <span className="block truncate font-medium">{item.task.title}</span>
          <span className="block truncate text-xs text-text-muted">
            {t(sourceLabels[row.source])}
            {item.projectName && ' · ' + item.projectName}
            {row.runs.length > 1 && ' · ' + t('standIn.report.runs', { count: row.runs.length })}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-sm max-md:max-w-40">
          <StatusIcon
            className={status === 'completed' ? 'size-4 shrink-0 text-success' : 'size-4 shrink-0'}
          />
          <span className="[overflow-wrap:anywhere]">{runLabel(t, status, latest.target)}</span>
        </span>
        <span className="flex min-w-0 items-center gap-2 text-xs tabular-nums">
          {total != null && max > 0 && (
            <span className="flex h-2 flex-1 overflow-hidden rounded-sm" aria-hidden="true">
              <span
                className={wait == null ? 'bg-border' : 'bg-text-primary'}
                style={{ width: ((total - (wait ?? 0)) * 100) / max + '%' }}
              />
              <span className="bg-text-muted" style={{ width: ((wait ?? 0) * 100) / max + '%' }} />
            </span>
          )}
          <span className="min-w-12 text-right">
            {total == null ? '—' : formatDuration(total, i18n.language)}
          </span>
        </span>
        <time className="text-right text-xs tabular-nums text-text-secondary">
          {date.format(row.updated)}
        </time>
        <ChevronRight
          className={'hidden size-4 text-text-muted md:block ' + (expanded ? 'rotate-90' : '')}
        />
      </Button>
      {expanded && <RunDetails row={row} actions={actions} />}
    </li>
  )
}

type SourceSelection = {
  source: SourceFilter
  setSource(value: SourceFilter): void
}

function SourcePicker({ report, source, setSource }: SourceSelection & { report: Report }) {
  const { t } = useTranslation('common')
  const choices: SourceFilter[] = ['all', ...reportSources]
  return (
    <SelectRoot<SourceFilter>
      value={source}
      onValueChange={value => {
        if (value !== null) setSource(value)
      }}
    >
      <SelectTrigger
        density="compact"
        className="w-32 shrink-0"
        aria-label={t('standIn.report.sourceFilter')}
        data-testid="stand-in-report-source"
      >
        <span className="truncate">{t(sourceLabels[source])}</span>
      </SelectTrigger>
      <SelectContent className="min-w-48">
        {choices.map(key => {
          const count = key === 'all' ? report.counts.all : report.sourceCounts.get(key)!.all
          if (key === 'other' && !count && source !== 'other') return null
          return (
            <SelectItem key={key} value={key} data-testid={'stand-in-report-source-' + key}>
              <span className="flex items-center justify-between gap-4">
                <span>{t(sourceLabels[key])}</span>
                <span className="text-xs tabular-nums text-text-secondary">{count}</span>
              </span>
            </SelectItem>
          )
        })}
      </SelectContent>
    </SelectRoot>
  )
}

function WorkTable({
  report,
  actions,
  filter,
  setFilter,
  source,
  setSource,
}: SourceSelection & {
  report: Report
  actions: Actions
  filter: ReportFilter
  setFilter(value: ReportFilter): void
}) {
  const { t, i18n } = useTranslation('common')
  const date = useMemo(
    () =>
      new Intl.DateTimeFormat(i18n.language, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [i18n.language]
  )
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(pageSize)
  const [selected, setSelected] = useState<string>()
  const [sort, setSort] = useState<{ field: 'duration' | 'updated'; ascending: boolean }>({
    field: 'updated',
    ascending: false,
  })
  const counts = source === 'all' ? report.counts : report.sourceCounts.get(source)!
  const ordered = useMemo(
    () =>
      report.rows.slice().sort((a, b) => {
        const direction = sort.ascending ? 1 : -1
        if (sort.field === 'duration') {
          if (a.total == null || b.total == null)
            return Number(a.total == null) - Number(b.total == null)
          return (a.total - b.total) * direction
        }
        return (a.updated - b.updated) * direction
      }),
    [report.rows, sort]
  )
  const groups = useMemo(() => groupReportRows(ordered, filter, query), [ordered, filter, query])
  const rows = groups.get(source) ?? []
  const sortButton = (field: typeof sort.field) => {
    const Arrow = sort.field !== field ? ArrowUpDown : sort.ascending ? ArrowUp : ArrowDown
    return (
      <Button
        variant="unstyled"
        data-testid={'stand-in-report-sort-' + field}
        className="flex min-h-8 items-center gap-1"
        onClick={() => setSort({ field, ascending: field === sort.field && !sort.ascending })}
      >
        {t(`standIn.report.${field}`)}
        <Arrow className="size-3.5" />
      </Button>
    )
  }
  return (
    <>
      <div className="my-3 flex flex-wrap items-center gap-2">
        <h3 className="mr-2 font-semibold">{t('standIn.report.details')}</h3>
        {reportFilters.map(key => (
          <Button
            key={key}
            variant={filter === key ? 'primary' : 'ghost'}
            size="sm"
            data-testid={'stand-in-report-filter-' + key}
            aria-pressed={filter === key}
            onClick={() => {
              setFilter(key)
              setLimit(pageSize)
            }}
          >
            {t(key === 'failed' ? 'standIn.report.exceptions' : `standIn.report.${key}`)}{' '}
            <span className="min-w-[2ch] tabular-nums">{counts[key]}</span>
          </Button>
        ))}
        <div className="flex min-w-0 flex-wrap items-center gap-2 md:ml-auto">
          <SourcePicker
            report={report}
            source={source}
            setSource={value => {
              setSource(value)
              setSelected(undefined)
              setLimit(pageSize)
            }}
          />
          <label className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg border border-border px-2 focus-within:ring-2 focus-within:ring-focus md:min-h-8">
            <Search aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
            <TextField
              appearance="plain"
              density="dense"
              type="search"
              className="w-32 keyboard:focus-visible:ring-0"
              data-testid="stand-in-report-search"
              aria-label={t('standIn.report.search')}
              value={query}
              onChange={e => {
                setQuery(e.target.value)
                setLimit(pageSize)
              }}
              placeholder={t('standIn.report.search')}
            />
          </label>
        </div>
      </div>
      <div className={grid + ' rounded-md bg-muted text-xs text-text-secondary'}>
        <span className="max-md:hidden">{t('standIn.report.work')}</span>
        <span className="max-md:hidden">{t('standIn.report.result')}</span>
        {sortButton('duration')}
        {sortButton('updated')}
      </div>
      <ul className="divide-y divide-border">
        {rows.slice(0, limit).map(row => (
          <WorkRow
            key={row.item.key}
            row={row}
            actions={actions}
            max={report.max}
            date={date}
            expanded={selected === row.item.key}
            onToggle={() => setSelected(selected === row.item.key ? undefined : row.item.key)}
          />
        ))}
      </ul>
      {!rows.length && (
        <p
          data-testid="stand-in-report-empty"
          role="status"
          className="p-5 text-center text-text-secondary"
        >
          {source !== 'all' && !counts.all
            ? t('standIn.report.noSourceWork', { source: t(sourceLabels[source]) })
            : t('standIn.workspace.no_matching_work')}
        </p>
      )}
      {rows.length > limit && (
        <Button
          data-testid="stand-in-report-more"
          variant="outline"
          size="sm"
          onClick={() => setLimit(limit + pageSize)}
        >
          {t('standIn.report.more')}
        </Button>
      )}
    </>
  )
}

function CarryOver({ rows, actions }: { rows: ReportRow[]; actions: Actions }) {
  const { t, i18n } = useTranslation('common')
  const [selected, setSelected] = useState<string>()
  const [limit, setLimit] = useState(3)
  const date = new Intl.DateTimeFormat(i18n.language, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
  return (
    <section className="mt-5" data-testid="stand-in-report-carry">
      <h3 className="font-semibold">
        {t('standIn.report.carry')} <span className="text-text-secondary">{rows.length}</span>
      </h3>
      <ul className="divide-y divide-border">
        {rows.slice(0, limit).map(row => (
          <WorkRow
            key={row.item.key}
            row={row}
            actions={actions}
            max={0}
            date={date}
            expanded={selected === row.item.key}
            onToggle={() => setSelected(selected === row.item.key ? undefined : row.item.key)}
          />
        ))}
      </ul>
      {rows.length > limit && (
        <Button
          variant="outline"
          size="sm"
          data-testid="stand-in-report-carry-more"
          onClick={() => setLimit(limit + pageSize)}
        >
          {t('standIn.report.more')}
        </Button>
      )}
    </section>
  )
}

export function StandInReport(props: Props) {
  const { t, i18n } = useTranslation('common')
  const [period, setPeriod] = useState<Period>('today')
  const [source, setSource] = useState<SourceFilter>('all')
  const [filter, setFilter] = useState<ReportFilter>('all')
  const now = useClock(true, { resolutionMs: 60_000 })
  const history = useStandInRunHistory(props, reportWindow(period, now).start)
  const report = useMemo(
    () => buildReport(props.items, period, now, history.data, props.offline),
    [props.items, period, now, history.data, props.offline]
  )
  const loading = props.loading || history.loading
  const incomplete =
    report.missingHistory || history.failed || (props.offline && !report.rows.length)
  const date = new Intl.DateTimeFormat(i18n.language, { month: 'short', day: 'numeric' })
  return (
    <section
      data-testid="stand-in-report"
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-8 text-sm [scrollbar-gutter:stable] md:px-8"
    >
      <div className="mx-auto max-w-6xl">
        <div className="flex flex-wrap items-center justify-between gap-3 py-5">
          <div className="flex items-center gap-3">
            <h2 className="heading-lg">{t('standIn.report.title')}</h2>
            <span className="text-text-secondary">
              {date.formatRange(report.range.start, report.range.end - 1)}
            </span>
          </div>
          <SegmentedControl
            label={t('standIn.report.period')}
            value={period}
            options={periods.map(value => ({
              value,
              label: t(`standIn.report.${value}`),
              testId: 'stand-in-report-' + value,
            }))}
            onChange={value => {
              setPeriod(value)
              setFilter('all')
            }}
          />
        </div>
        {props.offline && <p role="status">{t('standIn.report.offline')}</p>}
        <ReportBrief
          report={report}
          loading={loading}
          retry={history.failed ? () => void history.retry() : undefined}
          problem={
            props.problem ?? (incomplete && !loading ? t('standIn.report.source') : undefined)
          }
          period={period}
          onWaiting={() => {
            setSource('all')
            setFilter('waiting')
          }}
          onStatus={props.onStatus}
        />
        {!!report.carried.length && <CarryOver rows={report.carried} actions={props} />}
        {(!!report.rows.length || source !== 'all') && (
          <WorkTable
            key={period}
            report={report}
            actions={props}
            filter={filter}
            setFilter={setFilter}
            source={source}
            setSource={setSource}
          />
        )}
        {report.truncated && <p role="status">{t('standIn.report.partial')}</p>}
        <footer className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-text-secondary">
          <span>
            {t('standIn.report.coverage', {
              measured: report.measured,
              all: report.rows.length,
            })}
          </span>
          <Button
            variant="link"
            data-testid="stand-in-report-all"
            size="sm"
            onClick={props.onActivity}
          >
            {t('standIn.report.openAll')}
            <ChevronRight />
          </Button>
        </footer>
      </div>
    </section>
  )
}
