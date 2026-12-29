import { useMemo, useState } from 'react'
import { ChevronDown, Database } from 'lucide-react'
import { projectStatuses } from '../board'
import { collaborationMessages, createCollaborationTranslator } from '../i18n'
import type { CollaborationProject } from '../types'
import { Button } from '../markdown/Button'
import type { Binding, BrowserPost, ReviewedDelivery, IssueConflict } from './contract'
import type { Summary, Outgoing } from './effects'
import { actionTargets } from './browserPost'
import { labels } from './messages'
import { JsonText } from './PagedText'
import { IssuePreview } from './IssuePreview'
import { RunDetails } from './RunDetails'

function useStatusNames(project: CollaborationProject, zh: boolean) {
  const locale = zh ? 'zh-CN' : 'en'
  return useMemo(
    () =>
      new Map(
        projectStatuses(
          project,
          collaborationMessages[locale],
          createCollaborationTranslator(locale)
        ).map(status => [status.id, status.name])
      ),
    [project, locale]
  )
}

export function ReviewChange({
  project,
  zh,
  review,
  openIssue,
  apply,
  busy,
}: {
  project: CollaborationProject
  zh: boolean
  review: IssueConflict
  openIssue: (id: string) => void
  apply: () => void
  busy: boolean
}) {
  const names = useStatusNames(project, zh)
  const { current, proposed } = review
  return (
    <div className="space-y-2 text-sm" data-testid="integration-review">
      <div className="grid gap-2 sm:grid-cols-2">
        {[current, proposed].map((item, index) => (
          <div key={index} className="min-w-0 rounded-lg border border-border p-3">
            <p className="text-xs text-text-secondary">
              {index === 0
                ? (zh ? '项目现有内容' : 'Current issue') + ' · v' + current.version
                : zh
                  ? '本次同步内容'
                  : 'Proposed change'}
            </p>
            <p className="my-1 break-words font-medium">
              {item.title} · {names.get(item.status) ?? item.status}
            </p>
            <IssuePreview text={item.description} zh={zh} />
          </div>
        ))}
      </div>
      <p className="text-xs text-text-secondary">
        {zh
          ? '同步已暂停。继续时会重新核对来源和事项版本，再更新标题、描述和状态。'
          : 'Sync paused. Continuing rechecks the source and issue version before updating the title, description and status.'}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          data-testid="integration-review-open"
          variant="outline"
          size="sm"
          onClick={() => openIssue(current.id)}
        >
          {zh ? '打开原事项' : 'Open current issue'}
        </Button>
        <Button data-testid="integration-review-apply" size="sm" disabled={busy} onClick={apply}>
          {zh ? '采用同步内容并继续' : 'Apply proposed change and continue'}
        </Button>
      </div>
    </div>
  )
}

// Show a short field summary for a single flat record. Defer nested data and
// serialization to the explicit details view.
function recordExcerpt(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const fields: string[] = []
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (fields.length === 3 || key.length > 24) return ''
    const item = (value as Record<string, unknown>)[key]
    if (typeof item !== 'number' && typeof item !== 'boolean' && typeof item !== 'string') return ''
    if (typeof item === 'string' && item.length > 56) return ''
    fields.push(key + ' ' + String(item))
  }
  return fields.join(' · ')
}

