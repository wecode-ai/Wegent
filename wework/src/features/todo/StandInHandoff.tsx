import { useContext, useId, useMemo, useState, type ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { WorkbenchMessage } from '@wegent/chat-core/runtime-conversation'
import { isRequestUserInputBlock } from '@wegent/chat-core/runtime-user-input'
import { formatIssueTimestamp } from '@wegent/collaboration'
import { Button } from '@wegent/collaboration/markdown/Button'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { getRuntimeTaskAddress } from '@/components/layout/runtimeTaskSidebarHelpers'
import { standInIssueLink } from '@/features/notifications/standInNotifications'
import { openWeworkScheme } from '@/features/notifications/schemeEvents'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { WorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { createRuntimeUserMessage } from '@/features/workbench/runtimeUserMessage'
import { useTranslation } from '@/hooks/useTranslation'
import { openExternalUrl } from '@/lib/external-links'
import type { RuntimeTaskAddress } from '@/types/api'
import { createHandoffSession, HandoffContext, useHandoffEdit } from './standInHandoffSession'
import { handoffPreview, handoffState, handoffSuggestions } from './standInHandoffModel'
import type { collectStandInOverview } from './standInWork'

export function StandInHandoffSession({ children }: { children: ReactNode }) {
  const [session] = useState(createHandoffSession)
  return <HandoffContext.Provider value={session}>{children}</HandoffContext.Provider>
}

type Props = {
  item: RuntimeTaskReminderItem
  content: string
  truncated?: boolean
  original?: ReactNode
  createdAt?: string
  expected: number
  readOnly?: boolean
  onOpenTask?(address: RuntimeTaskAddress): void | Promise<void>
}

export function StandInActivityResult({
  activity,
  original,
  message,
  userId,
  deviceId,
  findWork,
  onOpenTask,
  readOnly,
}: Pick<Props, 'onOpenTask' | 'readOnly'> & {
  original: ReactNode
  activity: WorkbenchMessage
  message: WorkbenchMessage
  userId: number
  deviceId: string
  findWork: ReturnType<typeof collectStandInOverview>['findWork']
}) {
  const source = activity.source
  const hasQuestion = useMemo(() => message.blocks?.some(isRequestUserInputBlock), [message.blocks])
  if (
    message.status !== 'done' ||
    source?.source !== 'stand_in_activity' ||
    typeof source.taskId !== 'string' ||
    hasQuestion
  )
    return original
  const item = findWork(deviceId, source.taskId)
  const origin = item?.task.runtimeHandle?.origin as Record<string, unknown> | undefined
  if (
    !item ||
    origin?.initiatedBy !== 'stand_in' ||
    origin.roleDelegation ||
    (origin.userId != null && origin.userId !== userId)
  )
    return original
  // Older receipts have a task id but no run stamp. Never bind one to a later execution.
  const { ended, pending } = handoffState(item)
  const expected =
    source.handoffAt ?? (pending && Date.parse(activity.createdAt) >= ended ? ended : null)
  if (typeof expected !== 'number') return original
  return (
    <StandInHandoff
      key={item.key + expected}
      item={item}
      expected={expected}
      content={message.content}
      truncated={message.contentTruncated}
      original={original}
      createdAt={message.createdAt}
      onOpenTask={onOpenTask}
      readOnly={readOnly}
    />
  )
}

const hit = 'min-h-11 md:min-h-8'

export function StandInHandoff({
  item,
  expected,
  content,
  truncated,
  original,
  createdAt,
  onOpenTask,
  readOnly,
}: Props) {
  const { t } = useTranslation('common')
  const pane = useContext(WorkbenchPaneContext)
  const {
    draft,
    later,
    delivery,
    update,
    submit: beginSubmission,
  } = useHandoffEdit(item.key, expected)
  const [openError, setOpenError] = useState(false)
  const { status, pending, current } = handoffState(item, expected)
  const { choices, change } = useMemo(
    () => handoffSuggestions(content, truncated),
    [content, truncated]
  )
  const issue = standInIssueLink(item)
  const publicIssue =
    (item.task.runtimeHandle?.origin as { type?: string })?.type === 'issue_dispatch'
  const canSend =
    pending &&
    pane &&
    !readOnly &&
    item.workspace.available !== false &&
    item.task.status !== 'archived' &&
    item.task.continuable !== false
  const busy = delivery === 'sending' || delivery === 'submitted'
  const open = async (action: () => unknown) => {
    setOpenError(false)
    try {
      await action()
    } catch {
      setOpenError(true)
    }
  }
  const submit = async () => {
    if (!canSend || !pane) return
    const message = beginSubmission()
    if (!message) return
    try {
      let accepted = false
      await pane.sendRuntimePaneMessage(
        {
          address: getRuntimeTaskAddress(item.workspace, item.task),
          message,
          expectedStandInRun: expected,
        },
        {
          onAccepted: () => {
            accepted = true
          },
          optimisticUserMessage: createRuntimeUserMessage(message, undefined, {
            id: crypto.randomUUID(),
          }),
        }
      )
      if (accepted) {
        update({ delivery: 'submitted' })
        return
      }
    } catch {
      // Keep the draft available. Never resend an uncertain submission automatically.
    }
    update({ draft, delivery: 'failed' })
  }
  const previewContent = original ? content : null
  const preview = useMemo(() => previewContent && handoffPreview(previewContent), [previewContent])
  const waiting = status === 'waiting'
  const taskLabel = t(waiting ? 'standIn.handoff.pending' : 'standIn.handoff.open')
  const statusId = useId()
  const statusLabel =
    pending && busy
      ? t(`standIn.handoff.${delivery}`)
      : !current
        ? t('standIn.handoff.updated')
        : t(`standIn.report.${status}`)
  const metadata = (
    <span className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-text-secondary">
      <span
        aria-hidden="true"
        className={pending || waiting ? 'font-medium text-text-primary' : undefined}
      >
        {statusLabel}
      </span>
      {createdAt && (
        <time dateTime={createdAt} className="tabular-nums">
          {formatIssueTimestamp(createdAt)}
        </time>
      )}
      <span className="min-w-0 flex-auto basis-24 truncate" title={item.task.title}>
        {item.task.title}
      </span>
    </span>
  )
  return (
    <div className="space-y-2 text-sm" data-testid="stand-in-handoff" data-status={status}>
      <CollapsibleRoot>
        <div className="flex items-center gap-2">
          <span id={statusId} className="sr-only" role="status">
            {statusLabel}
          </span>
          {original ? (
            <CollapsibleTrigger
              aria-describedby={statusId}
              className="min-w-0 flex-1 cursor-pointer py-1 hover:bg-muted"
              data-testid="stand-in-handoff-details"
            >
              {({ open }) => (
                <span className="block min-w-0 flex-1 space-y-1">
                  {!open && (
                    <span className="line-clamp-3 text-chat text-text-primary [overflow-wrap:anywhere]">
                      {preview || t('standIn.handoff.details')}
                    </span>
                  )}
                  {metadata}
                </span>
              )}
            </CollapsibleTrigger>
          ) : (
            <div className="min-w-0 flex-1">{metadata}</div>
          )}
          {onOpenTask && (
            <Button
              type="button"
              variant={waiting ? 'primary' : 'ghost'}
              className={hit + ' shrink-0'}
              size="sm"
              title={taskLabel}
              data-testid={original ? 'stand-in-handoff-open' : 'stand-in-report-open'}
              onClick={() => void open(() => onOpenTask(item.address))}
            >
              <span className={waiting ? undefined : 'sr-only md:not-sr-only'}>{taskLabel}</span>
              <ArrowUpRight aria-hidden />
            </Button>
          )}
        </div>
        {original && <CollapsiblePanel className="pt-2">{original}</CollapsiblePanel>}
      </CollapsibleRoot>
      {pending && later ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-text-secondary">{t('standIn.handoff.kept')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={hit}
            data-testid="stand-in-handoff-resume"
            onClick={() => update({})}
          >
            {t('standIn.handoff.resume')}
          </Button>
        </div>
      ) : canSend && draft != null && delivery !== 'submitted' ? (
        <div className="space-y-2">
          <label className="block space-y-1">
            <span>{t(publicIssue ? 'standIn.handoff.issueReview' : 'standIn.handoff.review')}</span>
            <Textarea
              data-testid="stand-in-handoff-draft"
              rows={4}
              value={draft}
              disabled={busy}
              onChange={e => update({ draft: e.target.value })}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="primary"
              className={hit}
              size="sm"
              data-testid="stand-in-handoff-submit"
              disabled={busy || !draft.trim()}
              onClick={() => void submit()}
            >
              {t('standIn.handoff.submit')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className={hit}
              size="sm"
              data-testid="stand-in-handoff-cancel"
              disabled={busy}
              onClick={() => update({})}
            >
              {t('standIn.handoff.cancel')}
            </Button>
          </div>
          {delivery === 'failed' && <span role="alert">{t('standIn.handoff.failed')}</span>}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 empty:hidden">
          {canSend && !busy && (
            <>
              {choices.map((choice, index) => (
                <Button
                  type="button"
                  variant={index ? 'outline' : 'primary'}
                  size="sm"
                  key={choice.label}
                  className={
                    hit + ' h-auto max-w-full whitespace-normal break-words py-1 text-left'
                  }
                  data-testid={`stand-in-handoff-choice-${index}`}
                  onClick={() => update({ draft: choice.draft })}
                >
                  {choice.label}
                </Button>
              ))}
              <Button
                type="button"
                variant={choices.length ? 'outline' : 'primary'}
                className={hit}
                size="sm"
                data-testid="stand-in-handoff-continue"
                onClick={() =>
                  update({ draft: choices.length ? '' : t('standIn.handoff.retryDraft') })
                }
              >
                {t(choices.length ? 'standIn.handoff.custom' : 'standIn.handoff.continue')}
              </Button>
            </>
          )}
          {change && current && (
            <Button
              type="button"
              variant="outline"
              className={hit}
              size="sm"
              data-testid="stand-in-handoff-change"
              onClick={() => void open(() => openExternalUrl(change.changeRequestUrl))}
            >
              {change.host} · {change.kind} #{change.number}
              <ArrowUpRight aria-hidden />
            </Button>
          )}
          {issue && (
            <Button
              type="button"
              variant="outline"
              className={hit}
              size="sm"
              data-testid={original ? 'stand-in-handoff-issue' : 'stand-in-report-issue'}
              onClick={() => void open(() => openWeworkScheme(issue))}
            >
              {t('standIn.workspace.open_issue')}
              <ArrowUpRight aria-hidden />
            </Button>
          )}
          {pending && !busy && (
            <Button
              type="button"
              size="sm"
              className={hit}
              variant="ghost"
              data-testid="stand-in-handoff-later"
              onClick={() => update({ later: true })}
            >
              {t('standIn.handoff.later')}
            </Button>
          )}
        </div>
      )}
      {openError && <p role="alert">{t('standIn.report.notReady')}</p>}
    </div>
  )
}