function Records({
  summary,
  zh,
  open,
  toggle,
  limit,
}: {
  summary: Summary
  zh: boolean
  open: boolean
  toggle: () => void
  limit: number
}) {
  const preview = summary.report.mode === 'preview'
  const { data, report } = summary
  const excerpt = useMemo(() => (data.length === 1 ? recordExcerpt(data[0].value) : ''), [data])
  if (!data.length) return null
  return (
    <div className="space-y-2 text-xs text-text-secondary">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2">
        <Database className="size-3.5 shrink-0" aria-hidden />
        <span>
          {preview
            ? zh
              ? '拟写入工作台 ' + data.length + ' 条'
              : data.length + ' proposed workbench records'
            : zh
              ? '已写入工作台 ' + report.records + ' 条'
              : report.records + ' workbench records written'}
        </span>
        {!open && excerpt && <span className="min-w-0 break-all">{excerpt}</span>}
        {preview && (
          <Button
            data-testid="integration-record-preview"
            className="gap-1 px-1 text-xs"
            size="sm"
            variant="ghost"
            aria-expanded={open}
            onClick={toggle}
          >
            {open ? (zh ? '收起记录' : 'Hide records') : zh ? '查看记录' : 'View records'}
            <ChevronDown className={open ? 'rotate-180' : ''} />
          </Button>
        )}
      </div>
      {open &&
        data.slice(0, limit).map((change, index) => (
          <div key={index} className="min-w-0 space-y-1">
            <div className="break-all">
              {change.collection} · {change.key}
            </div>
            <JsonText
              value={change.value}
              zh={zh}
              className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted p-3 text-xs text-text-secondary"
            />
          </div>
        ))}
    </div>
  )
}

export function Results({
  summary,
  expandedRun = false,
  binding,
  openIssue,
  confirm,
  zh,
  busy,
  project,
}: {
  project: CollaborationProject
  summary: Summary
  expandedRun?: boolean
  binding: Binding
  openIssue?: (id: string) => void
  confirm?: (selection: ReviewedDelivery) => void
  zh: boolean
  busy: boolean
}) {
  const text = labels(zh)
  const names = useStatusNames(project, zh)
  const [expanded, setExpanded] = useState<string>()
  const [limit, setLimit] = useState(10)
  const [previewRecords, setPreviewRecords] = useState(false)
  const showRecords = summary.report.mode === 'preview' ? previewRecords : expandedRun
  const destinations = useMemo(() => actionTargets(binding.definition), [binding.definition])
  return (
    <div data-testid="integration-results" className="min-w-0 space-y-2 text-sm">
      {summary.report.mode === 'preview' && (
        <h4 className="border-t border-border pt-3 font-medium">
          {zh ? '试跑结果' : 'Preview results'}
        </h4>
      )}
      {(summary.items.length > 0 || summary.outgoing.length > 0) && (
        <div className="flex flex-wrap items-center gap-x-3 text-xs text-text-secondary">
          {summary.items.length > 0 && (
            <span>
              {zh ? '事项' : 'Issues'} {summary.items.length}
            </span>
          )}
          {summary.outgoing.length > 0 && (
            <span>
              {zh ? '跨系统操作' : 'Actions'} {summary.outgoing.length}
            </span>
          )}
        </div>
      )}
      {summary.report.mode === 'preview' && (
        <RunDetails
          id={binding.definition.id}
          zh={zh}
          header={summary.report}
          current={{ state: summary.state, report: summary.report }}
          proposed={summary.proposed}
          busy={busy}
        />
      )}
      {summary.items.slice(0, limit).map((item, index) => (
        <div className="min-w-0" key={item.key} data-testid={'integration-item-' + index}>
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <Button
              variant="unstyled"
              size="sm"
              className="min-w-0 max-w-full justify-start px-0"
              data-testid={'integration-detail-' + index}
              aria-expanded={expanded === item.key}
              onClick={() => setExpanded(expanded === item.key ? undefined : item.key)}
            >
              <span className="truncate">{item.title}</span>
            </Button>
            <span className="text-xs text-text-secondary">
              {item.result === 'unchanged' ? (
                zh ? (
                  '来源无变化，保留项目现状'
                ) : (
                  'Source unchanged. No issue write.'
                )
              ) : (
                <>
                  {names.get(item.status) ?? item.status} · {text[item.result]}
                </>
              )}
            </span>
          </div>
          {expanded === item.key && (
            <div className="space-y-1">
              {item.result === 'unchanged' && (
                <p className="text-xs text-text-secondary">
                  {zh
                    ? '以下是来源内容。打开事项可查看项目中的最新版本。'
                    : 'Source content below. Open the issue for its current version.'}
                </p>
              )}
              <IssuePreview text={item.description} zh={zh} />
              {openIssue && item.issueId && (
                <Button
                  variant="link"
                  size="sm"
                  className="px-0"
                  data-testid={'integration-open-' + index}
                  onClick={() => openIssue(item.issueId!)}
                >
                  {zh ? '打开事项' : 'Open issue'}
                </Button>
              )}
            </div>
          )}
        </div>
      ))}
      <Records
        summary={summary}
        zh={zh}
        open={showRecords}
        toggle={() => setPreviewRecords(!previewRecords)}
        limit={limit}
      />
      {summary.outgoing.slice(0, limit).map((action, index) => (
        <ActionReview
          key={action.event.eventId + ':' + action.digest}
          action={action}
          destination={destinations.get(action.event.id)}
          index={index}
          zh={zh}
          busy={busy}
          confirm={confirm}
        />
      ))}
      {limit <
        Math.max(
          summary.outgoing.length,
          summary.items.length,
          showRecords ? summary.data.length : 0
        ) && (
        <Button
          variant="ghost"
          size="sm"
          data-testid="integration-more"
          onClick={() => setLimit(limit + 20)}
        >
          {zh ? '显示更多' : 'Show more'}
        </Button>
      )}
    </div>
  )
}

// Confirmation and pagination belong to a specific payload, even when its event ID is unchanged.
function ActionReview({
  action,
  destination,
  index,
  busy,
  zh,
  confirm,
}: {
  action: Outgoing
  destination?: { url: string; post?: BrowserPost }
  index: number
  busy: boolean
  zh: boolean
  confirm?: (selection: ReviewedDelivery) => void
}) {
  const { event, status } = action
  const text = labels(zh)
  const [declining, setDeclining] = useState(false)
  return (
    <div
      className="space-y-1 rounded-lg bg-muted px-3 py-2"
      data-testid={'integration-action-' + index}
    >
      <div className="break-all font-medium">
        {event.id} ·{' '}
        {destination?.post && status === 'sent'
          ? zh
            ? '已收到响应，业务结果需核对'
            : 'Response received. Verify the outcome.'
          : text[status]}
      </div>
      <p className="break-all text-xs text-text-secondary">
        {destination?.url} · {event.key}
      </p>
      <JsonText
        value={event.body}
        zh={zh}
        className="max-h-48 overflow-auto whitespace-pre-wrap break-all text-xs"
      />
      {status === 'pending' && (
        <p className="break-all text-xs">
          {destination?.post
            ? zh
              ? '提交结果未知，已停止重发。请在来源系统核对业务记录。操作编号'
              : 'Outcome unknown. Resending is blocked. Check the source record. Operation ID'
            : zh
              ? '请先在目标系统核对事件编号'
              : 'Check the event ID with the destination first'}{' '}
          · {event.eventId}
        </p>
      )}
      {confirm && status === 'ready' && declining ? (
        <div className="space-y-2">
          <p>
            {zh
              ? '拒绝后，运行设备不会再发送同一业务键的事件。'
              : 'The selected device will not send this event key again.'}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="destructive"
              disabled={busy}
              data-testid={'integration-decline-confirm-' + index}
              onClick={() => {
                setDeclining(false)
                confirm({ event, status, decline: true })
              }}
            >
              {zh ? '确认拒绝' : 'Decline event'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              data-testid={'integration-decline-cancel-' + index}
              onClick={() => setDeclining(false)}
            >
              {zh ? '取消' : 'Cancel'}
            </Button>
          </div>
        </div>
      ) : (
        confirm &&
        ((status === 'pending' && !destination?.post) || status === 'ready') && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              disabled={busy}
              data-testid={'integration-confirm-' + index}
              onClick={() => confirm({ event, status })}
            >
              {status === 'pending'
                ? zh
                  ? '已核实，重试'
                  : 'Verified, retry'
                : zh
                  ? '确认并发送'
                  : 'Confirm and send'}
            </Button>
            {status === 'ready' && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                data-testid={'integration-decline-' + index}
                onClick={() => setDeclining(true)}
              >
                {zh ? '拒绝发送' : 'Decline'}
              </Button>
            )}
          </div>
        )
      )}
    </div>
  )
}
